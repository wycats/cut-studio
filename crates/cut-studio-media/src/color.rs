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
const fn yuv_matrix_coeffs(colorimetry: Colorimetry) -> (i32, i32, i32, i32) {
    match colorimetry {
        // BT.709 limited-range inverse (scaled by 256):
        //   R = (298 * C + 459 * E + 128) >> 8
        //   G = (298 * C -  55 * D - 136 * E + 128) >> 8
        //   B = (298 * C + 541 * D + 128) >> 8
        Colorimetry::Bt709 => (459, 55, 136, 541),
        // BT.601 limited-range inverse (scaled by 256):
        //   R = (298 * C + 409 * E + 128) >> 8
        //   G = (298 * C - 100 * D - 208 * E + 128) >> 8
        //   B = (298 * C + 516 * D + 128) >> 8
        Colorimetry::Bt601 => (409, 100, 208, 516),
    }
}

#[inline(always)]
fn write_yuv_pixel(dst: &mut [u8; 4], y_val: u8, r_off: i32, g_off: i32, b_off: i32) {
    let c = 298 * i32::from(y_val.saturating_sub(16));
    dst[0] = ((c + r_off) >> 8).clamp(0, 255) as u8;
    dst[1] = ((c + g_off) >> 8).clamp(0, 255) as u8;
    dst[2] = ((c + b_off) >> 8).clamp(0, 255) as u8;
    dst[3] = 255;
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
    let (vr, ug, vg, ub) = yuv_matrix_coeffs(colorimetry);
    let mut out = vec![0u8; w * h * 4];
    let pair_cols = w / 2;
    let has_odd_col = w & 1 == 1;

    // Process 2 rows x 2 cols per chroma sample to reuse UV offsets 4x and eliminate bounds checks.
    let mut row = 0usize;
    while row + 1 < h {
        let y0 = &y_plane[row * y_stride..row * y_stride + w];
        let y1 = &y_plane[(row + 1) * y_stride..(row + 1) * y_stride + w];
        let crow = row / 2;
        let u_row = &u_plane[crow * u_stride..crow * u_stride + w.div_ceil(2)];
        let v_row = &v_plane[crow * v_stride..crow * v_stride + w.div_ceil(2)];

        let (dst0, dst1) = out[row * w * 4..(row + 2) * w * 4].split_at_mut(w * 4);
        let dst0_px = dst0.as_chunks_mut::<4>().0;
        let dst1_px = dst1.as_chunks_mut::<4>().0;

        for cx in 0..pair_cols {
            let d = i32::from(u_row[cx]) - 128;
            let e = i32::from(v_row[cx]) - 128;
            let r_off = vr * e + 128;
            let g_off = -ug * d - vg * e + 128;
            let b_off = ub * d + 128;

            let x = cx * 2;
            write_yuv_pixel(&mut dst0_px[x], y0[x], r_off, g_off, b_off);
            write_yuv_pixel(&mut dst0_px[x + 1], y0[x + 1], r_off, g_off, b_off);
            write_yuv_pixel(&mut dst1_px[x], y1[x], r_off, g_off, b_off);
            write_yuv_pixel(&mut dst1_px[x + 1], y1[x + 1], r_off, g_off, b_off);
        }

        if has_odd_col {
            let d = i32::from(u_row[pair_cols]) - 128;
            let e = i32::from(v_row[pair_cols]) - 128;
            let r_off = vr * e + 128;
            let g_off = -ug * d - vg * e + 128;
            let b_off = ub * d + 128;
            let x = w - 1;
            write_yuv_pixel(&mut dst0_px[x], y0[x], r_off, g_off, b_off);
            write_yuv_pixel(&mut dst1_px[x], y1[x], r_off, g_off, b_off);
        }

        row += 2;
    }

    if row < h {
        let y0 = &y_plane[row * y_stride..row * y_stride + w];
        let crow = row / 2;
        let u_row = &u_plane[crow * u_stride..crow * u_stride + w.div_ceil(2)];
        let v_row = &v_plane[crow * v_stride..crow * v_stride + w.div_ceil(2)];
        let dst0_px = out[row * w * 4..(row + 1) * w * 4].as_chunks_mut::<4>().0;
        for col in 0..w {
            let cx = col / 2;
            let d = i32::from(u_row[cx]) - 128;
            let e = i32::from(v_row[cx]) - 128;
            let r_off = vr * e + 128;
            let g_off = -ug * d - vg * e + 128;
            let b_off = ub * d + 128;
            write_yuv_pixel(&mut dst0_px[col], y0[col], r_off, g_off, b_off);
        }
    }

    RgbaImage::new(width, height, out)
}

