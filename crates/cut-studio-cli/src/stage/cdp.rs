use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::Message;

use crate::error::{CliError, Result};
use crate::stage::validate_loopback_endpoint;

/// Minimal raw HTTP/1.1 GET client restricted strictly to loopback (`127.0.0.1:<port>`).
///
/// Chromium's DevTools HTTP server (`net::HttpServer`) ignores `Connection: close` and keeps the
/// TCP connection open after sending `Content-Length` bytes, so this reader parses headers
/// incrementally and stops as soon as the declared `Content-Length` (or terminating chunk) arrives.
pub async fn http_get_loopback(url: &str, path: &str, req_timeout: Duration) -> Result<Vec<u8>> {
    let port = validate_loopback_endpoint(url)?;
    let addr = format!("127.0.0.1:{port}");

    timeout(req_timeout, async move {
        let mut stream = TcpStream::connect(&addr).await?;
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAccept: application/json\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await?;
        stream.flush().await?;

        let mut raw = Vec::new();
        let mut buf = [0u8; 4096];
        let header_end = loop {
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos;
            }
            let n = stream.read(&mut buf).await?;
            if n == 0 {
                return Err(CliError::Stage(
                    "Malformed HTTP response from loopback endpoint".into(),
                ));
            }
            raw.extend_from_slice(&buf[..n]);
        };

        let header_text = std::str::from_utf8(&raw[..header_end])
            .map_err(|_| CliError::Stage("Non-UTF8 HTTP headers from loopback endpoint".into()))?;
        let status_line = header_text.lines().next().unwrap_or("");
        let status_code = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        if !(200..300).contains(&status_code) {
            return Err(CliError::Stage(format!(
                "Loopback HTTP {path} returned status {status_code}"
            )));
        }

        let mut content_length: Option<usize> = None;
        let mut is_chunked = false;
        for line in header_text.lines().skip(1) {
            let lower = line.to_ascii_lowercase();
            if let Some(rest) = lower.strip_prefix("content-length:") {
                content_length = rest.trim().parse::<usize>().ok();
            } else if lower.starts_with("transfer-encoding:") && lower.contains("chunked") {
                is_chunked = true;
            }
        }

        let body_start = header_end + 4;
        if is_chunked {
            loop {
                if let Some(decoded) = try_decode_chunked_body(&raw[body_start..])? {
                    return Ok(decoded);
                }
                let n = stream.read(&mut buf).await?;
                if n == 0 {
                    return Err(CliError::Stage("Truncated chunked HTTP body".into()));
                }
                raw.extend_from_slice(&buf[..n]);
            }
        }

        if let Some(expected_len) = content_length {
            while raw.len() - body_start < expected_len {
                let n = stream.read(&mut buf).await?;
                if n == 0 {
                    return Err(CliError::Stage(
                        "Truncated HTTP body from loopback endpoint".into(),
                    ));
                }
                raw.extend_from_slice(&buf[..n]);
            }
            return Ok(raw[body_start..body_start + expected_len].to_vec());
        }

        stream.read_to_end(&mut raw).await?;
        Ok(raw[body_start..].to_vec())
    })
    .await
    .map_err(|_| CliError::Stage(format!("Timed out fetching {url}{path}")))?
}

fn try_decode_chunked_body(mut input: &[u8]) -> Result<Option<Vec<u8>>> {
    let mut out = Vec::new();
    loop {
        let Some(crlf) = input.windows(2).position(|w| w == b"\r\n") else {
            return Ok(None);
        };
        let size_line = std::str::from_utf8(&input[..crlf])
            .map_err(|_| CliError::Stage("Invalid chunked size line".into()))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| CliError::Stage("Invalid hex chunk size".into()))?;
        input = &input[crlf + 2..];
        if size == 0 {
            if input.starts_with(b"\r\n") || input.windows(4).any(|w| w == b"\r\n\r\n") {
                return Ok(Some(out));
            }
            return Ok(None);
        }
        if input.len() < size + 2 {
            return Ok(None);
        }
        if &input[size..size + 2] != b"\r\n" {
            return Err(CliError::Stage("Malformed chunked HTTP terminator".into()));
        }
        out.extend_from_slice(&input[..size]);
        input = &input[size + 2..];
    }
}

struct CdpClient {
    ws: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
    next_id: u64,
}

