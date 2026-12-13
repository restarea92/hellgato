use anyhow::{ensure, Context, Result};
use color_quant::NeuQuant;
use gif::{DecodeOptions, DisposalMethod, Encoder, Frame, Repeat};
use image::RgbImage;
use serde_json::{json, Value};
use std::{borrow::Cow, collections::HashMap, fs, path::Path};

fn delays(settings: &Value) -> Result<Vec<u16>> {
    let durations: Vec<u64> = serde_json::from_value(settings["frameDurations"].clone())?;
    ensure!(
        !durations.is_empty() && settings["frames"].as_u64() == Some(durations.len() as u64),
        "Frame count differs from the capture"
    );
    let delays = durations
        .iter()
        .map(|&ms| {
            ensure!(
                ms >= 20 && ms % 10 == 0,
                "GIF delays must be at least 20 ms in 10 ms units"
            );
            Ok(u16::try_from(ms / 10)?)
        })
        .collect::<Result<Vec<_>>>()?;
    ensure!(
        settings["period"].as_u64() == Some(durations.iter().sum()),
        "Frame durations differ from the capture period"
    );
    Ok(delays)
}

fn encode(input: &Path, output: &Path) -> Result<()> {
    let mut settings: Value = serde_json::from_slice(&fs::read(input.join("capture.json"))?)?;
    let delays = delays(&settings)?;
    let mut images = Vec::new();
    let mut samples = Vec::new();
    for index in 0..delays.len() {
        let path = input.join(format!("frame-{index:03}.png"));
        let image = image::open(&path)
            .with_context(|| path.display().to_string())?
            .into_rgb8();
        ensure!(
            images
                .first()
                .is_none_or(|first: &RgbImage| first.dimensions() == image.dimensions()),
            "Frame dimensions differ"
        );
        ensure!(
            image.get_pixel(0, 0).0 == [255; 3],
            "GIF background must be white"
        );
        for pixel in image.pixels().step_by(5) {
            samples.extend_from_slice(&[pixel[0], pixel[1], pixel[2], 255]);
        }
        images.push(image);
    }
    let (width, height) = images[0].dimensions();
    let (width, height) = (u16::try_from(width)?, u16::try_from(height)?);
    let quantizer = NeuQuant::new(10, 256, &samples);
    let white = quantizer.index_of(&[255; 4]);
    let mut palette = quantizer.color_map_rgb();
    palette[3 * white..3 * white + 3].fill(255);
    let mut cache = HashMap::from([([255; 3], white as u8)]);
    let mut encoder = Encoder::new(Vec::new(), width, height, &palette)?;
    encoder.set_repeat(Repeat::Infinite)?;
    let mut indexed_frames = Vec::new();
    for (image, &delay) in images.iter().zip(&delays) {
        let indexed: Vec<u8> = image
            .pixels()
            .map(|p| {
                *cache
                    .entry(p.0)
                    .or_insert_with(|| quantizer.index_of(&[p[0], p[1], p[2], 255]) as u8)
            })
            .collect();
        encoder.write_frame(&Frame {
            width,
            height,
            delay,
            dispose: DisposalMethod::Keep,
            buffer: Cow::Borrowed(&indexed),
            ..Frame::default()
        })?;
        indexed_frames.push(indexed);
    }
    let bytes = encoder.into_inner()?;
    let mut decoded = DecodeOptions::new().read_info(bytes.as_slice())?;
    ensure!(
        decoded.global_palette() == Some(&palette),
        "GIF palette differs"
    );
    for (expected, &delay) in indexed_frames.iter().zip(&delays) {
        let frame = decoded.read_next_frame()?.context("Missing GIF frame")?;
        ensure!(
            frame.delay == delay && frame.buffer.as_ref() == expected && frame.palette.is_none(),
            "Decoded GIF differs from the capture"
        );
    }
    ensure!(
        decoded.read_next_frame()?.is_none() && decoded.repeat() == Repeat::Infinite,
        "GIF loop or frame count differs"
    );
    if let Some(parent) = output.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(output, &bytes)?;
    images[0].save(output.with_extension("png"))?;
    let filename = output
        .file_name()
        .context("Missing output file name")?
        .to_string_lossy();
    let result = json!({ "gif": filename, "bytes": bytes.len(), "loop": 0, "palette": "shared 256 colors", "dither": "none" });
    settings
        .as_object_mut()
        .context("Expected capture object")?
        .extend(result.as_object().unwrap().clone());
    fs::write(
        output.with_extension("json"),
        format!("{}\n", serde_json::to_string_pretty(&settings)?),
    )?;
    println!("{}", settings);
    Ok(())
}

fn main() -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut args = std::env::args_os().skip(1);
    let input = args
        .next()
        .map_or(root.join("work/hellgato-network-frames"), Into::into);
    let output = args
        .next()
        .map_or(root.join("docs/visuals/hellgato-network.gif"), Into::into);
    encode(&input, &output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delays_fit_gif_units_and_match_the_capture() {
        let capture = |frames, durations, period| json!({ "frames": frames, "frameDurations": durations, "period": period });
        assert_eq!(
            delays(&capture(2, &[20, 655_350][..], 655_370)).unwrap(),
            [2, u16::MAX]
        );
        for settings in [
            capture(0, &[], 0),
            capture(1, &[40, 50], 90),
            capture(2, &[10, 50], 60),
            capture(2, &[41, 50], 91),
            capture(2, &[40, 50], 100),
            capture(2, &[655_360, 20], 655_380),
        ] {
            assert!(delays(&settings).is_err(), "accepted {settings}");
        }
    }
}
