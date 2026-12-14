use std::fmt;
use std::fs;
use std::io::{self, IsTerminal};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde_json::json;

use crate::ui::CliUi;

pub const DEFAULT_WORKER_DIR: &str = "mcpfs-worker";
pub const DEFAULT_WORKER_NAME: &str = "mcpfs";
pub const WORKER_COMPATIBILITY_DATE: &str = "2026-12-08";
pub const WORKER_PACKAGE_NAME: &str = "@mcpfs/worker";
pub const CF_PACKAGE_VERSION: &str = "^1.0.0";
pub const CF_VITE_PLUGIN_VERSION: &str = "^2.0.0";
pub const VITE_PACKAGE_VERSION: &str = "^7.3.8";
pub const TYPESCRIPT_PACKAGE_VERSION: &str = "^5.8.2";

const WORKER_NAME_MAX_LEN: usize = 63;
const DOMAIN_MAX_LEN: usize = 253;
const EMAIL_MAX_LEN: usize = 254;
const EMAIL_LOCAL_MAX_LEN: usize = 64;

/// Validated Cloudflare Worker script name (`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerName(String);

impl WorkerName {
    pub fn parse(raw: &str) -> Result<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > WORKER_NAME_MAX_LEN {
            bail!(
                "invalid worker name {raw:?}: must be 1-{WORKER_NAME_MAX_LEN} lowercase letters, digits, or hyphens"
            );
        }
        let bytes = trimmed.as_bytes();
        let valid_edges = bytes.first().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && bytes.last().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
        let valid_chars = bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-');
        if !valid_edges || !valid_chars {
            bail!(
                "invalid worker name {raw:?}: must use lowercase letters, digits, or hyphens and start/end with a letter or digit"
            );
        }
        Ok(Self(trimmed.to_string()))
    }

    /// Derives a valid Worker name from a directory path's final component,
    /// falling back to `"mcpfs"` when the path has no usable ASCII slug.
    pub fn from_dir_path(dir: &Path) -> Self {
        let Some(raw) = dir.file_name().and_then(|s| s.to_str()) else {
            return Self(DEFAULT_WORKER_NAME.to_string());
        };
        let mut slug = String::with_capacity(raw.len().min(WORKER_NAME_MAX_LEN));
        let mut last_was_hyphen = true;
        for ch in raw.chars() {
            let lower = ch.to_ascii_lowercase();
            if lower.is_ascii_lowercase() || lower.is_ascii_digit() {
                slug.push(lower);
                last_was_hyphen = false;
            } else if !last_was_hyphen {
                slug.push('-');
                last_was_hyphen = true;
            }
            if slug.len() >= WORKER_NAME_MAX_LEN {
                break;
            }
        }
        while slug.ends_with('-') {
            slug.pop();
        }
        if slug.is_empty() {
            Self(DEFAULT_WORKER_NAME.to_string())
        } else {
            Self(slug)
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for WorkerName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Validated custom hostname (e.g. `mcpfs.example.com` or `mcpfs.lostera.me.cloudflare.dev`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustomDomain(String);

impl CustomDomain {
    pub fn parse(raw: &str) -> Result<Self> {
        let normalized = raw.trim().trim_end_matches('.').to_ascii_lowercase();
        if normalized.is_empty() || normalized.len() > DOMAIN_MAX_LEN {
            bail!("invalid domain {raw:?}: expected a hostname like mcpfs.example.com");
        }
        if normalized.contains("://")
            || normalized.contains('/')
            || normalized.contains('*')
            || normalized.contains(':')
            || normalized.bytes().any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
        {
            bail!(
                "invalid domain {raw:?}: pass a bare hostname without scheme, wildcard, port, or path (e.g. mcpfs.example.com)"
            );
        }
        let labels: Vec<&str> = normalized.split('.').collect();
        if labels.len() < 2 {
            bail!("invalid domain {raw:?}: must include a top-level domain (e.g. mcpfs.example.com)");
        }
        if !labels.iter().all(|label| is_valid_dns_label(label)) {
            bail!("invalid domain {raw:?}: contains an invalid DNS label");
        }
        let tld = labels.last().copied().unwrap_or_default();
        if tld.len() < 2 || !tld.bytes().all(|b| b.is_ascii_lowercase()) {
            bail!("invalid domain {raw:?}: top-level domain must be at least 2 letters");
        }
        Ok(Self(normalized))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for CustomDomain {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Validated sender email address for passwordless sign-in emails.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmailAddress(String);

impl EmailAddress {
    pub fn parse(raw: &str) -> Result<Self> {
        let normalized = raw.trim().to_ascii_lowercase();
        if normalized.len() < 3
            || normalized.len() > EMAIL_MAX_LEN
            || normalized
                .bytes()
                .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
        {
            bail!("invalid email address {raw:?}");
        }
        let Some((local, domain)) = normalized.split_once('@') else {
            bail!("invalid email address {raw:?}: missing '@'");
        };
        if domain.contains('@')
            || local.is_empty()
            || local.len() > EMAIL_LOCAL_MAX_LEN
            || local.starts_with('.')
            || local.ends_with('.')
            || local.contains("..")
            || !local.bytes().all(is_valid_email_local_byte)
        {
            bail!("invalid email address {raw:?}");
        }
        CustomDomain::parse(domain).with_context(|| format!("invalid email address {raw:?}"))?;
        Ok(Self(normalized))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for EmailAddress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

fn is_valid_dns_label(label: &str) -> bool {
    if label.is_empty() || label.len() > 63 {
        return false;
    }
    let bytes = label.as_bytes();
    let valid_edges = bytes
        .first()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes
            .last()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    valid_edges
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn is_valid_email_local_byte(b: u8) -> bool {
    b.is_ascii_lowercase()
        || b.is_ascii_digit()
        || matches!(
            b,
            b'.' | b'!'
                | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'/'
                | b'='
                | b'?'
                | b'^'
                | b'_'
                | b'`'
                | b'{'
                | b'|'
                | b'}'
                | b'~'
                | b'-'
        )
}

/// Authentication mode for a self-hosted mcpfs Cloudflare Worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMode {
    /// Zero Trust SSO via Cloudflare Access (`Cf-Access-Jwt-Assertion`). No Email Sending required.
    Access,
    /// Public multi-user signups via passwordless Email OTP (requires custom domain + Email Sending).
    Public,
}

impl AuthMode {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "access" | "cloudflare-access" | "cf-access" => Ok(Self::Access),
            "public" | "email" => Ok(Self::Public),
            other => bail!("invalid auth mode {other:?}: expected \"access\" or \"public\""),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Access => "access",
            Self::Public => "public",
        }
    }
}

impl fmt::Display for AuthMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Validated Cloudflare Access team hostname (e.g. `myteam.cloudflareaccess.com`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessTeamDomain(String);

impl AccessTeamDomain {
    pub fn parse(raw: &str) -> Result<Self> {
        let stripped = raw
            .trim()
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .trim_end_matches('/');
        let domain = CustomDomain::parse(stripped)
            .with_context(|| format!("invalid Cloudflare Access team domain {raw:?}"))?;
        Ok(Self(domain.as_str().to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Validated Cloudflare Access application AUD tag.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessAud(String);

impl AccessAud {
    pub fn parse(raw: &str) -> Result<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.len() > 256
            || trimmed
                .bytes()
                .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
        {
            bail!("invalid Cloudflare Access AUD {raw:?}: expected a non-empty token with no whitespace");
        }
        Ok(Self(trimmed.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Raw CLI input before interactive prompting or domain parsing.
#[derive(Debug, Clone, Default)]
pub struct CreateWorkerInput {
    pub dir: Option<PathBuf>,
    pub name: Option<String>,
    pub auth_mode: Option<AuthMode>,
    pub domain: Option<String>,
    pub from_email: Option<String>,
    pub access_team: Option<String>,
    pub access_aud: Option<String>,
    pub non_interactive: bool,
    pub force: bool,
}

/// Fully parsed specification for scaffolding a self-hosted mcpfs Cloudflare Worker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateWorkerSpec {
    pub target_dir: PathBuf,
    pub worker_name: WorkerName,
    pub auth_mode: AuthMode,
    pub domain: Option<CustomDomain>,
    pub from_email: Option<EmailAddress>,
    pub access_team: Option<AccessTeamDomain>,
    pub access_aud: Option<AccessAud>,
    pub force: bool,
}

impl CreateWorkerSpec {
    pub fn from_raw(input: CreateWorkerInput) -> Result<Self> {
        let target_dir = resolve_target_dir(input.dir)?;
        let worker_name = match input.name {
            Some(raw) => WorkerName::parse(&raw)?,
            None => WorkerName::from_dir_path(&target_dir),
        };
        let has_access_flags = input.access_team.is_some() || input.access_aud.is_some();
        let has_public_flags = input.from_email.is_some();
        let auth_mode = match input.auth_mode {
            Some(mode) => mode,
            None if has_access_flags => AuthMode::Access,
            None if has_public_flags => AuthMode::Public,
            None => AuthMode::Access,
        };
        if auth_mode == AuthMode::Access && has_public_flags {
            bail!("--from-email is only used with --auth public (Cloudflare Access mode does not send sign-in emails)");
        }
        if auth_mode == AuthMode::Public && has_access_flags {
            bail!("--access-team / --access-aud are only used with --auth access");
        }
        let domain = match input.domain {
            Some(raw) => Some(CustomDomain::parse(&raw)?),
            None => None,
        };
        let from_email = match input.from_email {
            Some(raw) => Some(EmailAddress::parse(&raw)?),
            None => None,
        };
        let access_team = match input.access_team {
            Some(raw) => Some(AccessTeamDomain::parse(&raw)?),
            None => None,
        };
        let access_aud = match input.access_aud {
            Some(raw) => Some(AccessAud::parse(&raw)?),
            None => None,
        };
        Ok(Self {
            target_dir,
            worker_name,
            auth_mode,
            domain,
            from_email,
            access_team,
            access_aud,
            force: input.force,
        })
    }
}

fn resolve_target_dir(dir: Option<PathBuf>) -> Result<PathBuf> {
    let path = dir.unwrap_or_else(|| PathBuf::from(DEFAULT_WORKER_DIR));
    if path.as_os_str().is_empty() {
        bail!("target directory cannot be empty");
    }
    Ok(path)
}

/// A rendered file to be written into the scaffolded project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScaffoldedFile {
    pub relative_path: &'static str,
    pub contents: String,
}

/// Outcome returned after writing a Worker scaffold to disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScaffoldResult {
    pub target_dir: PathBuf,
    pub worker_name: WorkerName,
    pub auth_mode: AuthMode,
    pub domain: Option<CustomDomain>,
    pub from_email: Option<EmailAddress>,
    pub files: Vec<&'static str>,
}

pub fn render_package_json(spec: &CreateWorkerSpec) -> Result<String> {
    let worker_pkg_version = format!("^{}", env!("CARGO_PKG_VERSION"));
    let doc = json!({
        "name": spec.worker_name.as_str(),
        "version": "0.1.0",
        "private": true,
        "type": "module",
        "scripts": {
            "dev": "cf dev",
            "build": "cf build",
            "deploy": "cf deploy",
            "types": "cf workers types",
            "typecheck": "tsc --noEmit"
        },
        "dependencies": {
            WORKER_PACKAGE_NAME: worker_pkg_version
        },
        "devDependencies": {
            "@cloudflare/vite-plugin": CF_VITE_PLUGIN_VERSION,
            "cf": CF_PACKAGE_VERSION,
            "typescript": TYPESCRIPT_PACKAGE_VERSION,
            "vite": VITE_PACKAGE_VERSION
        }
    });
    let mut rendered = serde_json::to_string_pretty(&doc).context("serialize package.json")?;
    rendered.push('\n');
    Ok(rendered)
}

pub fn render_cloudflare_config(spec: &CreateWorkerSpec) -> Result<String> {
    let name_lit =
        serde_json::to_string(spec.worker_name.as_str()).context("encode worker name literal")?;
    let auth_env_lines = render_auth_env_lines(spec)?;

    match &spec.domain {
        Some(domain) => render_cloudflare_config_with_domain(&name_lit, domain, spec.auth_mode, &auth_env_lines),
        None => Ok(render_cloudflare_config_without_domain(
            &name_lit,
            spec.auth_mode,
            &auth_env_lines,
        )),
    }
}

fn render_auth_env_lines(spec: &CreateWorkerSpec) -> Result<Vec<String>> {
    match spec.auth_mode {
        AuthMode::Access => {
            let team_line = match &spec.access_team {
                Some(team) => {
                    let lit = serde_json::to_string(team.as_str())
                        .context("encode access_team literal")?;
                    format!("CF_ACCESS_TEAM_DOMAIN: bindings.text({lit}),")
                }
                None => "// CF_ACCESS_TEAM_DOMAIN: bindings.text(\"your-team.cloudflareaccess.com\"),".to_string(),
            };
            let aud_line = match &spec.access_aud {
                Some(aud) => {
                    let lit = serde_json::to_string(aud.as_str())
                        .context("encode access_aud literal")?;
                    format!("CF_ACCESS_AUD: bindings.text({lit}),")
                }
                None => "// CF_ACCESS_AUD: bindings.text(\"your-access-application-aud\"),".to_string(),
            };
            Ok(vec![team_line, aud_line])
        }
        AuthMode::Public => {
            let email_line = match &spec.from_email {
                Some(email) => {
                    let email_lit = serde_json::to_string(email.as_str())
                        .context("encode from_email literal")?;
                    format!("MCPFS_EMAIL_FROM: bindings.text({email_lit}),")
                }
                None => {
                    let example_domain = spec
                        .domain
                        .as_ref()
                        .map(CustomDomain::as_str)
                        .unwrap_or("mcpfs.example.com");
                    format!("// MCPFS_EMAIL_FROM: bindings.text(\"login@{example_domain}\"),")
                }
            };
            Ok(vec![
                "EMAIL: bindings.sendEmail(),".to_string(),
                email_line,
            ])
        }
    }
}

fn render_cloudflare_config_with_domain(
    name_lit: &str,
    domain: &CustomDomain,
    auth_mode: AuthMode,
    auth_env_lines: &[String],
) -> Result<String> {
    let domain_lit = serde_json::to_string(domain.as_str()).context("encode domain literal")?;
    let wildcard_lit = serde_json::to_string(&format!("*.{}/*", domain.as_str()))
        .context("encode wildcard route literal")?;
    let indented_auth = auth_env_lines
        .iter()
        .map(|line| format!("        {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    let public_domain_comment = match auth_mode {
        AuthMode::Public => format!(
            "\n        // Enable per-user subdomains (<username>.{domain}) only if wildcard DNS + TLS cover *.{domain}:\n        // MCPFS_PUBLIC_DOMAIN: bindings.text({domain_lit}),"
        ),
        AuthMode::Access => String::new(),
    };
    let (imports, triggers_line) = match auth_mode {
        AuthMode::Public => (
            "import { bindings, defineConfig, exports, triggers } from \"cf/config\";",
            format!("\n      triggers: local ? [] : [triggers.fetch({{ pattern: {wildcard_lit} }})],"),
        ),
        AuthMode::Access => (
            "import { bindings, defineConfig, exports } from \"cf/config\";",
            String::new(),
        ),
    };

    Ok(format!(
        r#"{imports}
import * as entrypoint from "./src/index.ts" with {{ type: "cf-worker" }};

export default defineConfig(({{ mode }}) => {{
  const local = mode === "development" || mode === "test";
  return {{
    worker: {{
      name: {name_lit},
      entrypoint,
      compatibilityDate: "{WORKER_COMPATIBILITY_DATE}",
      compatibilityFlags: ["nodejs_compat"],
      workersDev: false,
      previewUrls: false,
      domains: local ? [] : [{domain_lit}],{triggers_line}
      assets: {{
        htmlHandling: "none",
        notFoundHandling: "none",
        runWorkerFirst: [
          "/",
          "/apps",
          "/apps/",
          "/api/*",
          "/auth/click",
          "/auth/session",
          "/auth/mcp/*",
          "/oauth/*",
          "/mcp",
          "/.well-known/*",
          "/health",
          "/favicon.svg",
          "/setup.md",
          "/privacy",
        ],
      }},
      env: {{
        ASSETS: bindings.assets(),
        ARTIFACTS: bindings.artifacts({{ namespace: {name_lit}, dev: {{ remote: false }} }}),
        ACCOUNTS: bindings.durableObject({{ worker: {name_lit}, exportName: "Account" }}),
        IDENTITIES: bindings.durableObject({{ worker: {name_lit}, exportName: "Identity" }}),
        MCPFS_MASTER_KEY: bindings.secret(),
{indented_auth}{public_domain_comment}
      }},
      exports: {{
        Account: exports.durableObject({{ storage: "sqlite" }}),
        Identity: exports.durableObject({{ storage: "sqlite" }}),
      }},
    }},
  }};
}});
"#
    ))
}

fn render_cloudflare_config_without_domain(
    name_lit: &str,
    auth_mode: AuthMode,
    auth_env_lines: &[String],
) -> String {
    let workers_dev = if auth_mode == AuthMode::Access { "true" } else { "false" };
    let domain_comment = match auth_mode {
        AuthMode::Access => "// Optional: attach a custom domain protected by Cloudflare Access:\n    // domains: [\"mcpfs.example.com\"],",
        AuthMode::Public => "// Configure your custom domain and wildcard tenant route before deploying:\n    // domains: [\"mcpfs.example.com\"],\n    // triggers: [triggers.fetch({ pattern: \"*.mcpfs.example.com/*\" })],",
    };
    let indented_auth = auth_env_lines
        .iter()
        .map(|line| format!("      {line}"))
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        r#"import {{ bindings, defineConfig, exports }} from "cf/config";
import * as entrypoint from "./src/index.ts" with {{ type: "cf-worker" }};

export default defineConfig(() => ({{
  worker: {{
    name: {name_lit},
    entrypoint,
    compatibilityDate: "{WORKER_COMPATIBILITY_DATE}",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: {workers_dev},
    previewUrls: false,
    {domain_comment}
    assets: {{
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: [
        "/",
        "/apps",
        "/apps/",
        "/api/*",
        "/auth/click",
        "/auth/session",
        "/auth/mcp/*",
        "/oauth/*",
        "/mcp",
        "/.well-known/*",
        "/health",
        "/favicon.svg",
        "/setup.md",
        "/privacy",
      ],
    }},
    env: {{
      ASSETS: bindings.assets(),
      ARTIFACTS: bindings.artifacts({{ namespace: {name_lit}, dev: {{ remote: false }} }}),
      ACCOUNTS: bindings.durableObject({{ worker: {name_lit}, exportName: "Account" }}),
      IDENTITIES: bindings.durableObject({{ worker: {name_lit}, exportName: "Identity" }}),
      MCPFS_MASTER_KEY: bindings.secret(),
{indented_auth}
    }},
    exports: {{
      Account: exports.durableObject({{ storage: "sqlite" }}),
      Identity: exports.durableObject({{ storage: "sqlite" }}),
    }},
  }},
}}));
"#
    )
}

pub fn render_index_ts() -> String {
    r#"import { Account, Identity, createMcpfsWorker } from "@mcpfs/worker";

export { Account, Identity };

export default createMcpfsWorker();
"#
    .to_string()
}

pub fn render_tsconfig_json() -> Result<String> {
    let doc = json!({
        "compilerOptions": {
            "target": "ES2023",
            "module": "ESNext",
            "moduleResolution": "Bundler",
            "lib": [
                "ES2023",
                "ESNext.Disposable"
            ],
            "strict": true,
            "noUncheckedIndexedAccess": true,
            "allowImportingTsExtensions": true,
            "noEmit": true,
            "skipLibCheck": true
        },
        "include": [
            "src/**/*.ts",
            "cloudflare.config.ts",
            ".cloudflare/types/**/*.d.ts"
        ]
    });
    let mut rendered = serde_json::to_string_pretty(&doc).context("serialize tsconfig.json")?;
    rendered.push('\n');
    Ok(rendered)
}

pub fn render_gitignore() -> String {
    r#"node_modules/
.cloudflare/
.wrangler/
dist/
.dev.vars
.env
.env.*
*.log
.DS_Store
"#
    .to_string()
}

pub fn render_readme_md(spec: &CreateWorkerSpec) -> String {
    let worker_name = spec.worker_name.as_str();
    let domain_hint = spec
        .domain
        .as_ref()
        .map(CustomDomain::as_str)
        .unwrap_or("mcpfs.example.com");
    let auth_section = match spec.auth_mode {
        AuthMode::Access => {
            let team_note = match &spec.access_team {
                Some(team) => format!("- Cloudflare Access team: `{}` (`CF_ACCESS_TEAM_DOMAIN`)\n", team.as_str()),
                None => "- Cloudflare Access team: set `CF_ACCESS_TEAM_DOMAIN` in `cloudflare.config.ts`.\n".to_string(),
            };
            let aud_note = match &spec.access_aud {
                Some(aud) => format!("- Cloudflare Access AUD: `{}` (`CF_ACCESS_AUD`)\n", aud.as_str()),
                None => "- Cloudflare Access AUD: set `CF_ACCESS_AUD` in `cloudflare.config.ts`.\n".to_string(),
            };
            format!("- Authentication: **Cloudflare Access** (Zero Trust SSO — no Email Sending required)\n{team_note}{aud_note}")
        }
        AuthMode::Public => {
            let email_note = match &spec.from_email {
                Some(email) => format!("- Sign-in sender: `{email}` (`MCPFS_EMAIL_FROM`)\n"),
                None => format!(
                    "- Sign-in sender: set `MCPFS_EMAIL_FROM` in `cloudflare.config.ts` (e.g. `login@{domain_hint}`).\n"
                ),
            };
            format!("- Authentication: **Public signups (Email OTP)**\n{email_note}")
        }
    };
    let domain_section = match (&spec.domain, spec.auth_mode) {
        (Some(domain), AuthMode::Access) => format!("- Custom domain: `https://{domain}`\n"),
        (Some(domain), AuthMode::Public) => format!(
            "- Custom domain: `https://{domain}` (wildcard tenant route `*.{domain}/*`)\n"
        ),
        (None, AuthMode::Access) => "- Domain: deploys to `workers.dev` (or add `domains` in `cloudflare.config.ts`).\n".to_string(),
        (None, AuthMode::Public) => "- Custom domain: configure `domains` and `triggers` in `cloudflare.config.ts` before deploying.\n".to_string(),
    };
    let connect_cmd = match spec.auth_mode {
        AuthMode::Access => format!("mcpfs login https://{domain_hint} --access"),
        AuthMode::Public => format!("mcpfs setup --server https://{domain_hint}"),
    };

    format!(
        r#"# {worker_name}

Self-hosted `mcpfs` Cloudflare Worker.

## Configuration

{auth_section}{domain_section}
## Deploy

```bash
pnpm install
pnpm run deploy
pnpm exec cf workers secrets update MCPFS_MASTER_KEY --text "$(openssl rand -base64 32)"
```

Or pass a JSON/`.env` file on the initial deploy with `pnpm run deploy -- --secrets-file .secrets.json`.

## Local Development

```bash
pnpm run dev
pnpm run typecheck
```

## Connect the CLI

```bash
{connect_cmd}
```
"#
    )
}

pub fn render_scaffold_files(spec: &CreateWorkerSpec) -> Result<Vec<ScaffoldedFile>> {
    Ok(vec![
        ScaffoldedFile {
            relative_path: "package.json",
            contents: render_package_json(spec)?,
        },
        ScaffoldedFile {
            relative_path: "cloudflare.config.ts",
            contents: render_cloudflare_config(spec)?,
        },
        ScaffoldedFile {
            relative_path: "vite.config.ts",
            contents: "import { cloudflare } from \"@cloudflare/vite-plugin\";\nimport { mcpfsAssets } from \"@mcpfs/worker/vite\";\nimport { defineConfig } from \"vite\";\n\nexport default defineConfig({\n  plugins: [mcpfsAssets(), cloudflare()],\n});\n".to_string(),
        },
        ScaffoldedFile {
            relative_path: "src/index.ts",
            contents: render_index_ts(),
        },
        ScaffoldedFile {
            relative_path: "tsconfig.json",
            contents: render_tsconfig_json()?,
        },
        ScaffoldedFile {
            relative_path: ".gitignore",
            contents: render_gitignore(),
        },
        ScaffoldedFile {
            relative_path: "README.md",
            contents: render_readme_md(spec),
        },
    ])
}

/// Validates target directory preconditions and writes all scaffolded files.
/// Fails before creating or modifying any files if preconditions are violated.
pub fn scaffold_worker_project(spec: &CreateWorkerSpec) -> Result<ScaffoldResult> {
    let files = render_scaffold_files(spec)?;
    check_target_directory(&spec.target_dir, spec.force)?;

    fs::create_dir_all(&spec.target_dir)
        .with_context(|| format!("create target directory {}", spec.target_dir.display()))?;

    let mut written = Vec::with_capacity(files.len());
    for file in files {
        let dest = spec.target_dir.join(file.relative_path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)
                .with_context(|| format!("create directory {}", parent.display()))?;
        }
        fs::write(&dest, file.contents)
            .with_context(|| format!("write {}", dest.display()))?;
        written.push(file.relative_path);
    }

    Ok(ScaffoldResult {
        target_dir: spec.target_dir.clone(),
        worker_name: spec.worker_name.clone(),
        auth_mode: spec.auth_mode,
        domain: spec.domain.clone(),
        from_email: spec.from_email.clone(),
        files: written,
    })
}

fn check_target_directory(target_dir: &Path, force: bool) -> Result<()> {
    if !target_dir.exists() {
        return Ok(());
    }
    if !target_dir.is_dir() {
        bail!(
            "target path '{}' exists and is not a directory",
            target_dir.display()
        );
    }
    let mut entries = fs::read_dir(target_dir)
        .with_context(|| format!("inspect target directory {}", target_dir.display()))?;
    if entries.next().is_some() && !force {
        bail!(
            "target directory '{}' is not empty (pass --force to overwrite)",
            target_dir.display()
        );
    }
    Ok(())
}

/// Interactive or non-interactive CLI entrypoint for `mcpfs create-worker`.
pub async fn run_create_worker(input: CreateWorkerInput) -> Result<ScaffoldResult> {
    let ui = CliUi::detect();
    let interactive = !input.non_interactive && ui.is_rich() && io::stdin().is_terminal();

    if interactive {
        ui.intro("mcpfs create-worker");
    }

    let spec = if interactive {
        match prompt_create_worker_spec(input).await {
            Ok(spec) => spec,
            Err(err) => {
                ui.outro_cancel("Worker scaffolding cancelled");
                return Err(err);
            }
        }
    } else {
        CreateWorkerSpec::from_raw(input)?
    };

    let result = match scaffold_worker_project(&spec) {
        Ok(res) => res,
        Err(err) => {
            if interactive {
                ui.outro_cancel("Worker scaffolding failed");
            }
            return Err(err);
        }
    };

    let created_paths: Vec<String> = result.files.iter().map(|p| (*p).to_string()).collect();
    ui.success_list(
        &format!("Scaffolded Worker project in {}", result.target_dir.display()),
        &created_paths,
    );
    ui.step("Next steps:");
    ui.remark(&format!("cd {}", result.target_dir.display()));
    ui.remark("pnpm install");
    ui.remark("pnpm run deploy");
    ui.remark("pnpm exec cf workers secrets update MCPFS_MASTER_KEY --text \"$(openssl rand -base64 32)\"");
    if interactive {
        ui.outro("Ready to deploy your self-hosted mcpfs Worker");
    }

    Ok(result)
}

async fn prompt_create_worker_spec(input: CreateWorkerInput) -> Result<CreateWorkerSpec> {
    let target_dir = match input.dir {
        Some(dir) => resolve_target_dir(Some(dir))?,
        None => prompt_target_dir().await?,
    };
    let worker_name = match input.name {
        Some(raw) => WorkerName::parse(&raw)?,
        None => prompt_worker_name(WorkerName::from_dir_path(&target_dir)).await?,
    };
    let auth_mode = match input.auth_mode {
        Some(mode) => mode,
        None if input.access_team.is_some() || input.access_aud.is_some() => AuthMode::Access,
        None if input.from_email.is_some() => AuthMode::Public,
        None => prompt_auth_mode().await?,
    };
    if auth_mode == AuthMode::Access && input.from_email.is_some() {
        bail!("--from-email is only used with --auth public (Cloudflare Access mode does not send sign-in emails)");
    }
    if auth_mode == AuthMode::Public && (input.access_team.is_some() || input.access_aud.is_some()) {
        bail!("--access-team / --access-aud are only used with --auth access");
    }
    let domain = match input.domain {
        Some(raw) => Some(CustomDomain::parse(&raw)?),
        None => prompt_custom_domain(auth_mode).await?,
    };
    let (from_email, access_team, access_aud) = match auth_mode {
        AuthMode::Access => {
            let team = match input.access_team {
                Some(raw) => Some(AccessTeamDomain::parse(&raw)?),
                None => prompt_access_team().await?,
            };
            let aud = match input.access_aud {
                Some(raw) => Some(AccessAud::parse(&raw)?),
                None => prompt_access_aud().await?,
            };
            (None, team, aud)
        }
        AuthMode::Public => {
            let email = match input.from_email {
                Some(raw) => Some(EmailAddress::parse(&raw)?),
                None => prompt_from_email(domain.as_ref()).await?,
            };
            (email, None, None)
        }
    };

    Ok(CreateWorkerSpec {
        target_dir,
        worker_name,
        auth_mode,
        domain,
        from_email,
        access_team,
        access_aud,
        force: input.force,
    })
}

async fn prompt_auth_mode() -> Result<AuthMode> {
    tokio::task::spawn_blocking(|| {
        cliclack::select("Authentication mode")
            .item(
                AuthMode::Access,
                "Cloudflare Access (recommended)",
                "Private / team Zero Trust SSO — no Email Sending setup needed",
            )
            .item(
                AuthMode::Public,
                "Public signups (Email OTP)",
                "Multi-user instance — requires a custom domain with Email Sending",
            )
            .interact()
            .map_err(|_| anyhow::anyhow!("scaffolding cancelled"))
    })
    .await
    .context("join auth mode prompt")?
}

async fn prompt_target_dir() -> Result<PathBuf> {
    tokio::task::spawn_blocking(|| {
        let raw: String = cliclack::input("Target directory")
            .default_input(DEFAULT_WORKER_DIR)
            .placeholder(DEFAULT_WORKER_DIR)
            .validate(|v: &String| validate_non_empty_dir(v))
            .interact()
            .map_err(|_| anyhow::anyhow!("scaffolding cancelled"))?;
        Ok(PathBuf::from(raw.trim()))
    })
    .await
    .context("join target directory prompt")?
}

async fn prompt_worker_name(suggested: WorkerName) -> Result<WorkerName> {
    let default_name = suggested.as_str().to_string();
    tokio::task::spawn_blocking(move || {
        let raw: String = cliclack::input("Worker name")
            .default_input(&default_name)
            .placeholder(&default_name)
            .validate(|v: &String| validate_worker_name_input(v))
            .interact()
            .map_err(|_| anyhow::anyhow!("scaffolding cancelled"))?;
        WorkerName::parse(&raw)
    })
    .await
    .context("join worker name prompt")?
}

async fn prompt_custom_domain(auth_mode: AuthMode) -> Result<Option<CustomDomain>> {
    let prompt = match auth_mode {
        AuthMode::Access => "Custom domain (optional — leave blank for workers.dev)",
        AuthMode::Public => "Custom domain (required for Email Sending)",
    };
    tokio::task::spawn_blocking(move || {
        let raw: String = cliclack::input(prompt)
            .placeholder("mcpfs.example.com")
            .required(false)
            .validate(|v: &String| validate_optional_domain_input(v))
            .interact()
            .map_err(|_| anyhow::anyhow!("scaffolding cancelled"))?;
        if raw.trim().is_empty() {
            Ok(None)
        } else {
            Ok(Some(CustomDomain::parse(&raw)?))
        }
    })
    .await
    .context("join custom domain prompt")?
}

async fn prompt_access_team() -> Result<Option<AccessTeamDomain>> {
    tokio::task::spawn_blocking(|| {
        let raw: String = cliclack::input("Cloudflare Access team domain (optional)")
            .placeholder("your-team.cloudflareaccess.com")
            .required(false)
            .validate(|v: &String| validate_optional_access_team_input(v))
            .interact()
            .map_err(|_| anyhow::anyhow!("scaffolding cancelled"))?;
        if raw.trim().is_empty() {
            Ok(None)
        } else {
            Ok(Some(AccessTeamDomain::parse(&raw)?))
        }
    })
    .await
    .context("join access team domain prompt")?
}

async fn prompt_access_aud() -> Result<Option<AccessAud>> {
    tokio::task::spawn_blocking(|| {
        let raw: String = cliclack::input("Cloudflare Access Application AUD tag (optional)")
            .placeholder("paste AUD from Zero Trust dashboard")
            .required(false)
            .validate(|v: &String| validate_optional_access_aud_input(v))
            .interact()
            .map_err(|_| anyhow::anyhow!("scaffolding cancelled"))?;
        if raw.trim().is_empty() {
            Ok(None)
        } else {
            Ok(Some(AccessAud::parse(&raw)?))
        }
    })
    .await
    .context("join access aud prompt")?
}

async fn prompt_from_email(domain: Option<&CustomDomain>) -> Result<Option<EmailAddress>> {
    let placeholder = match domain {
        Some(d) => format!("login@{}", d.as_str()),
        None => "login@mcpfs.example.com".to_string(),
    };
    tokio::task::spawn_blocking(move || {
        let raw: String = cliclack::input("Sender email (optional)")
            .placeholder(&placeholder)
            .required(false)
            .validate(|v: &String| validate_optional_email_input(v))
            .interact()
            .map_err(|_| anyhow::anyhow!("scaffolding cancelled"))?;
        if raw.trim().is_empty() {
            Ok(None)
        } else {
            Ok(Some(EmailAddress::parse(&raw)?))
        }
    })
    .await
    .context("join sender email prompt")?
}

fn validate_non_empty_dir(val: &str) -> std::result::Result<(), &'static str> {
    if val.trim().is_empty() {
        Err("Please enter a target directory.")
    } else {
        Ok(())
    }
}

fn validate_worker_name_input(val: &str) -> std::result::Result<(), String> {
    WorkerName::parse(val).map(|_| ()).map_err(|e| e.to_string())
}

fn validate_optional_domain_input(val: &str) -> std::result::Result<(), String> {
    if val.trim().is_empty() {
        return Ok(());
    }
    CustomDomain::parse(val)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn validate_optional_email_input(val: &str) -> std::result::Result<(), String> {
    if val.trim().is_empty() {
        return Ok(());
    }
    EmailAddress::parse(val)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn validate_optional_access_team_input(val: &str) -> std::result::Result<(), String> {
    if val.trim().is_empty() {
        return Ok(());
    }
    AccessTeamDomain::parse(val)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn validate_optional_access_aud_input(val: &str) -> std::result::Result<(), String> {
    if val.trim().is_empty() {
        return Ok(());
    }
    AccessAud::parse(val)
        .map(|_| ())
        .map_err(|e| e.to_string())
}