impl CdpClient {
    async fn connect(ws_url: &str) -> Result<Self> {
        let (ws, _) = tokio_tungstenite::connect_async(ws_url)
            .await
            .map_err(|err| CliError::Stage(format!("CDP WebSocket connect failed: {err}")))?;
        Ok(Self { ws, next_id: 1 })
    }

    async fn send(&mut self, method: &str, params: Value) -> Result<Value> {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({ "id": id, "method": method, "params": params });
        self.ws
            .send(Message::Text(msg.to_string().into()))
            .await
            .map_err(|err| CliError::Stage(format!("CDP send {method} failed: {err}")))?;

        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let next = timeout(remaining, self.ws.next())
                .await
                .map_err(|_| CliError::Stage(format!("CDP call {method} timed out")))?;
            let Some(frame) = next else {
                return Err(CliError::Stage(format!(
                    "CDP WebSocket closed waiting for {method}"
                )));
            };
            let frame = frame
                .map_err(|err| CliError::Stage(format!("CDP read error for {method}: {err}")))?;
            if let Message::Text(text) = frame {
                let parsed: Value = serde_json::from_str(&text)?;
                if parsed.get("id").and_then(Value::as_u64) == Some(id) {
                    if let Some(err) = parsed.get("error") {
                        return Err(CliError::Stage(format!("CDP {method} error: {err}")));
                    }
                    return Ok(parsed.get("result").cloned().unwrap_or(Value::Null));
                }
            }
        }
        Err(CliError::Stage(format!("CDP call {method} timed out")))
    }

    async fn eval_value(&mut self, expression: &str) -> Result<Value> {
        let result = self
            .send(
                "Runtime.evaluate",
                json!({ "expression": expression, "returnByValue": true }),
            )
            .await?;
        if let Some(exc) = result.get("exceptionDetails") {
            return Err(CliError::Stage(format!("CDP evaluate exception: {exc}")));
        }
        Ok(result
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    async fn close(mut self) {
        let _ = self.ws.close(None).await;
    }
}

/// Mirror `enableDoNotDisturb` from `src/vscode/workbench.ts` directly over loopback CDP without
/// Playwright or Node.
pub async fn warm_do_not_disturb_cdp(cdp_url: &str) -> Result<()> {
    validate_loopback_endpoint(cdp_url)?;

    let deadline = Instant::now() + Duration::from_secs(15);
    let ws_url = loop {
        if let Ok(bytes) = http_get_loopback(cdp_url, "/json/list", Duration::from_secs(2)).await
            && let Ok(targets) = serde_json::from_slice::<Vec<Value>>(&bytes)
        {
            let matching: Vec<&Value> = targets
                .iter()
                .filter(|t| {
                    let is_page = t.get("type").and_then(Value::as_str) == Some("page");
                    let url = t.get("url").and_then(Value::as_str).unwrap_or("");
                    is_page
                        && url.starts_with("vscode-file://vscode-app/")
                        && url.contains("/workbench.html")
                })
                .collect();
            if matching.len() == 1 {
                if let Some(ws) = matching[0]
                    .get("webSocketDebuggerUrl")
                    .and_then(Value::as_str)
                {
                    break ws.to_string();
                }
            } else if matching.len() > 1 {
                return Err(CliError::Stage(
                    "Expected exactly one VS Code workbench".to_string(),
                ));
            }
        }

        if Instant::now() >= deadline {
            return Err(CliError::Stage(
                "Expected exactly one VS Code workbench".to_string(),
            ));
        }
        sleep(Duration::from_millis(100)).await;
    };

    if !ws_url.starts_with("ws://127.0.0.1:") {
        return Err(CliError::Stage(format!(
            "Refusing non-loopback CDP WebSocket target: {ws_url}"
        )));
    }

    let mut cdp = CdpClient::connect(&ws_url).await?;
    let outcome = warm_do_not_disturb_session(&mut cdp).await;
    let _ = cdp
        .send(
            "Emulation.setFocusEmulationEnabled",
            json!({ "enabled": false }),
        )
        .await;
    cdp.close().await;
    outcome
}

async fn warm_do_not_disturb_session(cdp: &mut CdpClient) -> Result<()> {
    cdp.send(
        "Emulation.setFocusEmulationEnabled",
        json!({ "enabled": true }),
    )
    .await?;

    let ready_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let ready = cdp
            .eval_value(
                r#"Boolean(document.querySelector('.monaco-workbench') && document.querySelector('[id="status.notifications"] .codicon'))"#,
            )
            .await?;
        if ready == Value::Bool(true) {
            break;
        }
        if Instant::now() >= ready_deadline {
            return Err(CliError::Stage(
                "Timed out waiting for VS Code workbench notification bell".into(),
            ));
        }
        sleep(Duration::from_millis(100)).await;
    }

    let has_dialog = cdp
        .eval_value(
            r#"Array.from(document.querySelectorAll('.monaco-dialog-box')).some(el => el.checkVisibility ? el.checkVisibility({ checkVisibilityCSS: true }) : el.getBoundingClientRect().width > 0)"#,
        )
        .await?;
    if has_dialog == Value::Bool(true) {
        eprintln!("Complete stage setup off camera, then close and reopen the stage.");
        return Ok(());
    }

    let already_dnd = cdp
        .eval_value(
            r#"Boolean(document.querySelector('[id="status.notifications"] .codicon')?.className?.includes('bell-slash'))"#,
        )
        .await?;
    if already_dnd == Value::Bool(true) {
        return Ok(());
    }

    cdp.send(
        "Input.dispatchKeyEvent",
        json!({
            "type": "rawKeyDown",
            "key": "F1",
            "code": "F1",
            "windowsVirtualKeyCode": 112,
            "nativeVirtualKeyCode": 112,
        }),
    )
    .await?;
    cdp.send(
        "Input.dispatchKeyEvent",
        json!({
            "type": "keyUp",
            "key": "F1",
            "code": "F1",
            "windowsVirtualKeyCode": 112,
            "nativeVirtualKeyCode": 112,
        }),
    )
    .await?;

    let input_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let focused = cdp
            .eval_value(
                r#"(() => {
                    const input = document.querySelector('.quick-input-widget input');
                    if (!input) return false;
                    const rect = input.getBoundingClientRect();
                    if (rect.width <= 0 || rect.height <= 0) return false;
                    input.focus();
                    input.select();
                    return true;
                })()"#,
            )
            .await?;
        if focused == Value::Bool(true) {
            break;
        }
        if Instant::now() >= input_deadline {
            return Err(CliError::Stage(
                "Timed out waiting for Command Palette input".into(),
            ));
        }
        sleep(Duration::from_millis(50)).await;
    }

    cdp.send(
        "Input.insertText",
        json!({ "text": ">Notifications: Toggle Do Not Disturb Mode" }),
    )
    .await?;

    let row_deadline = Instant::now() + Duration::from_secs(10);
    let (click_x, click_y) = loop {
        let coords = cdp
            .eval_value(
                r#"(() => {
                    const rows = Array.from(document.querySelectorAll('.quick-input-list .monaco-list-row'));
                    for (const row of rows) {
                        if ((row.textContent || '').trim() === 'Notifications: Toggle Do Not Disturb Mode') {
                            const rect = row.getBoundingClientRect();
                            if (rect.width > 0 && rect.height > 0) {
                                return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
                            }
                        }
                    }
                    return null;
                })()"#,
            )
            .await?;
        if let (Some(x), Some(y)) = (
            coords.get("x").and_then(Value::as_f64),
            coords.get("y").and_then(Value::as_f64),
        ) {
            break (x, y);
        }
        if Instant::now() >= row_deadline {
            return Err(CliError::Stage(
                "Timed out waiting for Do Not Disturb command row".into(),
            ));
        }
        sleep(Duration::from_millis(50)).await;
    };

    cdp.send(
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseMoved", "x": click_x, "y": click_y }),
    )
    .await?;
    cdp.send(
        "Input.dispatchMouseEvent",
        json!({
            "type": "mousePressed",
            "x": click_x,
            "y": click_y,
            "button": "left",
            "clickCount": 1,
        }),
    )
    .await?;
    cdp.send(
        "Input.dispatchMouseEvent",
        json!({
            "type": "mouseReleased",
            "x": click_x,
            "y": click_y,
            "button": "left",
            "clickCount": 1,
        }),
    )
    .await?;

    let confirm_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let enabled = cdp
            .eval_value(r#"Boolean(document.querySelector('[id="status.notifications"] .codicon-bell-slash'))"#)
            .await?;
        if enabled == Value::Bool(true) {
            return Ok(());
        }
        if Instant::now() >= confirm_deadline {
            return Err(CliError::Stage(
                "Timed out waiting for Do Not Disturb bell icon".into(),
            ));
        }
        sleep(Duration::from_millis(100)).await;
    }
}