/// Tightly-packed semi-planar NV12 (Y + interleaved UV) limited-range 4:2:0 image.
///
/// Half the byte footprint of 32-bit RGBA (`width * height * 1.5` bytes), allowing hardware
/// decoders to hand off decoded frames quickly while parallel export workers perform color
/// conversion into reusable RGBA scratch buffers.
#[derive(Debug, Clone)]
pub struct Nv12Image {
    pub width: u32,
    pub height: u32,
    pub colorimetry: Colorimetry,
    pub y: Vec<u8>,
    pub uv: Vec<u8>,
}

impl Nv12Image {
    pub fn from_strided(
        colorimetry: Colorimetry,
        y_plane: &[u8],
        uv_plane: &[u8],
        y_stride: usize,
        uv_stride: usize,
        width: u32,
        height: u32,
    ) -> Result<Self> {
        if width == 0 || height == 0 {
            return Err(MediaError::InvalidDimensions {
                width,
                height,
                reason: "dimensions must be non-zero".to_string(),
            });
        }
        let w = width as usize;
        let h = height as usize;
        let uv_row_bytes = w.div_ceil(2) * 2;
        let uv_rows = h.div_ceil(2);

        let mut y = Vec::with_capacity(w * h);
        if y_stride == w {
            y.extend_from_slice(&y_plane[..w * h]);
        } else {
            for row in 0..h {
                let start = row * y_stride;
                y.extend_from_slice(&y_plane[start..start + w]);
            }
        }

        let mut uv = Vec::with_capacity(uv_row_bytes * uv_rows);
        if uv_stride == uv_row_bytes {
            uv.extend_from_slice(&uv_plane[..uv_row_bytes * uv_rows]);
        } else {
            for row in 0..uv_rows {
                let start = row * uv_stride;
                uv.extend_from_slice(&uv_plane[start..start + uv_row_bytes]);
            }
        }

        Ok(Self {
            width,
            height,
            colorimetry,
            y,
            uv,
        })
    }

    pub fn to_rgba(&self) -> Result<RgbaImage> {
        let mut out = Vec::new();
        nv12_to_rgba_into(
            self.colorimetry,
            &self.y,
            &self.uv,
            self.width as usize,
            (self.width as usize).div_ceil(2) * 2,
            self.width,
            self.height,
            &mut out,
        )?;
        RgbaImage::new(self.width, self.height, out)
    }

    pub fn convert_into(&self, dst: &mut RgbaImage) -> Result<()> {
        nv12_to_rgba_into(
            self.colorimetry,
            &self.y,
            &self.uv,
            self.width as usize,
            (self.width as usize).div_ceil(2) * 2,
            self.width,
            self.height,
            &mut dst.data,
        )?;
        dst.width = self.width;
        dst.height = self.height;
        Ok(())
    }
}

