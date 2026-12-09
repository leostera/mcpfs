use std::convert::Infallible;
use std::fmt::{self, Write as _};
use std::future::Future;
use std::io::{self, BufRead};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use crate::client::{ApiHttpError, McpAuthFlowState, McpAuthStatusResponse};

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
use tokio::sync::{Notify, OwnedSemaphorePermit, Semaphore, mpsc, oneshot};
use url::Url;

const MAX_CALLBACK_REQUEST_BYTES: usize = 8 * 1024;
const MAX_CONCURRENT_CALLBACK_CONNS: usize = 32;
const CALLBACK_HEADER_TIMEOUT: Duration = Duration::from_secs(15);
const HANDOFF_WAIT_TIMEOUT: Duration = Duration::from_secs(180);
const HANDOFF_FLUSH_TIMEOUT: Duration = Duration::from_secs(5);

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

enum CallbackReply {
    Redirect(String),
    SuccessHtml,
}

/// Keeps the browser's loopback `/callback` HTTP response open until `mcpfs setup`
/// finishes completing sign-in and obtains a one-time `/api/auth/web-handoff` URL
/// to redirect the waiting tab directly into `/mcp_servers`.
pub struct CallbackHandoff {
    reply_tx: Option<oneshot::Sender<CallbackReply>>,
    conn_done: Option<oneshot::Receiver<()>>,
}

impl fmt::Debug for CallbackHandoff {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CallbackHandoff")
            .field("pending", &self.reply_tx.is_some())
            .finish()
    }
}

impl CallbackHandoff {
    /// Redirects the waiting browser tab via `302 Found` to `target_url` and
    /// waits until the HTTP response is flushed. Falls back to the static
    /// success page if `target_url` is not a valid `http://` or `https://` URL.
    pub async fn redirect(mut self, target_url: &str) {
        let valid_http = Url::parse(target_url)
            .map(|u| matches!(u.scheme(), "http" | "https"))
            .unwrap_or(false);
        let reply = if valid_http {
            CallbackReply::Redirect(target_url.to_string())
        } else {
            CallbackReply::SuccessHtml
        };
        if let Some(tx) = self.reply_tx.take() {
            let _ = tx.send(reply);
        }
        if let Some(done) = self.conn_done.take() {
            let _ = tokio::time::timeout(HANDOFF_FLUSH_TIMEOUT, done).await;
        }
    }

    /// Completes the waiting browser tab with the static `200 OK` success page
    /// and waits until the HTTP response is flushed.
    pub async fn finish_success_page(mut self) {
        if let Some(tx) = self.reply_tx.take() {
            let _ = tx.send(CallbackReply::SuccessHtml);
        }
        if let Some(done) = self.conn_done.take() {
            let _ = tokio::time::timeout(HANDOFF_FLUSH_TIMEOUT, done).await;
        }
    }
}

impl Drop for CallbackHandoff {
    fn drop(&mut self) {
        if let Some(tx) = self.reply_tx.take() {
            let _ = tx.send(CallbackReply::SuccessHtml);
        }
    }
}

/// Verified magic-link callback carrying the code and a handle to complete
/// (redirect or render success) the waiting browser tab.
#[derive(Debug)]
pub struct CapturedCallback {
    pub code: String,
    pub handoff: CallbackHandoff,
}

/// Ephemeral loopback HTTP listener (`http://127.0.0.1:<port>/callback`) for
/// 1-click email magic-link sign-in with post-login browser redirect handoff.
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
    /// Each accepted connection is handled concurrently so speculative idle
    /// browser sockets, `/favicon.ico`, and mismatched states never block the
    /// valid callback connection. Non-winning connections are cancelled on exit
    /// or timeout so no idle tasks leak on Ctrl+C or manual code entry.
    pub async fn wait_for_callback(self) -> Result<CapturedCallback> {
        let expected_state = Arc::new(self.expected_state);
        let (capture_tx, mut capture_rx) = oneshot::channel::<CapturedCallback>();
        let shared_tx = Arc::new(Mutex::new(Some(capture_tx)));
        let permits = Arc::new(Semaphore::new(MAX_CONCURRENT_CALLBACK_CONNS));
        let cancel_idle = Arc::new(Notify::new());
        let _cancel_guard = CancelIdleOnDrop {
            cancel: Arc::clone(&cancel_idle),
        };

        loop {
            tokio::select! {
                res = &mut capture_rx => {
                    return res.context("local sign-in callback listener closed");
                }
                accepted = self.listener.accept() => {
                    let stream = match accepted {
                        Ok((stream, _)) => stream,
                        Err(err) if is_transient_accept_error(&err) => continue,
                        Err(err) => return Err(err).context("accept local sign-in callback"),
                    };
                    let Ok(permit) = Arc::clone(&permits).try_acquire_owned() else {
                        drop(stream);
                        continue;
                    };
                    spawn_callback_connection(CallbackConnArgs {
                        stream,
                        expected_state: Arc::clone(&expected_state),
                        shared_tx: Arc::clone(&shared_tx),
                        cancel_idle: Arc::clone(&cancel_idle),
                        permit,
                    });
                }
            }
        }
    }
}

