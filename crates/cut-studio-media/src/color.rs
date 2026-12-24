use crate::error::{MediaError, Result};

/// Limited-range YCbCr colorimetry supported by Cut Studio ingest, decode, and export.
///
/// New ingest and export outputs always use explicit ITU-R BT.709; decoding also supports
/// ITU-R BT.601 so legacy `0.2.0` takes recorded by FFmpeg without `-colorspace bt709`
/// preserve their original colors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Colorimetry {
    #[default]
    Bt709,
    Bt601,
}

impl Colorimetry {
    /// Map an ISO/IEC 23091-4 / H.264 VUI `matrix_coefficients` code to a supported matrix.
    pub const fn from_matrix_coefficients(code: u16) -> Option<Self> {
        match code {
            1 => Some(Colorimetry::Bt709),
            5 | 6 => Some(Colorimetry::Bt601),
            _ => None,
        }
    }

    /// ISO/IEC 23091-4 colour_primaries (1 = BT.709, 6 = SMPTE 170M / BT.601).
    pub const fn color_primaries(self) -> u16 {
        match self {
            Colorimetry::Bt709 => 1,
            Colorimetry::Bt601 => 6,
        }
    }

    /// ISO/IEC 23091-4 transfer_characteristics (1 = BT.709, 6 = SMPTE 170M / BT.601).
    pub const fn transfer_characteristics(self) -> u16 {
        match self {
            Colorimetry::Bt709 => 1,
            Colorimetry::Bt601 => 6,
        }
    }

    /// ISO/IEC 23091-4 matrix_coefficients (1 = BT.709, 6 = SMPTE 170M / BT.601).
    pub const fn matrix_coefficients(self) -> u16 {
        match self {
            Colorimetry::Bt709 => 1,
            Colorimetry::Bt601 => 6,
        }
    }

    /// Limited (TV) range (`video_full_range_flag = 0`).
    pub const fn full_range(self) -> bool {
        match self {
            Colorimetry::Bt709 | Colorimetry::Bt601 => false,
        }
    }
}

/// Straight-alpha 8-bit RGBA image buffer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RgbaImage {
    pub width: u32,
    pub height: u32,
    pub data: Vec<u8>,
}

impl RgbaImage {
    pub fn new(width: u32, height: u32, data: Vec<u8>) -> Result<Self> {
        if width == 0 || height == 0 {
            return Err(MediaError::InvalidDimensions {
                width,
                height,
                reason: "dimensions must be non-zero".to_string(),
            });
        }

        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|px| px.checked_mul(4))
            .ok_or_else(|| MediaError::InvalidDimensions {
                width,
                height,
                reason: "RGBA byte size overflow".to_string(),
            })?;

        if data.len() != expected {
            return Err(MediaError::InvalidBufferLength {
                expected,
                actual: data.len(),
            });
        }

        Ok(Self {
            width,
            height,
            data,
        })
    }

    pub fn solid(width: u32, height: u32, rgba: [u8; 4]) -> Result<Self> {
        if width == 0 || height == 0 {
            return Err(MediaError::InvalidDimensions {
                width,
                height,
                reason: "dimensions must be non-zero".to_string(),
            });
        }

        let pixels = (width as usize)
            .checked_mul(height as usize)
            .ok_or_else(|| MediaError::InvalidDimensions {
                width,
                height,
                reason: "pixel count overflow".to_string(),
            })?;

        let mut data = Vec::with_capacity(pixels * 4);
        for _ in 0..pixels {
            data.extend_from_slice(&rgba);
        }

        Ok(Self {
            width,
            height,
            data,
        })
    }
}

/// Planar 8-bit YUV 4:2:0 buffer with explicit BT.709 limited-range samples.
#[derive(Debug, Clone)]
pub struct Yuv420Planar {
    pub width: u32,
    pub height: u32,
    pub y: Vec<u8>,
    pub u: Vec<u8>,
    pub v: Vec<u8>,
}

/// Round odd dimensions up to the nearest even integer (`ceil(dim / 2) * 2`) required by `yuv420p`.
pub const fn round_up_even(dim: u32) -> u32 {
    (dim + 1) & !1
}