/// Convert strided semi-planar NV12 (interleaved UV) limited-range YUV 4:2:0 into a reusable
/// RGBA byte buffer (resized to `width * height * 4` without reallocation when capacity suffices).
#[allow(clippy::too_many_arguments)]
pub fn nv12_to_rgba_into(
    colorimetry: Colorimetry,
    y_plane: &[u8],
    uv_plane: &[u8],
    y_stride: usize,
    uv_stride: usize,
    width: u32,
    height: u32,
    out: &mut Vec<u8>,
) -> Result<()> {
    if width == 0 || height == 0 {
        return Err(MediaError::InvalidDimensions {
            width,
            height,
            reason: "dimensions must be non-zero".to_string(),
        });
    }

    let w = width as usize;
    let h = height as usize;
    let (vr, ug, vg, ub) = yuv_matrix_coeffs(colorimetry);
    let needed = w * h * 4;
    if out.len() != needed {
        out.resize(needed, 0);
    }
    let pair_cols = w / 2;
    let uv_pairs = w.div_ceil(2);
    let has_odd_col = w & 1 == 1;

    // Process 2 rows x 2 cols per UV pair so chroma math runs once per 4 pixels and slices
    // eliminate per-pixel bounds checks.
    let mut row = 0usize;
    while row + 1 < h {
        let y0 = &y_plane[row * y_stride..row * y_stride + w];
        let y1 = &y_plane[(row + 1) * y_stride..(row + 1) * y_stride + w];
        let uv_start = (row / 2) * uv_stride;
        let uv_row = &uv_plane[uv_start..uv_start + uv_pairs * 2];

        let (dst0, dst1) = out[row * w * 4..(row + 2) * w * 4].split_at_mut(w * 4);
        let dst0_pairs = dst0.as_chunks_mut::<8>().0;
        let dst1_pairs = dst1.as_chunks_mut::<8>().0;
        let y0_pairs = y0.as_chunks::<2>().0;
        let y1_pairs = y1.as_chunks::<2>().0;
        let uv_chunks = uv_row.as_chunks::<2>().0;

        for ((((d0, d1), yp0), yp1), uv) in dst0_pairs
            .iter_mut()
            .zip(dst1_pairs.iter_mut())
            .zip(y0_pairs.iter())
            .zip(y1_pairs.iter())
            .zip(uv_chunks.iter())
        {
            let d = i32::from(uv[0]) - 128;
            let e = i32::from(uv[1]) - 128;
            let r_off = vr * e + 128;
            let g_off = -ug * d - vg * e + 128;
            let b_off = ub * d + 128;

            let c00 = 298 * i32::from(yp0[0].saturating_sub(16));
            d0[0] = ((c00 + r_off) >> 8).clamp(0, 255) as u8;
            d0[1] = ((c00 + g_off) >> 8).clamp(0, 255) as u8;
            d0[2] = ((c00 + b_off) >> 8).clamp(0, 255) as u8;
            d0[3] = 255;

            let c01 = 298 * i32::from(yp0[1].saturating_sub(16));
            d0[4] = ((c01 + r_off) >> 8).clamp(0, 255) as u8;
            d0[5] = ((c01 + g_off) >> 8).clamp(0, 255) as u8;
            d0[6] = ((c01 + b_off) >> 8).clamp(0, 255) as u8;
            d0[7] = 255;

            let c10 = 298 * i32::from(yp1[0].saturating_sub(16));
            d1[0] = ((c10 + r_off) >> 8).clamp(0, 255) as u8;
            d1[1] = ((c10 + g_off) >> 8).clamp(0, 255) as u8;
            d1[2] = ((c10 + b_off) >> 8).clamp(0, 255) as u8;
            d1[3] = 255;

            let c11 = 298 * i32::from(yp1[1].saturating_sub(16));
            d1[4] = ((c11 + r_off) >> 8).clamp(0, 255) as u8;
            d1[5] = ((c11 + g_off) >> 8).clamp(0, 255) as u8;
            d1[6] = ((c11 + b_off) >> 8).clamp(0, 255) as u8;
            d1[7] = 255;
        }

        if has_odd_col {
            let uv = uv_chunks[pair_cols];
            let d = i32::from(uv[0]) - 128;
            let e = i32::from(uv[1]) - 128;
            let r_off = vr * e + 128;
            let g_off = -ug * d - vg * e + 128;
            let b_off = ub * d + 128;
            let x = w - 1;
            let p = x * 4;
            let mut px0 = [0u8; 4];
            let mut px1 = [0u8; 4];
            write_yuv_pixel(&mut px0, y0[x], r_off, g_off, b_off);
            write_yuv_pixel(&mut px1, y1[x], r_off, g_off, b_off);
            dst0[p..p + 4].copy_from_slice(&px0);
            dst1[p..p + 4].copy_from_slice(&px1);
        }

        row += 2;
    }

    if row < h {
        let y0 = &y_plane[row * y_stride..row * y_stride + w];
        let uv_start = (row / 2) * uv_stride;
        let uv_row = &uv_plane[uv_start..uv_start + uv_pairs * 2];
        let dst0_px = out[row * w * 4..(row + 1) * w * 4].as_chunks_mut::<4>().0;
        for col in 0..w {
            let uv_idx = (col / 2) * 2;
            let d = i32::from(uv_row[uv_idx]) - 128;
            let e = i32::from(uv_row[uv_idx + 1]) - 128;
            let r_off = vr * e + 128;
            let g_off = -ug * d - vg * e + 128;
            let b_off = ub * d + 128;
            write_yuv_pixel(&mut dst0_px[col], y0[col], r_off, g_off, b_off);
        }
    }

    Ok(())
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
    let mut out = Vec::new();
    nv12_to_rgba_into(
        colorimetry,
        y_plane,
        uv_plane,
        y_stride,
        uv_stride,
        width,
        height,
        &mut out,
    )?;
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

#[derive(Debug, Clone, Copy)]
struct OverlayRun {
    byte_start: usize,
    byte_end: usize,
    opaque: bool,
}

/// Precompiled sparse representation of a premultiplied RGBA overlay pixmap.
///
/// Most pixels inside the video viewport have `alpha == 0`; indexing non-transparent runs once
/// per unique `OverlayScene` lets compositing skip transparent regions completely and `memcpy`
/// fully opaque runs (gutters, solid cards, opaque badges).
#[derive(Debug, Clone)]
pub struct CompiledOverlay {
    expected_len: usize,
    data: Vec<u8>,
    runs: Vec<OverlayRun>,
}

impl CompiledOverlay {
    pub fn from_premul_rgba(overlay_premul: Vec<u8>) -> Result<Self> {
        if !overlay_premul.len().is_multiple_of(4) {
            return Err(MediaError::InvalidBufferLength {
                expected: overlay_premul.len() - (overlay_premul.len() % 4),
                actual: overlay_premul.len(),
            });
        }

        let expected_len = overlay_premul.len();
        let pixels = overlay_premul.as_chunks::<4>().0;
        let mut runs = Vec::new();

        let mut i = 0usize;
        while i < pixels.len() {
            let a = pixels[i][3];
            if a == 0 {
                i += 1;
                continue;
            }

            let start = i;
            if a == 255 {
                i += 1;
                while i < pixels.len() && pixels[i][3] == 255 {
                    i += 1;
                }
                runs.push(OverlayRun {
                    byte_start: start * 4,
                    byte_end: i * 4,
                    opaque: true,
                });
            } else {
                i += 1;
                while i < pixels.len() {
                    let next_a = pixels[i][3];
                    if next_a == 0 || next_a == 255 {
                        break;
                    }
                    i += 1;
                }
                runs.push(OverlayRun {
                    byte_start: start * 4,
                    byte_end: i * 4,
                    opaque: false,
                });
            }
        }

        Ok(Self {
            expected_len,
            data: overlay_premul,
            runs,
        })
    }

    pub fn composite_over_opaque(&self, base_rgba: &mut [u8]) -> Result<()> {
        if base_rgba.len() != self.expected_len {
            return Err(MediaError::InvalidBufferLength {
                expected: self.expected_len,
                actual: base_rgba.len(),
            });
        }

        for run in &self.runs {
            let src_slice = &self.data[run.byte_start..run.byte_end];
            let dst_slice = &mut base_rgba[run.byte_start..run.byte_end];

            if run.opaque {
                dst_slice.copy_from_slice(src_slice);
                continue;
            }

            for (dst, src) in dst_slice
                .as_chunks_mut::<4>()
                .0
                .iter_mut()
                .zip(src_slice.as_chunks::<4>().0)
            {
                let inv_a = 255 - u16::from(src[3]);
                dst[0] =
                    (u16::from(src[0]) + ((u16::from(dst[0]) * inv_a + 127) / 255)).min(255) as u8;
                dst[1] =
                    (u16::from(src[1]) + ((u16::from(dst[1]) * inv_a + 127) / 255)).min(255) as u8;
                dst[2] =
                    (u16::from(src[2]) + ((u16::from(dst[2]) * inv_a + 127) / 255)).min(255) as u8;
                dst[3] = 255;
            }
        }

        Ok(())
    }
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