struct CancelIdleOnDrop {
    cancel: Arc<Notify>,
}

impl Drop for CancelIdleOnDrop {
    fn drop(&mut self) {
        self.cancel.notify_waiters();
    }
}

fn is_transient_accept_error(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionAborted
            | io::ErrorKind::Interrupted
            | io::ErrorKind::WouldBlock
    )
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

fn escape_html_attr(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn redirect_response(target_url: &str) -> Response<Full<Bytes>> {
    let safe_href = escape_html_attr(target_url);
    let fallback_body = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>Redirecting — mcpfs</title>\
         <p>Signed in! Redirecting to <a href=\"{safe_href}\">mcpfs</a>…</p>"
    );
    Response::builder()
        .status(StatusCode::FOUND)
        .header(header::LOCATION, target_url)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONNECTION, "close")
        .body(Full::new(Bytes::from(fallback_body)))
        .unwrap_or_else(|_| html_response(StatusCode::OK, SUCCESS_HTML))
}

fn validate_callback_request(
    req: &Request<Incoming>,
    expected_state: &str,
) -> std::result::Result<String, Response<Full<Bytes>>> {
    if *req.method() != Method::GET {
        return Err(html_response(StatusCode::METHOD_NOT_ALLOWED, INVALID_HTML));
    }
    let target = req.uri().to_string();
    let Ok(parsed) = Url::parse(&format!("http://127.0.0.1{target}")) else {
        return Err(html_response(StatusCode::BAD_REQUEST, INVALID_HTML));
    };
    if parsed.path() != "/callback" {
        return Err(html_response(StatusCode::NOT_FOUND, "Not found"));
    }
    let Some(params) = extract_callback_params(&parsed) else {
        return Err(html_response(StatusCode::BAD_REQUEST, INVALID_HTML));
    };
    if !bool::from(params.nonce.as_bytes().ct_eq(expected_state.as_bytes())) {
        return Err(html_response(StatusCode::BAD_REQUEST, INVALID_HTML));
    }
    Ok(params.code)
}

struct CallbackConnArgs {
    stream: TcpStream,
    expected_state: Arc<String>,
    shared_tx: Arc<Mutex<Option<oneshot::Sender<CapturedCallback>>>>,
    cancel_idle: Arc<Notify>,
    permit: OwnedSemaphorePermit,
}

