use std::convert::Infallible;
use std::fmt::{self, Write as _};
use std::io::{self, BufRead};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use bytes::Bytes;
use http::{Method, Request, Response, StatusCode, header};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use subtle::ConstantTimeEq;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use url::Url;

const MAX_CALLBACK_REQUEST_BYTES: usize = 8 * 1024;
const CALLBACK_CONN_TIMEOUT: Duration = Duration::from_secs(5);

const SUCCESS_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Signed in — mcpfs</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0; background: #fafafa; color: #111; }
  main { text-align: center; padding: 2rem; max-width: 26rem; }
  h1 { font-size: 1.25rem; font-weight: 600; margin: 0 0 0.5rem; }
  p { color: #555; margin: 0; line-height: 1.5; }
</style>
</head>
<body>
<main>
  <h1>Signed in!</h1>
  <p>Signed in! You can close this tab and return to your terminal.</p>
</main>
</body>
</html>
"#;

const INVALID_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Invalid sign-in link — mcpfs</title>
</head>
<body>
<p>Invalid or expired sign-in link. Please return to your terminal and try again or paste the 6-digit code.</p>
</body>
</html>
"#;

/// Generates a 192-bit CSPRNG state nonce (48 lowercase hex characters).
pub fn generate_state_nonce() -> Result<String> {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("generate random state nonce: {e}"))?;
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

/// Normalizes a manually pasted verification code (trims whitespace; strips
/// spaces/hyphens when the code is purely numeric, e.g. `123 456` -> `123456`).
pub fn normalize_pasted_code(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let compact: String = trimmed
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect();
    if !compact.is_empty() && compact.chars().all(|c| c.is_ascii_digit()) {
        compact
    } else {
        trimmed.to_string()
    }
}

/// Ephemeral loopback HTTP listener (`http://127.0.0.1:<port>/callback`) for
/// 1-click email magic-link sign-in.
pub struct LoopbackAuthListener {
    listener: TcpListener,
    callback_url: String,
    expected_state: String,
}

impl fmt::Debug for LoopbackAuthListener {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoopbackAuthListener")
            .field("callback_url", &self.callback_url)
            .finish_non_exhaustive()
    }
}

impl LoopbackAuthListener {
    pub async fn bind() -> Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .context("start local sign-in listener")?;
        let port = listener.local_addr()?.port();
        let expected_state = generate_state_nonce()?;
        let callback_url = format!("http://127.0.0.1:{port}/callback");
        Ok(Self {
            listener,
            callback_url,
            expected_state,
        })
    }

    pub fn callback_url(&self) -> &str {
        &self.callback_url
    }

    pub fn state(&self) -> &str {
        &self.expected_state
    }

    /// Waits for `GET /callback?code=...&state=...` with a matching state nonce.
    /// Non-callback paths (like `/favicon.ico`) and mismatched states receive an
    /// HTTP response and the listener continues waiting.
    pub async fn wait_for_code(self) -> Result<String> {
        let expected_state = Arc::new(self.expected_state);
        loop {
            let (stream, _) = self
                .listener
                .accept()
                .await
                .context("accept local sign-in callback")?;
            let handled = tokio::time::timeout(
                CALLBACK_CONN_TIMEOUT,
                handle_callback_connection(stream, Arc::clone(&expected_state)),
            )
            .await;

            if let Ok(Ok(Some(code))) = handled {
                return Ok(code);
            }
        }
    }
}

struct CallbackParams {
    code: String,
    nonce: String,
}

fn extract_callback_params(parsed: &Url) -> Option<CallbackParams> {
    let mut code: Option<String> = None;
    let mut nonce: Option<String> = None;
    for (k, v) in parsed.query_pairs() {
        if k == "code" {
            if code.is_some() {
                return None;
            }
            code = Some(v.into_owned());
        } else if k == "state" {
            if nonce.is_some() {
                return None;
            }
            nonce = Some(v.into_owned());
        }
    }
    let nonce = nonce?;
    let cleaned = normalize_pasted_code(&code?);
    if cleaned.is_empty() {
        return None;
    }
    Some(CallbackParams {
        code: cleaned,
        nonce,
    })
}

fn html_response(status: StatusCode, body: &'static str) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONNECTION, "close")
        .body(Full::new(Bytes::from_static(body.as_bytes())))
        .expect("valid HTML response")
}

async fn handle_callback_connection(
    stream: TcpStream,
    expected_state: Arc<String>,
) -> Result<Option<String>> {
    let captured: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let captured_svc = Arc::clone(&captured);

    let service = service_fn(move |req: Request<Incoming>| {
        let expected = Arc::clone(&expected_state);
        let slot = Arc::clone(&captured_svc);
        async move {
            let resp = evaluate_callback_request(&req, &expected, &slot);
            Ok::<_, Infallible>(resp)
        }
    });

    let _ = server_http1::Builder::new()
        .keep_alive(false)
        .max_buf_size(MAX_CALLBACK_REQUEST_BYTES)
        .serve_connection(TokioIo::new(stream), service)
        .await;

    Ok(captured.lock().expect("callback slot lock").take())
}

