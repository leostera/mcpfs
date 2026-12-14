use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, OnceLock, RwLock};

use thiserror::Error;

use crate::config::{CliConfig, KEYCHAIN_SERVICE};

#[derive(Debug, Error)]
pub enum TokenStoreError {
    #[error("device token not found")]
    NotFound,
    #[error("token store error: {0}")]
    Backend(String),
}

/// Opaque credential value that redacts itself in `Debug` output.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretToken(String);

impl SecretToken {
    pub fn new(raw: impl Into<String>) -> Self {
        Self(raw.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SecretToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretToken(<redacted>)")
    }
}

/// Secure persistence interface for the `mcpfs` device token.
/// On macOS, `KeychainTokenStore` stores tokens in the native Keychain (zero plaintext on disk).
/// In tests and headless Linux environments, `MemoryTokenStore` + `EnvFallbackTokenStore` apply.
pub trait TokenStore: Send + Sync {
    fn save(&self, account: &str, token: &SecretToken) -> Result<(), TokenStoreError>;
    fn load(&self, account: &str) -> Result<String, TokenStoreError>;
    fn delete(&self, account: &str) -> Result<(), TokenStoreError>;
}

/// Thread-safe in-memory token store for unit tests and non-macOS headless runs.
#[derive(Debug, Default)]
pub struct MemoryTokenStore {
    tokens: RwLock<HashMap<String, String>>,
}

impl MemoryTokenStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl TokenStore for MemoryTokenStore {
    fn save(&self, account: &str, token: &SecretToken) -> Result<(), TokenStoreError> {
        let mut map = self
            .tokens
            .write()
            .map_err(|_| TokenStoreError::Backend("lock poisoned".into()))?;
        map.insert(account.to_string(), token.as_str().trim().to_string());
        Ok(())
    }

    fn load(&self, account: &str) -> Result<String, TokenStoreError> {
        let map = self
            .tokens
            .read()
            .map_err(|_| TokenStoreError::Backend("lock poisoned".into()))?;
        match map.get(account) {
            Some(tok) if !tok.is_empty() => Ok(tok.clone()),
            Some(_) | None => Err(TokenStoreError::NotFound),
        }
    }

    fn delete(&self, account: &str) -> Result<(), TokenStoreError> {
        let mut map = self
            .tokens
            .write()
            .map_err(|_| TokenStoreError::Backend("lock poisoned".into()))?;
        map.remove(account);
        Ok(())
    }
}

/// Native macOS Keychain token store using `security-framework`.
#[cfg(target_os = "macos")]
#[derive(Debug, Clone)]
pub struct KeychainTokenStore {
    service: String,
}

#[cfg(target_os = "macos")]
impl KeychainTokenStore {
    pub fn new(service: impl Into<String>) -> Self {
        let svc = service.into();
        Self {
            service: if svc.is_empty() {
                KEYCHAIN_SERVICE.to_string()
            } else {
                svc
            },
        }
    }
}

#[cfg(target_os = "macos")]
impl TokenStore for KeychainTokenStore {
    fn save(&self, account: &str, token: &SecretToken) -> Result<(), TokenStoreError> {
        let trimmed = token.as_str().trim();
        if account.is_empty() || trimmed.is_empty() {
            return Err(TokenStoreError::Backend(
                "keychain account and token must be non-empty".into(),
            ));
        }
        security_framework::passwords::set_generic_password(
            &self.service,
            account,
            trimmed.as_bytes(),
        )
        .map_err(|e| TokenStoreError::Backend(format!("keychain save failed: {e}")))
    }

    fn load(&self, account: &str) -> Result<String, TokenStoreError> {
        const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
        let opts =
            security_framework::passwords::PasswordOptions::new_generic_password(&self.service, account);
        match security_framework::passwords::generic_password(opts) {
            Ok(bytes) => {
                let tok = String::from_utf8(bytes)
                    .map_err(|e| TokenStoreError::Backend(format!("invalid utf8 token: {e}")))?;
                let trimmed = tok.trim().to_string();
                if trimmed.is_empty() {
                    Err(TokenStoreError::NotFound)
                } else {
                    Ok(trimmed)
                }
            }
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Err(TokenStoreError::NotFound),
            Err(e) => Err(TokenStoreError::Backend(format!(
                "keychain lookup failed: {e}"
            ))),
        }
    }

    fn delete(&self, account: &str) -> Result<(), TokenStoreError> {
        const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
        match security_framework::passwords::delete_generic_password(&self.service, account) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
            Err(e) => Err(TokenStoreError::Backend(format!(
                "keychain delete failed: {e}"
            ))),
        }
    }
}

/// Checks `MCPFS_TOKEN` environment variable first, falling back to the backing `TokenStore`.
pub struct EnvFallbackTokenStore {
    env_var: String,
    backing: Arc<dyn TokenStore>,
}

impl fmt::Debug for EnvFallbackTokenStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EnvFallbackTokenStore")
            .field("env_var", &self.env_var)
            .finish_non_exhaustive()
    }
}

impl EnvFallbackTokenStore {
    pub fn new(backing: Arc<dyn TokenStore>) -> Self {
        Self {
            env_var: "MCPFS_TOKEN".to_string(),
            backing,
        }
    }

    pub fn with_env_var(env_var: impl Into<String>, backing: Arc<dyn TokenStore>) -> Self {
        Self {
            env_var: env_var.into(),
            backing,
        }
    }
}

impl TokenStore for EnvFallbackTokenStore {
    fn save(&self, account: &str, token: &SecretToken) -> Result<(), TokenStoreError> {
        self.backing.save(account, token)
    }

    fn load(&self, account: &str) -> Result<String, TokenStoreError> {
        if let Ok(tok) = std::env::var(&self.env_var) {
            let trimmed = tok.trim();
            if !trimmed.is_empty() {
                return Ok(trimmed.to_string());
            }
        }
        self.backing.load(account)
    }

    fn delete(&self, account: &str) -> Result<(), TokenStoreError> {
        self.backing.delete(account)
    }
}

fn process_memory_store() -> Arc<MemoryTokenStore> {
    static STORE: OnceLock<Arc<MemoryTokenStore>> = OnceLock::new();
    STORE.get_or_init(|| Arc::new(MemoryTokenStore::new())).clone()
}

pub fn default_token_store() -> Arc<dyn TokenStore> {
    let mode = std::env::var("MCPFS_TOKEN_STORE")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if mode == "memory" {
        return Arc::new(EnvFallbackTokenStore::new(process_memory_store()));
    }
    #[cfg(target_os = "macos")]
    {
        Arc::new(EnvFallbackTokenStore::new(Arc::new(
            KeychainTokenStore::new(KEYCHAIN_SERVICE),
        )))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Arc::new(EnvFallbackTokenStore::new(process_memory_store()))
    }
}

pub fn token_account_for_config(cfg: Option<&CliConfig>) -> String {
    cfg.and_then(|c| c.user_id.as_deref())
        .filter(|s| !s.is_empty())
        .unwrap_or("default")
        .to_string()
}
