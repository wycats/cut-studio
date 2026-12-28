//! Built-in native media and rendering engine for Cut Studio.
//!
//! Provides zero-dependency H.264 encode/decode (VideoToolbox on macOS, Media Foundation on
//! Windows, and portable Cisco OpenH264 everywhere), fast-start BT.709 MP4 mux/demux,
//! SIMD Lanczos3 scaling, static still rasterization without `fontconfig`, and native
//! `OverlayScene` rendering via `tiny-skia` + `parley` + `swash`.

pub mod atomic;
pub mod codec;
pub mod color;
pub mod error;
pub mod export;
pub mod ingest;
pub mod mp4;
pub mod raster;
pub mod scale;

pub use atomic::{write_file_atomic, write_file_atomic_with_mode};

pub use codec::{
    AvccConfig, DecodedFrame, DecodedPicture, DecodedPictureFrame, EncodeMode, EncodedPacket,
    EncoderBackend, EncoderConfig, H264Decoder, H264Encoder, create_decoder, create_encoder,
};
pub use color::{
    Colorimetry, CompiledOverlay, Nv12Image, RgbaImage, Yuv420Planar, composite_premul_over_opaque,
    nv12_to_rgba, nv12_to_rgba_into, pad_even_rgba, rgba_to_yuv420p_bt709, round_up_even,
    yuv420p_bt709_to_rgba, yuv420p_to_rgba,
};
pub use error::{MediaError, Result};
pub use export::{ExportOptions, ExportProgress, ExportResult, export_composition};
pub use ingest::{IngestConfig, IngestResult, IngestSession};
pub use mp4::{
    FastStartMp4Writer, Mp4FrameStream, Mp4Source, VideoTrackInfo, inject_bt709_colr_box,
    read_mp4_colr_colorimetry,
};
pub use raster::{OverlayRasterizer, decode_png_rgba, load_png_rgba, rasterize_svg_rgba};
pub use scale::FrameScaler;