/// Pad an RGBA image to even width and height by replicating the edge pixel on the padded row/col.
/// If dimensions are already even, returns a clone without reallocation overhead beyond the clone.
pub fn pad_even_rgba(src: &RgbaImage) -> Result<RgbaImage> {
    let dst_w = round_up_even(src.width);
    let dst_h = round_up_even(src.height);

    if dst_w == src.width && dst_h == src.height {
        return Ok(src.clone());
    }

    let mut out = vec![0u8; (dst_w as usize) * (dst_h as usize) * 4];
    let src_w = src.width as usize;
    let src_h = src.height as usize;
    let dst_w_usize = dst_w as usize;

    for y in 0..src_h {
        let src_row = &src.data[y * src_w * 4..(y + 1) * src_w * 4];
        let dst_row = &mut out[y * dst_w_usize * 4..y * dst_w_usize * 4 + src_w * 4];
        dst_row.copy_from_slice(src_row);

        if dst_w_usize > src_w {
            let edge = &src_row[(src_w - 1) * 4..src_w * 4];
            let pad = &mut out[y * dst_w_usize * 4 + src_w * 4..(y + 1) * dst_w_usize * 4];
            pad.copy_from_slice(edge);
        }
    }

    if (dst_h as usize) > src_h {
        let last_row_start = (src_h - 1) * dst_w_usize * 4;
        let dst_row_start = src_h * dst_w_usize * 4;
        let row_bytes = dst_w_usize * 4;
        out.copy_within(last_row_start..last_row_start + row_bytes, dst_row_start);
    }

    RgbaImage::new(dst_w, dst_h, out)
}

/// Convert opaque RGBA (sRGB / BT.709 primaries) to ITU-R BT.709 limited-range (16..235 / 16..240)
/// planar YUV 4:2:0 using 2x2 box-averaged chroma subsampling.
///
/// Exact integer BT.709 studio-swing coefficients (scaled by 256):
/// - `Y = 16  + (( 47*R + 157*G +  16*B + 128) >> 8)`  (Kr=0.2126, Kg=0.7152, Kb=0.0722)
/// - `U = 128 + ((-26*R -  87*G + 112*B + 128) >> 8)`
/// - `V = 128 + ((112*R - 102*G -  10*B + 128) >> 8)`
pub fn rgba_to_yuv420p_bt709(rgba: &[u8], width: u32, height: u32) -> Result<Yuv420Planar> {
    if width == 0 || height == 0 || !width.is_multiple_of(2) || !height.is_multiple_of(2) {
        return Err(MediaError::InvalidDimensions {
            width,
            height,
            reason: "YUV 4:2:0 requires non-zero even dimensions".to_string(),
        });
    }

    let w = width as usize;
    let h = height as usize;
    let expected = w * h * 4;
    if rgba.len() != expected {
        return Err(MediaError::InvalidBufferLength {
            expected,
            actual: rgba.len(),
        });
    }

    let mut y_plane = vec![16u8; w * h];
    let cw = w / 2;
    let ch = h / 2;
    let mut u_plane = vec![128u8; cw * ch];
    let mut v_plane = vec![128u8; cw * ch];

    for row in 0..h {
        let row_rgba = &rgba[row * w * 4..(row + 1) * w * 4];
        let row_y = &mut y_plane[row * w..(row + 1) * w];
        for (y_out, px) in row_y.iter_mut().zip(row_rgba.as_chunks::<4>().0) {
            let r = i32::from(px[0]);
            let g = i32::from(px[1]);
            let b = i32::from(px[2]);
            let y = 16 + ((47 * r + 157 * g + 16 * b + 128) >> 8);
            *y_out = y.clamp(16, 235) as u8;
        }
    }

    for cy in 0..ch {
        let r0 = (cy * 2) * w * 4;
        let r1 = (cy * 2 + 1) * w * 4;
        for cx in 0..cw {
            let c0 = cx * 2 * 4;
            let c1 = (cx * 2 + 1) * 4;

            let r = (i32::from(rgba[r0 + c0])
                + i32::from(rgba[r0 + c1])
                + i32::from(rgba[r1 + c0])
                + i32::from(rgba[r1 + c1])
                + 2)
                >> 2;
            let g = (i32::from(rgba[r0 + c0 + 1])
                + i32::from(rgba[r0 + c1 + 1])
                + i32::from(rgba[r1 + c0 + 1])
                + i32::from(rgba[r1 + c1 + 1])
                + 2)
                >> 2;
            let b = (i32::from(rgba[r0 + c0 + 2])
                + i32::from(rgba[r0 + c1 + 2])
                + i32::from(rgba[r1 + c0 + 2])
                + i32::from(rgba[r1 + c1 + 2])
                + 2)
                >> 2;

            let u = 128 + ((-26 * r - 87 * g + 112 * b + 128) >> 8);
            let v = 128 + ((112 * r - 102 * g - 10 * b + 128) >> 8);
            let idx = cy * cw + cx;
            u_plane[idx] = u.clamp(16, 240) as u8;
            v_plane[idx] = v.clamp(16, 240) as u8;
        }
    }

    Ok(Yuv420Planar {
        width,
        height,
        y: y_plane,
        u: u_plane,
        v: v_plane,
    })
}

