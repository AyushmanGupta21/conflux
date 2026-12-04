//! Encrypted credential store (port of `security/secretStore.ts`).
//!
//! Values are encrypted with Windows DPAPI (bound to the signed-in Windows user, the same
//! protection Electron's `safeStorage` used) and kept in `<data>/security/secrets.json`.
//! Secrets never cross the bridge: handlers only ever return key names and timestamps.

use std::collections::BTreeMap;
use std::path::PathBuf;

use base64::Engine;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::db::now_ms;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    mode: String,
    data: String,
    stored_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyItem {
    pub key: String,
    pub stored_at: i64,
    pub updated_at: i64,
    pub source: &'static str,
}

pub struct SecretStore {
    file: Option<PathBuf>,
    entries: Mutex<BTreeMap<String, Payload>>,
}

impl SecretStore {
    pub fn open(dir: PathBuf) -> Self {
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("secrets.json");
        let entries = std::fs::read_to_string(&file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        Self { file: Some(file), entries: Mutex::new(entries) }
    }

    /// Memory-only store for tests.
    pub fn ephemeral() -> Self {
        Self { file: None, entries: Mutex::new(BTreeMap::new()) }
    }

    pub fn is_os_protected(&self) -> bool {
        cfg!(windows)
    }

    pub fn set(&self, key: &str, value: &str) -> anyhow::Result<()> {
        let data = base64::engine::general_purpose::STANDARD.encode(protect(value.as_bytes())?);
        let now = now_ms();
        let mut entries = self.entries.lock();
        let stored_at = entries.get(key).map(|p| p.stored_at).unwrap_or(now);
        entries.insert(key.to_string(), Payload { mode: MODE.into(), data, stored_at, updated_at: now });
        self.persist(&entries)
    }

    pub fn get(&self, key: &str) -> Option<String> {
        let payload = self.entries.lock().get(key).cloned()?;
        let bytes = base64::engine::general_purpose::STANDARD.decode(payload.data).ok()?;
        String::from_utf8(unprotect(&bytes).ok()?).ok()
    }

    pub fn has(&self, key: &str) -> bool {
        self.entries.lock().contains_key(key)
    }

    pub fn delete(&self, key: &str) -> anyhow::Result<bool> {
        let mut entries = self.entries.lock();
        let existed = entries.remove(key).is_some();
        if existed {
            self.persist(&entries)?;
        }
        Ok(existed)
    }

    pub fn list(&self) -> Vec<KeyItem> {
        self.entries
            .lock()
            .iter()
            .map(|(k, p)| KeyItem {
                key: k.clone(),
                stored_at: p.stored_at,
                updated_at: p.updated_at,
                source: if p.mode == "dpapi" { "os_keychain" } else { "encrypted_fallback" },
            })
            .collect()
    }

    fn persist(&self, entries: &BTreeMap<String, Payload>) -> anyhow::Result<()> {
        let Some(file) = &self.file else { return Ok(()) };
        let tmp = file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(entries)?)?;
        std::fs::rename(&tmp, file)?;
        Ok(())
    }
}

#[cfg(windows)]
const MODE: &str = "dpapi";
#[cfg(not(windows))]
const MODE: &str = "aes-256-gcm";

#[cfg(windows)]
fn protect(plain: &[u8]) -> anyhow::Result<Vec<u8>> {
    dpapi(plain, true)
}

#[cfg(windows)]
fn unprotect(cipher: &[u8]) -> anyhow::Result<Vec<u8>> {
    dpapi(cipher, false)
}

#[cfg(windows)]
fn dpapi(input: &[u8], encrypt: bool) -> anyhow::Result<Vec<u8>> {
    use windows::Win32::Foundation::{HLOCAL, LocalFree};
    use windows::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData};

    let in_blob = CRYPT_INTEGER_BLOB { cbData: input.len() as u32, pbData: input.as_ptr() as *mut u8 };
    let mut out_blob = CRYPT_INTEGER_BLOB::default();
    unsafe {
        if encrypt {
            CryptProtectData(&in_blob, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out_blob)?;
        } else {
            CryptUnprotectData(&in_blob, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out_blob)?;
        }
        let out = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(out_blob.pbData as *mut core::ffi::c_void)));
        Ok(out)
    }
}

#[cfg(not(windows))]
fn fallback_key() -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(b"conflux-secret-store-fallback-key");
    h.update(whoami());
    h.finalize().into()
}

#[cfg(not(windows))]
fn whoami() -> Vec<u8> {
    std::env::var("USER").unwrap_or_default().into_bytes()
}

#[cfg(not(windows))]
fn protect(plain: &[u8]) -> anyhow::Result<Vec<u8>> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    let cipher = Aes256Gcm::new_from_slice(&fallback_key())?;
    let nonce: [u8; 12] = rand::random();
    let mut out = nonce.to_vec();
    out.extend(cipher.encrypt(Nonce::from_slice(&nonce), plain).map_err(|_| anyhow::anyhow!("encrypt failed"))?);
    Ok(out)
}

#[cfg(not(windows))]
fn unprotect(data: &[u8]) -> anyhow::Result<Vec<u8>> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    anyhow::ensure!(data.len() > 12, "ciphertext too short");
    let cipher = Aes256Gcm::new_from_slice(&fallback_key())?;
    cipher.decrypt(Nonce::from_slice(&data[..12]), &data[12..]).map_err(|_| anyhow::anyhow!("decrypt failed"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_and_persists_encrypted() {
        let dir = std::env::temp_dir().join(format!("conflux-sec-{}", uuid::Uuid::new_v4()));
        let store = SecretStore::open(dir.clone());
        store.set("model.anthropic.apiKey", "sk-ant-test-value").unwrap();
        assert_eq!(store.get("model.anthropic.apiKey").as_deref(), Some("sk-ant-test-value"));
        let on_disk = std::fs::read_to_string(dir.join("secrets.json")).unwrap();
        assert!(!on_disk.contains("sk-ant-test-value"), "plaintext must never be written");

        let reopened = SecretStore::open(dir.clone());
        assert_eq!(reopened.get("model.anthropic.apiKey").as_deref(), Some("sk-ant-test-value"));
        assert_eq!(reopened.list().len(), 1);
        assert!(reopened.delete("model.anthropic.apiKey").unwrap());
        assert!(!reopened.has("model.anthropic.apiKey"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
