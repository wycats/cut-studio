use std::io::SeekFrom;
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, Bytes, to_bytes};
use axum::extract::State;
use axum::http::header::{
    ACCEPT_RANGES, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_SECURITY_POLICY,
    CONTENT_TYPE, ETAG, HOST, IF_MATCH, IF_NONE_MATCH, ORIGIN, RANGE, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::stream;
use percent_encoding::percent_decode_str;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

use crate::assets::studio_asset;
use crate::error::{CliError, Result};
use crate::project::{ProjectStore, TakeMedia};

const MAX_CUT_BODY_BYTES: usize = 1024 * 1024;
const CSP_HEADER: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'";
const CORP_HEADER_NAME: HeaderName = HeaderName::from_static("cross-origin-resource-policy");

#[derive(Clone)]
struct StudioState {
    store: ProjectStore,
    origin: Arc<String>,
}

pub struct StudioServer {
    pub origin: String,
    pub port: u16,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl StudioServer {
    pub async fn close(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
    }
}

impl Drop for StudioServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

pub fn is_localhost_host(host: &str) -> bool {
    let (hostname, port) = match host.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (host, None),
    };
    if let Some(p) = port
        && (p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }

    let lower = hostname.to_ascii_lowercase();
    if lower == "localhost" {
        return true;
    }
    let Some(prefix) = lower.strip_suffix(".localhost") else {
        return false;
    };
    if prefix.is_empty() {
        return false;
    }
    prefix.split('.').all(|label| {
        !label.is_empty()
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
}

pub fn allowed_host(host: Option<&str>, origin: &str) -> bool {
    let Some(host) = host else {
        return false;
    };
    if format!("http://{host}") == origin {
        return true;
    }
    is_localhost_host(host)
}

pub fn allowed_origin(req_origin: Option<&str>, host: Option<&str>, origin: &str) -> bool {
    let Some(req_origin) = req_origin else {
        return true;
    };
    if req_origin == origin {
        return true;
    }
    let Some(host) = host else {
        return false;
    };
    if !allowed_host(Some(host), origin) {
        return false;
    }
    req_origin == format!("http://{host}") || req_origin == format!("https://{host}")
}

fn attach_security_headers(response: &mut Response, preserve_cache_control: bool) {
    let headers = response.headers_mut();
    if !preserve_cache_control {
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(CORP_HEADER_NAME, HeaderValue::from_static("same-origin"));
    headers.insert(
        CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CSP_HEADER),
    );
}

fn header_str<'a>(headers: &'a HeaderMap, name: &HeaderName) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

fn strip_etag_quotes(raw: &str) -> &str {
    raw.trim().trim_matches('"')
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RangeResult {
    Full { start: u64, end: u64 },
    Partial { start: u64, end: u64 },
    Unsatisfiable,
}

fn parse_byte_range(range_header: Option<&str>, size: u64) -> RangeResult {
    let Some(range) = range_header else {
        if size == 0 {
            return RangeResult::Full { start: 0, end: 0 };
        }
        return RangeResult::Full {
            start: 0,
            end: size - 1,
        };
    };

    if size == 0 {
        return RangeResult::Unsatisfiable;
    }

    let Some(spec) = range.strip_prefix("bytes=") else {
        return RangeResult::Unsatisfiable;
    };
    let Some((start_str, end_str)) = spec.split_once('-') else {
        return RangeResult::Unsatisfiable;
    };
    if end_str.contains('-') || end_str.contains(',') {
        return RangeResult::Unsatisfiable;
    }
    if start_str.is_empty() && end_str.is_empty() {
        return RangeResult::Unsatisfiable;
    }
    if !start_str.bytes().all(|b| b.is_ascii_digit())
        || !end_str.bytes().all(|b| b.is_ascii_digit())
    {
        return RangeResult::Unsatisfiable;
    }

    let (start, end) = if start_str.is_empty() {
        let suffix: u64 = match end_str.parse() {
            Ok(v) if v > 0 => v,
            _ => return RangeResult::Unsatisfiable,
        };
        (size.saturating_sub(suffix), size - 1)
    } else {
        let start: u64 = match start_str.parse() {
            Ok(v) => v,
            Err(_) => return RangeResult::Unsatisfiable,
        };
        let end: u64 = if end_str.is_empty() {
            size - 1
        } else {
            match end_str.parse::<u64>() {
                Ok(v) => v.min(size - 1),
                Err(_) => return RangeResult::Unsatisfiable,
            }
        };
        (start, end)
    };

    if start > end || start >= size {
        return RangeResult::Unsatisfiable;
    }

    RangeResult::Partial { start, end }
}

async fn serve_media(range_header: Option<&str>, media: TakeMedia) -> Response {
    let content_type = media.content_type();
    match media {
        TakeMedia::Embedded { bytes, .. } => {
            let size = bytes.len() as u64;
            match parse_byte_range(range_header, size) {
                RangeResult::Unsatisfiable => {
                    let mut res = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                    res.headers_mut().insert(
                        CONTENT_RANGE,
                        HeaderValue::from_str(&format!("bytes */{size}")).unwrap(),
                    );
                    attach_security_headers(&mut res, false);
                    res
                }
                RangeResult::Full { .. } => {
                    let mut res = (StatusCode::OK, bytes.to_vec()).into_response();
                    let h = res.headers_mut();
                    h.insert(
                        CACHE_CONTROL,
                        HeaderValue::from_static("private, max-age=3600, immutable"),
                    );
                    h.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
                    h.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                    h.insert(
                        CONTENT_LENGTH,
                        HeaderValue::from_str(&size.to_string()).unwrap(),
                    );
                    attach_security_headers(&mut res, true);
                    res
                }
                RangeResult::Partial { start, end } => {
                    let slice = bytes[start as usize..=end as usize].to_vec();
                    let len = slice.len();
                    let mut res = (StatusCode::PARTIAL_CONTENT, slice).into_response();
                    let h = res.headers_mut();
                    h.insert(
                        CACHE_CONTROL,
                        HeaderValue::from_static("private, max-age=3600, immutable"),
                    );
                    h.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
                    h.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                    h.insert(
                        CONTENT_LENGTH,
                        HeaderValue::from_str(&len.to_string()).unwrap(),
                    );
                    h.insert(
                        CONTENT_RANGE,
                        HeaderValue::from_str(&format!("bytes {start}-{end}/{size}")).unwrap(),
                    );
                    attach_security_headers(&mut res, true);
                    res
                }
            }
        }
        TakeMedia::File { path, .. } => {
            let meta = match tokio::fs::metadata(&path).await {
                Ok(m) => m,
                Err(_) => {
                    let mut res =
                        (StatusCode::NOT_FOUND, "Missing or invalid take").into_response();
                    attach_security_headers(&mut res, false);
                    return res;
                }
            };
            let size = meta.len();
            match parse_byte_range(range_header, size) {
                RangeResult::Unsatisfiable => {
                    let mut res = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                    res.headers_mut().insert(
                        CONTENT_RANGE,
                        HeaderValue::from_str(&format!("bytes */{size}")).unwrap(),
                    );
                    attach_security_headers(&mut res, false);
                    res
                }
                RangeResult::Full { start, end } | RangeResult::Partial { start, end } => {
                    let is_partial = range_header.is_some();
                    let len = if size == 0 { 0 } else { end - start + 1 };
                    let mut file = match tokio::fs::File::open(&path).await {
                        Ok(f) => f,
                        Err(_) => {
                            let mut res = (StatusCode::INTERNAL_SERVER_ERROR, "Studio I/O error")
                                .into_response();
                            attach_security_headers(&mut res, false);
                            return res;
                        }
                    };
                    if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
                        let mut res =
                            (StatusCode::INTERNAL_SERVER_ERROR, "Studio I/O error").into_response();
                        attach_security_headers(&mut res, false);
                        return res;
                    }

                    let body = if len == 0 {
                        Body::empty()
                    } else {
                        const CHUNK_SIZE: usize = 64 * 1024;
                        let reader = file.take(len);
                        let chunk_stream = stream::try_unfold(
                            (reader, vec![0u8; CHUNK_SIZE]),
                            |(mut reader, mut buf)| async move {
                                let n = reader.read(&mut buf).await?;
                                if n == 0 {
                                    Ok::<_, std::io::Error>(None)
                                } else {
                                    let chunk = Bytes::copy_from_slice(&buf[..n]);
                                    Ok(Some((chunk, (reader, buf))))
                                }
                            },
                        );
                        Body::from_stream(chunk_stream)
                    };

                    let status = if is_partial {
                        StatusCode::PARTIAL_CONTENT
                    } else {
                        StatusCode::OK
                    };
                    let mut res = (status, body).into_response();
                    let h = res.headers_mut();
                    h.insert(
                        CACHE_CONTROL,
                        HeaderValue::from_static("private, max-age=3600, immutable"),
                    );
                    h.insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
                    h.insert(ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                    h.insert(
                        CONTENT_LENGTH,
                        HeaderValue::from_str(&len.to_string()).unwrap(),
                    );
                    if is_partial {
                        h.insert(
                            CONTENT_RANGE,
                            HeaderValue::from_str(&format!("bytes {start}-{end}/{size}")).unwrap(),
                        );
                    }
                    attach_security_headers(&mut res, true);
                    res
                }
            }
        }
    }
}

async fn handle_request(State(state): State<StudioState>, req: Request<Body>) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let headers = req.headers().clone();

    let host = header_str(&headers, &HOST);
    let req_origin = header_str(&headers, &ORIGIN);
    if !allowed_host(host, &state.origin) || !allowed_origin(req_origin, host, &state.origin) {
        let mut res = StatusCode::FORBIDDEN.into_response();
        attach_security_headers(&mut res, false);
        return res;
    }

    if method == Method::PUT && path == "/api/cut" {
        let content_type = header_str(&headers, &CONTENT_TYPE);
        if req_origin.is_none()
            || !allowed_origin(req_origin, host, &state.origin)
            || content_type != Some("application/json")
        {
            let mut res = StatusCode::FORBIDDEN.into_response();
            attach_security_headers(&mut res, false);
            return res;
        }

        let body_bytes = match to_bytes(req.into_body(), MAX_CUT_BODY_BYTES).await {
            Ok(bytes) => bytes,
            Err(_) => {
                let mut res = (StatusCode::BAD_REQUEST, "Cut exceeds 1 MiB").into_response();
                attach_security_headers(&mut res, false);
                return res;
            }
        };

        let parsed: Value = match serde_json::from_slice(&body_bytes) {
            Ok(v) => v,
            Err(err) => {
                let mut res = (StatusCode::BAD_REQUEST, err.to_string()).into_response();
                attach_security_headers(&mut res, false);
                return res;
            }
        };

        let expected = header_str(&headers, &IF_MATCH).map(strip_etag_quotes);
        match state.store.save(parsed, expected).await {
            Ok((saved, revision)) => {
                let body = serde_json::to_vec(&saved).unwrap_or_default();
                let mut res = (StatusCode::OK, body).into_response();
                res.headers_mut()
                    .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                res.headers_mut().insert(
                    ETAG,
                    HeaderValue::from_str(&format!("\"{revision}\"")).unwrap(),
                );
                attach_security_headers(&mut res, false);
                return res;
            }
            Err(CliError::Conflict { current, revision }) => {
                let payload = json!({
                    "message": "Cut changed on disk since this tab loaded.",
                    "cut": current,
                    "revision": revision,
                });
                let body = serde_json::to_vec(&payload).unwrap_or_default();
                let mut res = (StatusCode::CONFLICT, body).into_response();
                res.headers_mut()
                    .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                res.headers_mut().insert(
                    ETAG,
                    HeaderValue::from_str(&format!("\"{revision}\"")).unwrap(),
                );
                attach_security_headers(&mut res, false);
                return res;
            }
            Err(CliError::Io(_)) => {
                let mut res =
                    (StatusCode::INTERNAL_SERVER_ERROR, "Studio I/O error").into_response();
                attach_security_headers(&mut res, false);
                return res;
            }
            Err(err) => {
                let mut res = (StatusCode::BAD_REQUEST, err.to_string()).into_response();
                attach_security_headers(&mut res, false);
                return res;
            }
        }
    }

    if method != Method::GET {
        let mut res = StatusCode::METHOD_NOT_ALLOWED.into_response();
        attach_security_headers(&mut res, false);
        return res;
    }

    if path == "/api/project" {
        match state.store.reload().await {
            Ok((project, revision)) => {
                let etag = format!("\"{revision}\"");
                if let Some(inm) = header_str(&headers, &IF_NONE_MATCH)
                    && strip_etag_quotes(inm) == revision
                {
                    let mut res = StatusCode::NOT_MODIFIED.into_response();
                    res.headers_mut()
                        .insert(ETAG, HeaderValue::from_str(&etag).unwrap());
                    attach_security_headers(&mut res, false);
                    return res;
                }
                let body = serde_json::to_vec(&project).unwrap_or_default();
                let mut res = (StatusCode::OK, body).into_response();
                res.headers_mut()
                    .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                res.headers_mut()
                    .insert(ETAG, HeaderValue::from_str(&etag).unwrap());
                attach_security_headers(&mut res, false);
                return res;
            }
            Err(_) => {
                let mut res =
                    (StatusCode::INTERNAL_SERVER_ERROR, "Studio I/O error").into_response();
                attach_security_headers(&mut res, false);
                return res;
            }
        }
    }

    if path == "/api/takes" {
        match state.store.list_takes().await {
            Ok(takes) => {
                let body = serde_json::to_vec(&takes).unwrap_or_default();
                let mut res = (StatusCode::OK, body).into_response();
                res.headers_mut()
                    .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                attach_security_headers(&mut res, false);
                return res;
            }
            Err(_) => {
                let mut res =
                    (StatusCode::INTERNAL_SERVER_ERROR, "Studio I/O error").into_response();
                attach_security_headers(&mut res, false);
                return res;
            }
        }
    }

    if let Some(encoded_pin) = path.strip_prefix("/api/takes/") {
        let pin = percent_decode_str(encoded_pin).decode_utf8_lossy();
        match state.store.load_take(&pin).await {
            Ok(take) => {
                let body = serde_json::to_vec(&take).unwrap_or_default();
                let mut res = (StatusCode::OK, body).into_response();
                res.headers_mut()
                    .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                attach_security_headers(&mut res, false);
                return res;
            }
            Err(_) => {
                let mut res = (StatusCode::NOT_FOUND, "Missing or invalid take").into_response();
                attach_security_headers(&mut res, false);
                return res;
            }
        }
    }

    if let Some((content_type, bytes)) = studio_asset(&path) {
        let mut res = (StatusCode::OK, bytes).into_response();
        res.headers_mut()
            .insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
        attach_security_headers(&mut res, false);
        return res;
    }

    if let Some(encoded_pin) = path.strip_prefix("/media/") {
        let pin = percent_decode_str(encoded_pin).decode_utf8_lossy();
        match state.store.media_for(&pin).await {
            Ok(media) => {
                return serve_media(header_str(&headers, &RANGE), media).await;
            }
            Err(_) => {
                let mut res = (StatusCode::NOT_FOUND, "Missing or invalid take").into_response();
                attach_security_headers(&mut res, false);
                return res;
            }
        }
    }

    let mut res = StatusCode::NOT_FOUND.into_response();
    attach_security_headers(&mut res, false);
    res
}

pub async fn start_studio(store: ProjectStore, port: u16) -> Result<StudioServer> {
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    let actual_port = listener.local_addr()?.port();
    let origin = format!("http://127.0.0.1:{actual_port}");

    let state = StudioState {
        store,
        origin: Arc::new(origin.clone()),
    };

    let app = Router::new().fallback(handle_request).with_state(state);
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    let task = tokio::spawn(async move {
        let server = axum::serve(listener, app).with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        });
        let _ = server.await;
    });

    Ok(StudioServer {
        origin,
        port: actual_port,
        shutdown_tx: Some(shutdown_tx),
        task: Some(task),
    })
}
