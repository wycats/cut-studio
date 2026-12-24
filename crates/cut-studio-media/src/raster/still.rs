use std::fs;
use std::io::Cursor;
use std::path::Path;

use cut_studio_core::font_metrics::geist_ttf_bytes;
use resvg::{tiny_skia, usvg};

use crate::color::RgbaImage;
use crate::error::{MediaError, Result};

/// Decode PNG bytes into an 8-bit straight-alpha RGBA image, expanding Grayscale/RGB/Indexed
/// and 16-bit PNGs into 8-bit RGBA automatically.
pub fn decode_png_rgba(bytes: &[u8]) -> Result<RgbaImage> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|e| MediaError::PngDecode(format!("failed to read PNG header: {e}")))?;

    let buf_size = reader
        .output_buffer_size()
        .ok_or_else(|| MediaError::PngDecode("PNG output buffer size overflow".to_string()))?;
    let mut raw = vec![0u8; buf_size];
    let info = reader
        .next_frame(&mut raw)
        .map_err(|e| MediaError::PngDecode(format!("failed to decode PNG frame: {e}")))?;
    let frame = &raw[..info.buffer_size()];

    let width = info.width;
    let height = info.height;
    let pixels = (width as usize) * (height as usize);

    let rgba = match info.color_type {
        png::ColorType::Rgba => frame.to_vec(),
        png::ColorType::Rgb => {
            let mut out = Vec::with_capacity(pixels * 4);
            for rgb in frame.as_chunks::<3>().0 {
                out.extend_from_slice(&[rgb[0], rgb[1], rgb[2], 255]);
            }
            out
        }
        png::ColorType::GrayscaleAlpha => {
            let mut out = Vec::with_capacity(pixels * 4);
            for ga in frame.as_chunks::<2>().0 {
                out.extend_from_slice(&[ga[0], ga[0], ga[0], ga[1]]);
            }
            out
        }
        png::ColorType::Grayscale => {
            let mut out = Vec::with_capacity(pixels * 4);
            for &g in frame {
                out.extend_from_slice(&[g, g, g, 255]);
            }
            out
        }
        png::ColorType::Indexed => {
            return Err(MediaError::PngDecode(
                "unexpected indexed PNG after EXPAND transformation".to_string(),
            ));
        }
    };

    RgbaImage::new(width, height, rgba)
}

/// Load a PNG file from disk into an 8-bit RGBA image.
pub fn load_png_rgba(path: impl AsRef<Path>) -> Result<RgbaImage> {
    let bytes = fs::read(path)?;
    decode_png_rgba(&bytes)
}

/// Rasterize a static SVG still (such as `sample/studio/example/capture.svg`) at `width x height`
/// using `resvg` with **zero system `fontconfig`** dependency — all generic families resolve to
/// the embedded Geist font face so headless Linux/macOS/Windows environments render identically.
pub fn rasterize_svg_rgba(svg_bytes: &[u8], width: u32, height: u32) -> Result<RgbaImage> {
    if width == 0 || height == 0 {
        return Err(MediaError::InvalidDimensions {
            width,
            height,
            reason: "SVG raster dimensions must be non-zero".to_string(),
        });
    }

    let mut options = usvg::Options::default();
    let fontdb = options.fontdb_mut();
    fontdb.load_font_data(geist_ttf_bytes().to_vec());
    fontdb.set_sans_serif_family("Geist");
    fontdb.set_serif_family("Geist");
    fontdb.set_monospace_family("Geist");
    options.font_family = "Geist".to_string();

    let tree = usvg::Tree::from_data(svg_bytes, &options)
        .map_err(|e| MediaError::SvgRaster(format!("failed to parse SVG: {e}")))?;

    let mut pixmap =
        tiny_skia::Pixmap::new(width, height).ok_or_else(|| MediaError::InvalidDimensions {
            width,
            height,
            reason: "failed to allocate tiny-skia pixmap for SVG".to_string(),
        })?;

    let tree_size = tree.size();
    let sx = (width as f32) / tree_size.width().max(1.0);
    let sy = (height as f32) / tree_size.height().max(1.0);
    let transform = tiny_skia::Transform::from_scale(sx, sy);

    resvg::render(&tree, transform, &mut pixmap.as_mut());

    // Convert premultiplied RGBA from tiny-skia back to straight opaque RGBA over white
    // (or unpremultiply translucent pixels cleanly).
    let mut out = Vec::with_capacity((width as usize) * (height as usize) * 4);
    for px in pixmap.data().as_chunks::<4>().0 {
        let a = px[3];
        if a == 255 {
            out.extend_from_slice(px);
        } else if a == 0 {
            out.extend_from_slice(&[0, 0, 0, 0]);
        } else {
            let af = f32::from(a) / 255.0;
            let r = (f32::from(px[0]) / af).round().clamp(0.0, 255.0) as u8;
            let g = (f32::from(px[1]) / af).round().clamp(0.0, 255.0) as u8;
            let b = (f32::from(px[2]) / af).round().clamp(0.0, 255.0) as u8;
            out.extend_from_slice(&[r, g, b, a]);
        }
    }

    RgbaImage::new(width, height, out)
}
