use std::io::Cursor;

use base64::{engine::general_purpose::STANDARD, Engine};
use image::{ImageFormat, ImageReader, Limits};

use crate::{AdapterError, Result, MAX_FRAME_BYTES};

pub fn decode_frame(encoded: &str, width: u64, height: u64) -> Result<Vec<u8>> {
    let expected = crate::model::current().canvas();
    if width != expected.0 as u64
        || height != expected.1 as u64
        || encoded.len() > MAX_FRAME_BYTES.div_ceil(3) * 4
    {
        return Err(AdapterError::new(
            "ERR_FRAME",
            "Only complete model-sized JPEG frames are accepted",
        ));
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|_| AdapterError::new("ERR_FRAME", "Invalid canonical base64"))?;
    if bytes.is_empty() || bytes.len() > MAX_FRAME_BYTES || STANDARD.encode(&bytes) != encoded {
        return Err(AdapterError::new(
            "ERR_FRAME",
            "Invalid frame byte count or base64 encoding",
        ));
    }
    validate_jpeg(&bytes)?;
    Ok(bytes)
}

pub fn validate_jpeg(bytes: &[u8]) -> Result<()> {
    let invalid = || {
        AdapterError::new(
            "ERR_FRAME",
            "Expected one baseline RGB JPEG of the declared canvas size",
        )
    };
    if bytes.len() > MAX_FRAME_BYTES
        || !bytes.starts_with(&[0xff, 0xd8])
        || !bytes.ends_with(&[0xff, 0xd9])
    {
        return Err(invalid());
    }
    let mut offset = 2;
    let mut found = false;
    while offset + 1 < bytes.len() {
        if bytes[offset] != 0xff {
            return Err(invalid());
        }
        while offset < bytes.len() && bytes[offset] == 0xff {
            offset += 1;
        }
        let marker = *bytes.get(offset).ok_or_else(invalid)?;
        offset += 1;
        if marker == 0xda {
            break;
        }
        if marker == 0xd9 || marker == 0x00 || (0xd0..=0xd8).contains(&marker) {
            return Err(invalid());
        }
        let length = u16::from_be_bytes([
            *bytes.get(offset).ok_or_else(invalid)?,
            *bytes.get(offset + 1).ok_or_else(invalid)?,
        ]) as usize;
        if length < 2 || offset + length > bytes.len() {
            return Err(invalid());
        }
        if (0xc0..=0xcf).contains(&marker) && ![0xc4, 0xc8, 0xcc].contains(&marker) {
            if marker != 0xc0 || found || length < 8 {
                return Err(invalid());
            }
            let precision = bytes[offset + 2];
            let height = u16::from_be_bytes([bytes[offset + 3], bytes[offset + 4]]);
            let width = u16::from_be_bytes([bytes[offset + 5], bytes[offset + 6]]);
            let expected = crate::model::current().canvas();
            if precision != 8
                || u32::from(width) != expected.0
                || u32::from(height) != expected.1
                || bytes[offset + 7] != 3
            {
                return Err(invalid());
            }
            found = true;
        }
        offset += length;
    }
    if !found {
        return Err(invalid());
    }
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Jpeg);
    let mut limits = Limits::default();
    let (width, height) = crate::model::current().canvas();
    limits.max_image_width = Some(width);
    limits.max_image_height = Some(height);
    limits.max_alloc = Some(8 * u64::from(width) * u64::from(height) + 8 * 1024 * 1024);
    reader.limits(limits);
    let decoded = reader.decode().map_err(|_| invalid())?;
    if (decoded.width(), decoded.height()) != crate::model::current().canvas() {
        return Err(invalid());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{codecs::jpeg::JpegEncoder, ExtendedColorType};

    fn jpeg(width: u32, height: u32, color: ExtendedColorType) -> Vec<u8> {
        let mut bytes = Vec::new();
        JpegEncoder::new(&mut bytes)
            .encode(
                &vec![0; width as usize * height as usize * usize::from(color.channel_count())],
                width,
                height,
                color,
            )
            .unwrap();
        bytes
    }

    #[test]
    fn full_frame_preserves_wire_bytes_and_requires_canonical_base64() {
        let (width, height) = crate::model::current().canvas();
        let bytes = jpeg(width, height, ExtendedColorType::Rgb8);
        let encoded = STANDARD.encode(&bytes);
        let decoded = decode_frame(&encoded, width.into(), height.into()).unwrap();
        assert_eq!(decoded, bytes);

        for (encoded, width, height) in [
            (format!("{encoded}\n"), width, height),
            (encoded.clone(), height, width),
            (String::new(), width, height),
            (STANDARD.encode(vec![0; MAX_FRAME_BYTES + 1]), width, height),
        ] {
            assert_eq!(
                decode_frame(&encoded, width.into(), height.into())
                    .unwrap_err()
                    .code,
                "ERR_FRAME"
            );
        }
    }

    #[test]
    fn jpeg_must_be_complete_baseline_rgb_at_canvas_size() {
        let (width, height) = crate::model::current().canvas();
        let bytes = jpeg(width, height, ExtendedColorType::Rgb8);
        let baseline = bytes
            .windows(2)
            .position(|marker| marker == [0xff, 0xc0])
            .unwrap();
        let scan = bytes
            .windows(2)
            .position(|marker| marker == [0xff, 0xda])
            .unwrap();
        let mut progressive_marker = bytes.clone();
        progressive_marker[baseline + 1] = 0xc2;
        let mut missing_scan = bytes[..scan].to_vec();
        missing_scan.extend_from_slice(&[0xff, 0xd9]);
        let mut leading_image = [0xff, 0xd8, 0xff, 0xd9].to_vec();
        leading_image.extend_from_slice(&bytes);
        for (case, invalid) in [
            (
                "mismatched SOF dimensions",
                jpeg(width - 1, height, ExtendedColorType::Rgb8),
            ),
            ("grayscale", jpeg(width, height, ExtendedColorType::L8)),
            ("progressive SOF marker", progressive_marker),
            ("missing scan", missing_scan),
            ("missing end marker", bytes[..bytes.len() - 2].to_vec()),
            ("concatenated image", leading_image),
        ] {
            assert_eq!(
                validate_jpeg(&invalid).unwrap_err().code,
                "ERR_FRAME",
                "{case}"
            );
        }
    }
}