#[inline]
fn yuv_limited_to_rgb(y_val: u8, u_val: u8, v_val: u8, colorimetry: Colorimetry) -> [u8; 3] {
    let c = (i32::from(y_val) - 16).max(0);
    let d = i32::from(u_val) - 128;
    let e = i32::from(v_val) - 128;

    let (r, g, b) = match colorimetry {
        // BT.709 limited-range inverse (scaled by 256):
        //   R = (298 * C + 459 * E + 128) >> 8
        //   G = (298 * C -  55 * D - 136 * E + 128) >> 8
        //   B = (298 * C + 541 * D + 128) >> 8
        Colorimetry::Bt709 => (
            (298 * c + 459 * e + 128) >> 8,
            (298 * c - 55 * d - 136 * e + 128) >> 8,
            (298 * c + 541 * d + 128) >> 8,
        ),
        // BT.601 limited-range inverse (scaled by 256):
        //   R = (298 * C + 409 * E + 128) >> 8
        //   G = (298 * C - 100 * D - 208 * E + 128) >> 8
        //   B = (298 * C + 516 * D + 128) >> 8
        Colorimetry::Bt601 => (
            (298 * c + 409 * e + 128) >> 8,
            (298 * c - 100 * d - 208 * e + 128) >> 8,
            (298 * c + 516 * d + 128) >> 8,
        ),
    };

    [
        r.clamp(0, 255) as u8,
        g.clamp(0, 255) as u8,
        b.clamp(0, 255) as u8,
    ]
}

/// Convert strided planar limited-range YUV 4:2:0 to opaque RGBA using the given color matrix.
#[allow(clippy::too_many_arguments)]
pub fn yuv420p_to_rgba(
    colorimetry: Colorimetry,
    y_plane: &[u8],
    u_plane: &[u8],
    v_plane: &[u8],
    y_stride: usize,
    u_stride: usize,
    v_stride: usize,
    width: u32,
    height: u32,
) -> Result<RgbaImage> {
    if width == 0 || height == 0 {
        return Err(MediaError::InvalidDimensions {
            width,
            height,
            reason: "dimensions must be non-zero".to_string(),
        });
    }

    let w = width as usize;
    let h = height as usize;
    let mut out = vec![255u8; w * h * 4];

    for row in 0..h {
        let y_row = row * y_stride;
        let u_row = (row / 2) * u_stride;
        let v_row = (row / 2) * v_stride;
        let dst_row = row * w * 4;

        for col in 0..w {
            let [r, g, b] = yuv_limited_to_rgb(
                y_plane[y_row + col],
                u_plane[u_row + col / 2],
                v_plane[v_row + col / 2],
                colorimetry,
            );
            let p = dst_row + col * 4;
            out[p] = r;
            out[p + 1] = g;
            out[p + 2] = b;
            out[p + 3] = 255;
        }
    }

    RgbaImage::new(width, height, out)
}

/// Convert strided semi-planar NV12 (interleaved UV) limited-range YUV 4:2:0 to opaque RGBA.
#[allow(clippy::too_many_arguments)]
pub fn nv12_to_rgba(
    colorimetry: Colorimetry,
    y_plane: &[u8],
    uv_plane: &[u8],
    y_stride: usize,
    uv_stride: usize,
    width: u32,
    height: u32,
) -> Result<RgbaImage> {
    if width == 0 || height == 0 {
        return Err(MediaError::InvalidDimensions {
            width,
            height,
            reason: "dimensions must be non-zero".to_string(),
        });
    }

    let w = width as usize;
    let h = height as usize;
    let mut out = vec![255u8; w * h * 4];

    for row in 0..h {
        let y_row = row * y_stride;
        let uv_row = (row / 2) * uv_stride;
        let dst_row = row * w * 4;

        for col in 0..w {
            let uv_idx = uv_row + (col / 2) * 2;
            let [r, g, b] = yuv_limited_to_rgb(
                y_plane[y_row + col],
                uv_plane[uv_idx],
                uv_plane[uv_idx + 1],
                colorimetry,
            );
            let p = dst_row + col * 4;
            out[p] = r;
            out[p + 1] = g;
            out[p + 2] = b;
            out[p + 3] = 255;
        }
    }

    RgbaImage::new(width, height, out)
}

