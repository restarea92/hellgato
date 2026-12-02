use anyhow::{ensure, Result};
use image::codecs::ico::{IcoEncoder, IcoFrame};
use image::imageops::{crop_imm, replace, resize, FilterType};
use image::{ExtendedColorType, RgbaImage};
use std::fs::File;
use std::path::Path;

const SIZES: [u32; 10] = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];

fn crop_artwork(image: &RgbaImage) -> Result<RgbaImage> {
    let (mut left, mut top) = image.dimensions();
    let (mut right, mut bottom) = (0, 0);
    let mut transparent = false;
    let mut opaque = false;
    for (x, y, pixel) in image.enumerate_pixels() {
        let alpha = pixel[3];
        transparent |= alpha == 0;
        opaque |= alpha == 255;
        if alpha >= 32 {
            left = left.min(x);
            top = top.min(y);
            right = right.max(x);
            bottom = bottom.max(y);
        }
    }
    ensure!(
        transparent && opaque,
        "Icon master needs transparent and opaque pixels"
    );
    Ok(crop_imm(image, left, top, right - left + 1, bottom - top + 1).to_image())
}

fn export(dir: &Path, name: &str, windows_icon: bool) -> Result<()> {
    let master = image::open(dir.join(format!("{name}-master.png")))?.into_rgba8();
    let artwork = crop_artwork(&master)?;
    // The Lanczos filter expects premultiplied alpha.
    let mut premultiplied = artwork.clone();
    for pixel in premultiplied.pixels_mut() {
        let alpha = u16::from(pixel[3]);
        for channel in &mut pixel.0[..3] {
            *channel = ((u16::from(*channel) * alpha + 127) / 255) as u8;
        }
    }
    let mut frames = Vec::new();
    for size in SIZES {
        if !windows_icon && size != 64 {
            continue;
        }
        let scale = f64::from(size) / f64::from(artwork.width().max(artwork.height()));
        let dimension = |length| ((f64::from(length) * scale).round_ties_even() as u32).max(1);
        let (width, height) = (dimension(artwork.width()), dimension(artwork.height()));
        let resized = if size <= 96 {
            let mut resized = resize(&premultiplied, width, height, FilterType::Lanczos3);
            for pixel in resized.pixels_mut() {
                let alpha = u16::from(pixel[3]);
                for channel in &mut pixel.0[..3] {
                    *channel = (u16::from(*channel) * 255)
                        .checked_div(alpha)
                        .unwrap_or(0)
                        .min(255) as u8;
                }
            }
            resized
        } else {
            resize(&artwork, width, height, FilterType::Nearest)
        };
        let mut frame = RgbaImage::new(size, size);
        replace(
            &mut frame,
            &resized,
            ((size - width) / 2).into(),
            ((size - height) / 2).into(),
        );
        if size == 64 {
            frame.save(dir.join(format!("{name}-64.png")))?;
        }
        if windows_icon {
            frames.push(IcoFrame::as_png(
                &frame,
                size,
                size,
                ExtendedColorType::Rgba8,
            )?);
        }
    }
    if windows_icon {
        IcoEncoder::new(File::create(dir.join(format!("{name}.ico")))?).encode_images(&frames)?;
    }
    Ok(())
}

fn main() -> Result<()> {
    let default = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../app/assets/icons");
    let directory = std::env::args_os().nth(1).map_or(default, Into::into);
    for (name, windows_icon) in [
        ("hellgato", false),
        ("hellgato-front", true),
        ("hellgato-app", true),
    ] {
        export(&directory, name, windows_icon)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn faint_pixels_do_not_expand_the_icon_bounds() {
        let mut image = RgbaImage::new(5, 4);
        image.put_pixel(0, 0, Rgba([255, 255, 255, 31]));
        assert!(crop_artwork(&image).is_err());
        image.put_pixel(1, 1, Rgba([255, 255, 255, 32]));
        image.put_pixel(3, 2, Rgba([255; 4]));
        assert_eq!(crop_artwork(&image).unwrap().dimensions(), (3, 2));
    }
}
