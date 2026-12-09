use std::fmt::{self, Write as _};
use std::io::{self, BufRead, Read};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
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
    let mut urandom =
        std::fs::File::open("/dev/urandom").context("open /dev/urandom for state nonce")?;
    urandom
        .read_exact(&mut bytes)
        .context("read random bytes for state nonce")?;
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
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
        loop {
            let (mut stream, _) = self
                .listener
                .accept()
                .await
                .context("accept local sign-in callback")?;
            let handled = tokio::time::timeout(
                CALLBACK_CONN_TIMEOUT,
                handle_callback_connection(&mut stream, &self.expected_state),
            )
            .await;

            if let Ok(Ok(Some(code))) = handled {
                return Ok(code);
            }
        }
    }
}

async fn handle_callback_connection(
    stream: &mut TcpStream,
    expected_state: &str,
) -> Result<Option<String>> {
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    let n = reader.read_line(&mut request_line).await?;
    if n == 0 || n > MAX_CALLBACK_REQUEST_BYTES {
        return Ok(None);
    }

    // Drain headers up to the blank line so browsers don't see a connection reset.
    let mut total = n;
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line).await?;
        total += read;
        if read == 0 || line == "\r\n" || line == "\n" || total > MAX_CALLBACK_REQUEST_BYTES {
            break;
        }
    }

    let stream = reader.into_inner();
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        write_http_html(stream, 400, "Bad Request", INVALID_HTML).await?;
        return Ok(None);
    }
    let method = parts[0];
    let target = parts[1];

    if method != "GET" {
        write_http_html(stream, 405, "Method Not Allowed", INVALID_HTML).await?;
        return Ok(None);
    }

    let Ok(parsed) = Url::parse(&format!("http://127.0.0.1{target}")) else {
        write_http_html(stream, 400, "Bad Request", INVALID_HTML).await?;
        return Ok(None);
    };

    if parsed.path() != "/callback" {
        write_http_html(stream, 404, "Not Found", "Not found").await?;
        return Ok(None);
    }

    let mut code = None;
    let mut state = None;
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "code" => code = Some(v.into_owned()),
            "state" => state = Some(v.into_owned()),
            _ => {}
        }
    }

    let Some(raw_state) = state else {
        write_http_html(stream, 400, "Bad Request", INVALID_HTML).await?;
        return Ok(None);
    };
    if !constant_time_eq(raw_state.as_bytes(), expected_state.as_bytes()) {
        write_http_html(stream, 400, "Bad Request", INVALID_HTML).await?;
        return Ok(None);
    }

    let cleaned = code.map(|c| normalize_pasted_code(&c)).unwrap_or_default();
    if cleaned.is_empty() {
        write_http_html(stream, 400, "Bad Request", INVALID_HTML).await?;
        return Ok(None);
    }

    write_http_html(stream, 200, "OK", SUCCESS_HTML).await?;
    Ok(Some(cleaned))
}

async fn write_http_html(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    body: &str,
) -> Result<()> {
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await?;
    stream.flush().await?;
    let _ = stream.shutdown().await;
    Ok(())
}

/// Persistent single-thread stdin line reader so racing a loopback callback
/// against manual code entry never drops or steals input for a follow-up prompt
/// (such as username selection) and never blocks Tokio runtime shutdown.
pub struct StdinLineReader {
    rx: mpsc::UnboundedReceiver<io::Result<Option<String>>>,
    eof: bool,
}

impl fmt::Debug for StdinLineReader {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StdinLineReader")
            .field("eof", &self.eof)
            .finish_non_exhaustive()
    }
}

impl StdinLineReader {
    pub fn spawn_stdin() -> Self {
        Self::from_reader(io::BufReader::new(io::stdin()))
    }

    pub fn from_reader<R: BufRead + Send + 'static>(mut reader: R) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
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
        Self { rx, eof: false }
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

    /// Waits for a non-empty verification code line. If stdin hits EOF (e.g.
    /// non-interactive stdin), stays pending so the loopback callback can win.
    pub async fn wait_non_empty_code(&mut self) -> Result<String> {
        loop {
            match self.next_line().await? {
                Some(line) => {
                    let cleaned = normalize_pasted_code(&line);
                    if !cleaned.is_empty() {
                        return Ok(cleaned);
                    }
                }
                None => return std::future::pending().await,
            }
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

/// Races receiving the verification code from either the 1-click loopback
/// callback or manual paste on stdin.
pub async fn wait_for_auth_code(
    listener: LoopbackAuthListener,
    stdin: &mut StdinLineReader,
    timeout: Duration,
) -> Result<CodeSource> {
    tokio::select! {
        res = listener.wait_for_code() => {
            res.map(CodeSource::Callback)
        }
        res = stdin.wait_non_empty_code() => {
            res.map(CodeSource::ManualInput)
        }
        _ = tokio::time::sleep(timeout) => {
            bail!("sign-in timed out — run `mcpfs setup` to try again")
        }
    }
}