/// Convert strided planar ITU-R BT.709 limited-range YUV 4:2:0 to opaque RGBA.
#[allow(clippy::too_many_arguments)]
pub fn yuv420p_bt709_to_rgba(
    y_plane: &[u8],
    u_plane: &[u8],
    v_plane: &[u8],
    y_stride: usize,
    u_stride: usize,
    v_stride: usize,
    width: u32,
    height: u32,
) -> Result<RgbaImage> {
    yuv420p_to_rgba(
        Colorimetry::Bt709,
        y_plane,
        u_plane,
        v_plane,
        y_stride,
        u_stride,
        v_stride,
        width,
        height,
    )
}

/// Convert strided BGRA (e.g. from macOS `kCVPixelFormatType_32BGRA`) to opaque RGBA.
pub fn bgra_to_rgba(
    bgra: &[u8],
    bytes_per_row: usize,
    width: u32,
    height: u32,
) -> Result<RgbaImage> {
    let w = width as usize;
    let h = height as usize;
    let mut out = vec![255u8; w * h * 4];
    for row in 0..h {
        let src_row = &bgra[row * bytes_per_row..row * bytes_per_row + w * 4];
        let dst_row = &mut out[row * w * 4..(row + 1) * w * 4];
        for col in 0..w {
            let p = col * 4;
            dst_row[p] = src_row[p + 2];
            dst_row[p + 1] = src_row[p + 1];
            dst_row[p + 2] = src_row[p];
            dst_row[p + 3] = 255;
        }
    }
    RgbaImage::new(width, height, out)
}

/// Composite a **premultiplied** RGBA overlay (such as `tiny_skia::Pixmap::data()`)
/// over an opaque RGBA base buffer in-place.
pub fn composite_premul_over_opaque(base_rgba: &mut [u8], overlay_premul: &[u8]) -> Result<()> {
    if base_rgba.len() != overlay_premul.len() || !base_rgba.len().is_multiple_of(4) {
        return Err(MediaError::InvalidBufferLength {
            expected: base_rgba.len(),
            actual: overlay_premul.len(),
        });
    }

    for (dst, src) in base_rgba
        .as_chunks_mut::<4>()
        .0
        .iter_mut()
        .zip(overlay_premul.as_chunks::<4>().0)
    {
        let sa = u16::from(src[3]);
        if sa == 0 {
            continue;
        }
        if sa == 255 {
            dst[0] = src[0];
            dst[1] = src[1];
            dst[2] = src[2];
            dst[3] = 255;
            continue;
        }

        let inv_a = 255 - sa;
        dst[0] = (u16::from(src[0]) + ((u16::from(dst[0]) * inv_a + 127) / 255)).min(255) as u8;
        dst[1] = (u16::from(src[1]) + ((u16::from(dst[1]) * inv_a + 127) / 255)).min(255) as u8;
        dst[2] = (u16::from(src[2]) + ((u16::from(dst[2]) * inv_a + 127) / 255)).min(255) as u8;
        dst[3] = 255;
    }

    Ok(())
}

/// Parse a `#rrggbb` hex color into `[r, g, b]`.
pub fn parse_hex_rgb(hex: &str) -> Result<[u8; 3]> {
    let trimmed = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    if trimmed.len() != 6 {
        return Err(MediaError::SvgRaster(format!("invalid hex color: {hex:?}")));
    }
    let r = u8::from_str_radix(&trimmed[0..2], 16)
        .map_err(|_| MediaError::SvgRaster(format!("invalid hex color: {hex:?}")))?;
    let g = u8::from_str_radix(&trimmed[2..4], 16)
        .map_err(|_| MediaError::SvgRaster(format!("invalid hex color: {hex:?}")))?;
    let b = u8::from_str_radix(&trimmed[4..6], 16)
        .map_err(|_| MediaError::SvgRaster(format!("invalid hex color: {hex:?}")))?;
    Ok([r, g, b])
}