fn evaluate_callback_request(
    req: &Request<Incoming>,
    expected_state: &str,
    captured: &Mutex<Option<String>>,
) -> Response<Full<Bytes>> {
    if *req.method() != Method::GET {
        return html_response(StatusCode::METHOD_NOT_ALLOWED, INVALID_HTML);
    }
    let target = req.uri().to_string();
    let Ok(parsed) = Url::parse(&format!("http://127.0.0.1{target}")) else {
        return html_response(StatusCode::BAD_REQUEST, INVALID_HTML);
    };
    if parsed.path() != "/callback" {
        return html_response(StatusCode::NOT_FOUND, "Not found");
    }
    let Some(params) = extract_callback_params(&parsed) else {
        return html_response(StatusCode::BAD_REQUEST, INVALID_HTML);
    };
    if !bool::from(params.nonce.as_bytes().ct_eq(expected_state.as_bytes())) {
        return html_response(StatusCode::BAD_REQUEST, INVALID_HTML);
    }
    *captured.lock().expect("callback slot lock") = Some(params.code);
    html_response(StatusCode::OK, SUCCESS_HTML)
}

/// Persistent single-thread stdin line reader so racing a loopback callback
/// against manual code entry never drops or steals input for a follow-up prompt
/// (such as username selection) and never blocks Tokio runtime shutdown.
pub struct StdinLineReader {
    rx: mpsc::UnboundedReceiver<io::Result<Option<String>>>,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
    eof: bool,
}

impl fmt::Debug for StdinLineReader {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StdinLineReader")
            .field("eof", &self.eof)
            .finish_non_exhaustive()
    }
}

impl Drop for StdinLineReader {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl StdinLineReader {
    /// Spawns a cancellable stdin reader that polls fd 0 before reading so
    /// stopping it releases the TTY cleanly before spawning child commands like sudo.
    pub fn spawn_stdin() -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            let mut reader = io::BufReader::new(io::stdin());
            while !stop_thread.load(Ordering::Acquire) {
                match poll_stdin_ready(50) {
                    Ok(false) => continue,
                    Ok(true) => {}
                    Err(e) => {
                        let _ = tx.send(Err(e));
                        break;
                    }
                }
                if stop_thread.load(Ordering::Acquire) {
                    break;
                }
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) => {
                        let _ = tx.send(Ok(None));
                        break;
                    }
                    Ok(_) => {
                        if tx.send(Ok(Some(line))).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = tx.send(Err(e));
                        break;
                    }
                }
            }
        });
        Self {
            rx,
            stop,
            handle: Some(handle),
            eof: false,
        }
    }

    pub fn from_reader<R: BufRead + Send + 'static>(mut reader: R) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let stop = Arc::new(AtomicBool::new(false));
        std::thread::spawn(move || {
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) => {
                        let _ = tx.send(Ok(None));
                        break;
                    }
                    Ok(_) => {
                        if tx.send(Ok(Some(line))).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = tx.send(Err(e));
                        break;
                    }
                }
            }
        });
        Self {
            rx,
            stop,
            handle: None,
            eof: false,
        }
    }

    /// Stops polling stdin and waits for the reader thread to release fd 0.
    pub fn stop(mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }

    /// Reads the next line, returning `Ok(None)` at EOF.
    pub async fn next_line(&mut self) -> Result<Option<String>> {
        if self.eof {
            return Ok(None);
        }
        match self.rx.recv().await {
            Some(Ok(Some(line))) => Ok(Some(line)),
            Some(Ok(None)) | None => {
                self.eof = true;
                Ok(None)
            }
            Some(Err(e)) => Err(e).context("read input"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeSource {
    Callback(String),
    ManualInput(String),
}

impl CodeSource {
    pub fn code(&self) -> &str {
        match self {
            Self::Callback(c) | Self::ManualInput(c) => c,
        }
    }

    pub fn is_callback(&self) -> bool {
        matches!(self, Self::Callback(_))
    }
}

/// Races the local loopback magic-link callback against manual code entry on
/// stdin, returning whichever produces a valid non-empty code first.
pub async fn wait_for_auth_code(
    listener: LoopbackAuthListener,
    stdin: &mut StdinLineReader,
    timeout: Duration,
) -> Result<CodeSource> {
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);

    let callback_fut = listener.wait_for_code();
    tokio::pin!(callback_fut);

    let mut stdin_closed = false;

    loop {
        if stdin_closed {
            tokio::select! {
                res = &mut callback_fut => return Ok(CodeSource::Callback(res?)),
                () = &mut deadline => bail!("sign-in timed out — please run `mcpfs setup` again"),
            }
        }

        tokio::select! {
            res = &mut callback_fut => {
                return Ok(CodeSource::Callback(res?));
            }
            line = stdin.next_line() => {
                match line? {
                    Some(raw) => {
                        let cleaned = normalize_pasted_code(&raw);
                        if !cleaned.is_empty() {
                            return Ok(CodeSource::ManualInput(cleaned));
                        }
                    }
                    None => {
                        stdin_closed = true;
                    }
                }
            }
            () = &mut deadline => {
                bail!("sign-in timed out — please run `mcpfs setup` again");
            }
        }
    }
}

fn poll_stdin_ready(timeout_ms: i32) -> io::Result<bool> {
    let mut pfd = libc::pollfd {
        fd: libc::STDIN_FILENO,
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: pfd points to a single valid pollfd struct for STDIN_FILENO.
    let rc = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
    if rc < 0 {
        let err = io::Error::last_os_error();
        if err.kind() == io::ErrorKind::Interrupted {
            return Ok(false);
        }
        return Err(err);
    }
    Ok(rc > 0 && (pfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0)
}
