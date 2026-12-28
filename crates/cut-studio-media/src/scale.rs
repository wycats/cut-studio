use cut_studio_core::Rect;
use fast_image_resize::images::{Image, ImageRef};
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};

use crate::color::RgbaImage;
use crate::error::{MediaError, Result};

/// SIMD-accelerated Lanczos3 frame cropper and compositor (`fast_image_resize`).
pub struct FrameScaler {
    resizer: Resizer,
    scratch: Option<Image<'static>>,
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
            scratch: None,
        }
    }

    /// Crop `crop` (in source pixels) from `src`, scale with alpha-aware Lanczos3 to the scaled
    /// `viewport` dimensions (`viewport * scale`), and blit onto `canvas` at
    /// `(viewport.x * scale, viewport.y * scale)`.
    pub fn composite_viewport(
        &mut self,
        src: &RgbaImage,
        crop: Rect,
        viewport: Rect,
        scale: u32,
        canvas: &mut RgbaImage,
    ) -> Result<()> {
        self.composite_viewport_inner(src, crop, viewport, scale, canvas, true)
    }

    /// Like [`Self::composite_viewport`] for sources already verified to be fully opaque
    /// (`alpha == 255` everywhere, such as decoded video frames and flattened stills), skipping
    /// premultiply/divide alpha passes for faster SIMD scaling.
    pub fn composite_viewport_opaque(
        &mut self,
        src: &RgbaImage,
        crop: Rect,
        viewport: Rect,
        scale: u32,
        canvas: &mut RgbaImage,
    ) -> Result<()> {
        self.composite_viewport_inner(src, crop, viewport, scale, canvas, false)
    }

    fn composite_viewport_inner(
        &mut self,
        src: &RgbaImage,
        crop: Rect,
        viewport: Rect,
        scale: u32,
        canvas: &mut RgbaImage,
        use_alpha: bool,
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

        // 1:1 integer-aligned fast path: copy directly without running Lanczos3 convolution.
        if (crop_x - crop_x.round()).abs() < 1e-6
            && (crop_y - crop_y.round()).abs() < 1e-6
            && (crop_w - f64::from(dst_w)).abs() < 1e-6
            && (crop_h - f64::from(dst_h)).abs() < 1e-6
        {
            blit_cropped_rgba(
                &src.data,
                src.width,
                src.height,
                crop_x.round() as u32,
                crop_y.round() as u32,
                dst_w,
                dst_h,
                &mut canvas.data,
                canvas.width,
                canvas.height,
                dst_x,
                dst_y,
            );
            return Ok(());
        }

        let src_view = ImageRef::new(src.width, src.height, &src.data, PixelType::U8x4)
            .map_err(|e| MediaError::Scale(format!("invalid source image view: {e}")))?;

        let needs_alloc = self
            .scratch
            .as_ref()
            .is_none_or(|img| img.width() != dst_w || img.height() != dst_h);
        if needs_alloc {
            self.scratch = Some(Image::new(dst_w, dst_h, PixelType::U8x4));
        }
        let scaled = self.scratch.as_mut().unwrap();

        let options = ResizeOptions::new()
            .resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3))
            .use_alpha(use_alpha)
            .crop(crop_x, crop_y, crop_w, crop_h);

        self.resizer
            .resize(&src_view, scaled, Some(&options))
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
fn blit_cropped_rgba(
    src: &[u8],
    src_w: u32,
    src_h: u32,
    src_x: u32,
    src_y: u32,
    copy_w: u32,
    copy_h: u32,
    dst: &mut [u8],
    dst_w: u32,
    dst_h: u32,
    dst_x: u32,
    dst_y: u32,
) {
    if src_x >= src_w || src_y >= src_h || dst_x >= dst_w || dst_y >= dst_h {
        return;
    }
    let w = copy_w.min(src_w - src_x).min(dst_w - dst_x) as usize;
    let h = copy_h.min(src_h - src_y).min(dst_h - dst_y) as usize;
    let src_stride = (src_w as usize) * 4;
    let dst_stride = (dst_w as usize) * 4;
    let row_bytes = w * 4;

    for row in 0..h {
        let src_start = ((src_y as usize) + row) * src_stride + (src_x as usize) * 4;
        let dst_start = ((dst_y as usize) + row) * dst_stride + (dst_x as usize) * 4;
        dst[dst_start..dst_start + row_bytes]
            .copy_from_slice(&src[src_start..src_start + row_bytes]);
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
