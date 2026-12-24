use std::collections::BTreeMap;

use cut_studio_core::{BoundFrame, BuildInfo, CodeMap, EvidenceEvent, MediaScale, StillFile};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::error::{CliError, Result};
use crate::stage::InstalledExtension;

pub const PROTOCOL_VERSION: u32 = 1;
pub const MAX_IPC_FRAME_BYTES: usize = 64 * 1024 * 1024;

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameKind {
    Hello = 1,
    Config = 2,
    VideoStart = 3,
    Frame = 4,
    FrameAck = 5,
    Snapshot = 6,
    Evidence = 7,
    Commit = 8,
    Abort = 9,
    Result = 10,
}

impl FrameKind {
    pub fn from_u8(byte: u8) -> Result<Self> {
        match byte {
            1 => Ok(Self::Hello),
            2 => Ok(Self::Config),
            3 => Ok(Self::VideoStart),
            4 => Ok(Self::Frame),
            5 => Ok(Self::FrameAck),
            6 => Ok(Self::Snapshot),
            7 => Ok(Self::Evidence),
            8 => Ok(Self::Commit),
            9 => Ok(Self::Abort),
            10 => Ok(Self::Result),
            other => Err(CliError::Ipc(format!("Unknown IPC frame kind: {other}"))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelloMessage {
    pub protocol_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sdk_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageHandleConfig {
    pub profile: String,
    pub cdp_url: String,
    pub browser_path: String,
    pub workspace: String,
    pub app_contents_path: String,
    pub vsix_sha256: Option<String>,
    pub vscode_version: String,
    pub extensions: Vec<InstalledExtension>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundled_extensions: Option<Vec<InstalledExtension>>,
    pub build_scope: String,
    pub settings: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigMessage {
    pub scene_id: String,
    pub module_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    pub root: String,
    pub fixtures_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixture_default: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixture_override: Option<String>,
    pub rehearse: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cdp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage_handle: Option<StageHandleConfig>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoStartMessage {
    pub width: u32,
    pub height: u32,
    pub scale: MediaScale,
    pub fps: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FrameMessage {
    pub seq: u64,
    pub elapsed_ms: f64,
    pub png_bytes: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameAckMessage {
    pub seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotHeader {
    pub file: StillFile,
    pub width: u32,
    pub height: u32,
    pub scale: MediaScale,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotMessage {
    pub header: SnapshotHeader,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceMessage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub events: Option<Vec<EvidenceEvent>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Vec<BoundFrame>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<CodeMap>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<BTreeMap<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<BuildInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CommitMessage {
    #[serde(rename_all = "camelCase")]
    Video {
        end_ms: f64,
    },
    Snapshot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AbortMessage {
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ResultMessage {
    Ok { ok: bool, pin: String },
    Err { ok: bool, message: String },
}

impl ResultMessage {
    pub fn ok(pin: String) -> Self {
        Self::Ok { ok: true, pin }
    }

    pub fn err(message: String) -> Self {
        Self::Err { ok: false, message }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum IpcMessage {
    Hello(HelloMessage),
    Config(Box<ConfigMessage>),
    VideoStart(VideoStartMessage),
    Frame(FrameMessage),
    FrameAck(FrameAckMessage),
    Snapshot(SnapshotMessage),
    Evidence(Box<EvidenceMessage>),
    Commit(CommitMessage),
    Abort(AbortMessage),
    Result(ResultMessage),
}

pub async fn write_ipc_message<W: AsyncWrite + Unpin>(
    writer: &mut W,
    message: &IpcMessage,
) -> Result<()> {
    let (kind, payload): (FrameKind, Vec<u8>) = match message {
        IpcMessage::Hello(msg) => (FrameKind::Hello, serde_json::to_vec(msg)?),
        IpcMessage::Config(msg) => (FrameKind::Config, serde_json::to_vec(msg)?),
        IpcMessage::VideoStart(msg) => (FrameKind::VideoStart, serde_json::to_vec(msg)?),
        IpcMessage::Frame(msg) => {
            let mut buf = Vec::with_capacity(20 + msg.png_bytes.len());
            buf.extend_from_slice(&msg.seq.to_be_bytes());
            buf.extend_from_slice(&msg.elapsed_ms.to_be_bytes());
            let byte_len = u32::try_from(msg.png_bytes.len())
                .map_err(|_| CliError::Ipc("Frame payload exceeds u32 length".into()))?;
            buf.extend_from_slice(&byte_len.to_be_bytes());
            buf.extend_from_slice(&msg.png_bytes);
            (FrameKind::Frame, buf)
        }
        IpcMessage::FrameAck(msg) => (FrameKind::FrameAck, serde_json::to_vec(msg)?),
        IpcMessage::Snapshot(msg) => {
            let header_json = serde_json::to_vec(&msg.header)?;
            let header_len = u32::try_from(header_json.len())
                .map_err(|_| CliError::Ipc("Snapshot header exceeds u32 length".into()))?;
            let mut buf = Vec::with_capacity(4 + header_json.len() + msg.bytes.len());
            buf.extend_from_slice(&header_len.to_be_bytes());
            buf.extend_from_slice(&header_json);
            buf.extend_from_slice(&msg.bytes);
            (FrameKind::Snapshot, buf)
        }
        IpcMessage::Evidence(msg) => (FrameKind::Evidence, serde_json::to_vec(msg)?),
        IpcMessage::Commit(msg) => (FrameKind::Commit, serde_json::to_vec(msg)?),
        IpcMessage::Abort(msg) => (FrameKind::Abort, serde_json::to_vec(msg)?),
        IpcMessage::Result(msg) => (FrameKind::Result, serde_json::to_vec(msg)?),
    };

    let body_len = 1usize
        .checked_add(payload.len())
        .ok_or_else(|| CliError::Ipc("IPC frame length overflow".into()))?;
    if body_len > MAX_IPC_FRAME_BYTES {
        return Err(CliError::Ipc(format!(
            "IPC frame exceeds maximum size ({body_len} > {MAX_IPC_FRAME_BYTES})"
        )));
    }
    let header_len = u32::try_from(body_len)
        .map_err(|_| CliError::Ipc("IPC frame length exceeds u32".into()))?;

    writer.write_all(&header_len.to_be_bytes()).await?;
    writer.write_all(&[kind as u8]).await?;
    writer.write_all(&payload).await?;
    writer.flush().await?;
    Ok(())
}

pub async fn read_ipc_message<R: AsyncRead + Unpin>(reader: &mut R) -> Result<Option<IpcMessage>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(err) => return Err(err.into()),
    }

    let body_len = u32::from_be_bytes(len_buf) as usize;
    if body_len == 0 || body_len > MAX_IPC_FRAME_BYTES {
        return Err(CliError::Ipc(format!(
            "Invalid IPC frame length: {body_len}"
        )));
    }

    let mut kind_buf = [0u8; 1];
    reader.read_exact(&mut kind_buf).await?;
    let kind = FrameKind::from_u8(kind_buf[0])?;

    let payload_len = body_len - 1;
    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 {
        reader.read_exact(&mut payload).await?;
    }

    let msg = match kind {
        FrameKind::Hello => IpcMessage::Hello(serde_json::from_slice(&payload)?),
        FrameKind::Config => IpcMessage::Config(Box::new(serde_json::from_slice(&payload)?)),
        FrameKind::VideoStart => IpcMessage::VideoStart(serde_json::from_slice(&payload)?),
        FrameKind::Frame => {
            if payload.len() < 20 {
                return Err(CliError::Ipc("Truncated binary frame header".into()));
            }
            let seq = u64::from_be_bytes(payload[0..8].try_into().unwrap());
            let elapsed_ms = f64::from_be_bytes(payload[8..16].try_into().unwrap());
            let byte_len = u32::from_be_bytes(payload[16..20].try_into().unwrap()) as usize;
            if payload.len() != 20 + byte_len {
                return Err(CliError::Ipc(format!(
                    "Frame payload length mismatch (header {byte_len}, actual {})",
                    payload.len() - 20
                )));
            }
            IpcMessage::Frame(FrameMessage {
                seq,
                elapsed_ms,
                png_bytes: payload[20..].to_vec(),
            })
        }
        FrameKind::FrameAck => IpcMessage::FrameAck(serde_json::from_slice(&payload)?),
        FrameKind::Snapshot => {
            if payload.len() < 4 {
                return Err(CliError::Ipc("Truncated snapshot header length".into()));
            }
            let header_len = u32::from_be_bytes(payload[0..4].try_into().unwrap()) as usize;
            if payload.len() < 4 + header_len {
                return Err(CliError::Ipc("Truncated snapshot JSON header".into()));
            }
            let header: SnapshotHeader = serde_json::from_slice(&payload[4..4 + header_len])?;
            IpcMessage::Snapshot(SnapshotMessage {
                header,
                bytes: payload[4 + header_len..].to_vec(),
            })
        }
        FrameKind::Evidence => IpcMessage::Evidence(Box::new(serde_json::from_slice(&payload)?)),
        FrameKind::Commit => IpcMessage::Commit(serde_json::from_slice(&payload)?),
        FrameKind::Abort => IpcMessage::Abort(serde_json::from_slice(&payload)?),
        FrameKind::Result => IpcMessage::Result(serde_json::from_slice(&payload)?),
    };

    Ok(Some(msg))
}