fn spawn_callback_connection(args: CallbackConnArgs) {
    let CallbackConnArgs {
        stream,
        expected_state,
        shared_tx,
        cancel_idle,
        permit,
    } = args;
    let (done_tx, done_rx) = oneshot::channel::<()>();
    let conn_done_slot = Arc::new(Mutex::new(Some(done_rx)));
    let captured_won = Arc::new(AtomicBool::new(false));
    let won_for_service = Arc::clone(&captured_won);
    let won_notify = Arc::new(Notify::new());
    let won_notify_service = Arc::clone(&won_notify);

    tokio::spawn(async move {
        let _permit = permit;
        let service = service_fn(move |req: Request<Incoming>| {
            let expected = Arc::clone(&expected_state);
            let tx_slot = Arc::clone(&shared_tx);
            let done_slot = Arc::clone(&conn_done_slot);
            let won_flag = Arc::clone(&won_for_service);
            let won_sig = Arc::clone(&won_notify_service);
            async move {
                let code = match validate_callback_request(&req, &expected) {
                    Ok(c) => c,
                    Err(resp) => return Ok::<_, Infallible>(resp),
                };
                let Some(tx) = tx_slot.lock().expect("callback slot lock").take() else {
                    return Ok(html_response(StatusCode::GONE, INVALID_HTML));
                };
                let conn_done = done_slot.lock().expect("conn done lock").take();
                let (reply_tx, reply_rx) = oneshot::channel::<CallbackReply>();
                let captured = CapturedCallback {
                    code,
                    handoff: CallbackHandoff {
                        reply_tx: Some(reply_tx),
                        conn_done,
                    },
                };
                // Mark as winner BEFORE sending on `tx` so `_cancel_guard` dropping
                // in `wait_for_callback` after receiving from `tx` can never race and
                // cancel the winning connection before its handoff response flushes.
                won_flag.store(true, Ordering::Release);
                if tx.send(captured).is_err() {
                    won_flag.store(false, Ordering::Release);
                    return Ok(html_response(StatusCode::GONE, INVALID_HTML));
                }
                won_sig.notify_one();
                let resp = match tokio::time::timeout(HANDOFF_WAIT_TIMEOUT, reply_rx).await {
                    Ok(Ok(CallbackReply::Redirect(url))) => redirect_response(&url),
                    Ok(Ok(CallbackReply::SuccessHtml)) | Ok(Err(_)) | Err(_) => {
                        html_response(StatusCode::OK, SUCCESS_HTML)
                    }
                };
                Ok(resp)
            }
        });

        let conn = server_http1::Builder::new()
            .keep_alive(false)
            .max_buf_size(MAX_CALLBACK_REQUEST_BYTES)
            .serve_connection(TokioIo::new(stream), service);
        tokio::pin!(conn);

        let header_deadline = tokio::time::sleep(CALLBACK_HEADER_TIMEOUT);
        tokio::pin!(header_deadline);

        let continue_for_handoff = tokio::select! {
            biased;
            _ = &mut conn => false,
            () = won_notify.notified() => true,
            () = cancel_idle.notified(), if !captured_won.load(Ordering::Acquire) => false,
            () = &mut header_deadline, if !captured_won.load(Ordering::Acquire) => false,
        };
        if continue_for_handoff {
            let _ = tokio::time::timeout(HANDOFF_WAIT_TIMEOUT + HANDOFF_FLUSH_TIMEOUT, &mut conn)
                .await;
        }
        let _ = done_tx.send(());
    });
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
                if reader.buffer().is_empty() {
                    match poll_stdin_ready(50) {
                        Ok(false) => continue,
                        Ok(true) => {}
                        Err(e) => {
                            let _ = tx.send(Err(e));
                            break;
                        }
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

#[derive(Debug)]
pub enum CodeSource {
    Callback(CapturedCallback),
    ManualInput(String),
}

impl CodeSource {
    pub fn code(&self) -> &str {
        match self {
            Self::Callback(cb) => &cb.code,
            Self::ManualInput(c) => c,
        }
    }

    pub fn is_callback(&self) -> bool {
        matches!(self, Self::Callback(_))
    }

    pub fn take_handoff(self) -> Option<CallbackHandoff> {
        match self {
            Self::Callback(cb) => Some(cb.handoff),
            Self::ManualInput(_) => None,
        }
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

    let callback_fut = listener.wait_for_callback();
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
    Ok(
        rc > 0
            && (pfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR | libc::POLLNVAL))
                != 0,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpAuthPollOutcome {
    Ready,
    Expired,
    Failed(String),
    TerminalHttp(String),
    TimedOut,
    Cancelled,
}

#[derive(Debug, Clone, Copy)]
pub struct McpAuthPollConfig {
    pub poll_interval: Duration,
    pub timeout: Duration,
}

/// Polls `/api/auth/mcp/status` until terminal state, timeout, or cancellation.
/// Races BOTH the HTTP poll call AND the inter-poll sleep against `deadline` and
/// `cancel` so a stalled upstream never delays Ctrl+C or deadline expiration.
pub async fn poll_mcp_auth_status<PollFn, PollFut, CancelFut>(
    config: McpAuthPollConfig,
    mut poll_fn: PollFn,
    cancel: CancelFut,
) -> McpAuthPollOutcome
where
    PollFn: FnMut() -> PollFut,
    PollFut: Future<Output = Result<McpAuthStatusResponse>>,
    CancelFut: Future<Output = ()>,
{
    let deadline = tokio::time::sleep(config.timeout);
    tokio::pin!(deadline);
    tokio::pin!(cancel);

    loop {
        let poll_res = tokio::select! {
            biased;
            () = &mut cancel => return McpAuthPollOutcome::Cancelled,
            () = &mut deadline => return McpAuthPollOutcome::TimedOut,
            res = poll_fn() => res,
        };

        match poll_res {
            Ok(status) => match status.flow_state {
                McpAuthFlowState::Ready => return McpAuthPollOutcome::Ready,
                McpAuthFlowState::Pending => {}
                McpAuthFlowState::Expired => return McpAuthPollOutcome::Expired,
                McpAuthFlowState::Failed => {
                    let detail = status
                        .error_detail()
                        .unwrap_or("authorization failed")
                        .to_string();
                    return McpAuthPollOutcome::Failed(detail);
                }
            },
            Err(err) => {
                if let Some(http_err) = err.downcast_ref::<ApiHttpError>()
                    && matches!(http_err.status, 400 | 401 | 403 | 404 | 410)
                {
                    return McpAuthPollOutcome::TerminalHttp(http_err.message.clone());
                }
                tracing::debug!("transient error polling auth status: {err:#}");
            }
        }

        tokio::select! {
            biased;
            () = &mut cancel => return McpAuthPollOutcome::Cancelled,
            () = &mut deadline => return McpAuthPollOutcome::TimedOut,
            () = tokio::time::sleep(config.poll_interval) => {}
        }
    }
}
