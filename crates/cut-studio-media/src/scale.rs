use cut_studio_core::Rect;
use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};

use crate::color::RgbaImage;
use crate::error::{MediaError, Result};

/// SIMD-accelerated Lanczos3 frame cropper and compositor (`fast_image_resize`).
pub struct FrameScaler {
    resizer: Resizer,
}

impl Default for FrameScaler {
    fn default() -> Self {
        Self::new()
    }
}

impl FrameScaler {
    pub fn new() -> Self {
        Self {
            resizer: Resizer::new(),
        }
    }

    /// Crop `crop` (in source pixels) from `src`, scale with Lanczos3 to the scaled `viewport`
    /// dimensions (`viewport * scale`), and blit onto `canvas` at `(viewport.x * scale, viewport.y * scale)`.
    pub fn composite_viewport(
        &mut self,
        src: &RgbaImage,
        crop: Rect,
        viewport: Rect,
        scale: u32,
        canvas: &mut RgbaImage,
    ) -> Result<()> {
        let s = f64::from(scale.max(1));
        let dst_x = (viewport.x * s).round().max(0.0) as u32;
        let dst_y = (viewport.y * s).round().max(0.0) as u32;
        let dst_w = (viewport.width * s).round().max(1.0) as u32;
        let dst_h = (viewport.height * s).round().max(1.0) as u32;

        // Clamp crop rectangle cleanly inside source bounds.
        let src_w_f = f64::from(src.width);
        let src_h_f = f64::from(src.height);
        let crop_x = crop.x.clamp(0.0, (src_w_f - 1.0).max(0.0));
        let crop_y = crop.y.clamp(0.0, (src_h_f - 1.0).max(0.0));
        let crop_w = crop.width.clamp(1.0, (src_w_f - crop_x).max(1.0));
        let crop_h = crop.height.clamp(1.0, (src_h_f - crop_y).max(1.0));

        let src_view = ImageRef::new(src.width, src.height, &src.data, PixelType::U8x4)
            .map_err(|e| MediaError::Scale(format!("invalid source image view: {e}")))?;

        let mut scaled = Image::new(dst_w, dst_h, PixelType::U8x4);
        let options = ResizeOptions::new()
            .resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3))
            .crop(crop_x, crop_y, crop_w, crop_h);

        self.resizer
            .resize(&src_view, &mut scaled, Some(&options))
            .map_err(|e| MediaError::Scale(format!("Lanczos3 resize failed: {e}")))?;

        blit_rgba(
            scaled.buffer(),
            dst_w,
            dst_h,
            &mut canvas.data,
            canvas.width,
            canvas.height,
            dst_x,
            dst_y,
        );

        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
fn blit_rgba(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    dst: &mut [u8],
    dst_w: u32,
    dst_h: u32,
    offset_x: u32,
    offset_y: u32,
) {
    if offset_x >= dst_w || offset_y >= dst_h {
        return;
    }
    let copy_w = src_w.min(dst_w - offset_x) as usize;
    let copy_h = src_h.min(dst_h - offset_y) as usize;
    let src_stride = (src_w as usize) * 4;
    let dst_stride = (dst_w as usize) * 4;
    let row_bytes = copy_w * 4;

    for row in 0..copy_h {
        let src_start = row * src_stride;
        let dst_start = ((offset_y as usize) + row) * dst_stride + (offset_x as usize) * 4;
        dst[dst_start..dst_start + row_bytes]
            .copy_from_slice(&src[src_start..src_start + row_bytes]);
    }
}
