//! The program cache behind ANGLE's `EGL_ANDROID_blob_cache` callbacks. Neutral code: the storage is the
//! caller's (the engine gives a file store with the `flock` LRU), this crate only routes ANGLE's calls to
//! it.

use std::path::{Path, PathBuf};

/// The size limit of the shader cache directory (LRU 512 MB).
pub const SHADER_CACHE_MAX_BYTES: u64 = 512 << 20;

type GetFn = dyn Fn(&[u8]) -> Option<Vec<u8>> + Send + Sync;
type SetFn = dyn Fn(&[u8], &[u8]) + Send + Sync;

/// Where ANGLE's compiled programs go: `get` returns the value of a key or `None`, `set` stores one.
/// Both are called from ANGLE's own threads, so they are `Send + Sync`.
pub struct ShaderCache {
    pub get: Box<GetFn>,
    pub set: Box<SetFn>,
}

/// The file name of an ANGLE key: its bytes in lowercase hex.
pub fn key_name(key: &[u8]) -> String {
    key.iter().map(|b| format!("{b:02x}")).collect()
}

/// Whether `name` has the form of [`key_name`].
pub fn is_key_name(name: &str) -> bool {
    !name.is_empty() && name.len().is_multiple_of(2) && is_hex(name)
}

fn is_hex(s: &str) -> bool {
    s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The cache directory of this engine: `<base>/<angle_rev>-<platform-hash>` (the key is ANGLE's key + the
/// ANGLE revision + `EngineVersion.platform`; invalidation by changing the key). `platform_hash` is the first
/// 16 hex digits of the SHA-256 of `EngineVersion.platform`.
pub fn cache_dir(base: &Path, angle_revision: &str, platform_hash: &str) -> PathBuf {
    base.join(format!("{angle_revision}-{platform_hash}"))
}

/// Whether `name` has the form of [`cache_dir`]'s folder, of any revision (a git commit) and platform.
pub fn is_cache_dir_name(name: &str) -> bool {
    let hex = |s: &str, len| s.len() == len && is_hex(s);
    name.split_once('-')
        .is_some_and(|(revision, platform)| hex(revision, 40) && hex(platform, 16))
}

/// The platform part of the cache directory: the first 16 hex digits of the SHA-256 of
/// `EngineVersion.platform`.
pub fn platform_hash(platform: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(platform.as_bytes())
        .iter()
        .take(8)
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The default base when `shaderCacheDir` is not set: `~/Library/Caches/oxtrope/shaders`.
pub fn default_base(home: &Path) -> PathBuf {
    home.join("Library/Caches/oxtrope/shaders")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_names_are_hex_and_directories_carry_revision_and_platform() {
        assert_eq!(key_name(&[0x00, 0xab, 0x10]), "00ab10");
        assert!(is_key_name(&key_name(&[0x00, 0xab, 0x10])));
        for other in ["", "abc", "00AB", "photo.jpg"] {
            assert!(!is_key_name(other), "{other}");
        }
        assert_eq!(
            cache_dir(Path::new("/c"), "c3e4", "0123456789abcdef"),
            Path::new("/c/c3e4-0123456789abcdef")
        );
        let name = format!("{}-{}", "c3e4".repeat(10), platform_hash("darwin"));
        assert!(is_cache_dir_name(&name));
        for other in [
            &name[1..],
            &name[..56],
            &name.to_uppercase(),
            &name.replace('-', "_"),
            "shaders",
        ] {
            assert!(!is_cache_dir_name(other), "{other}");
        }
        assert_eq!(
            default_base(Path::new("/Users/x")),
            Path::new("/Users/x/Library/Caches/oxtrope/shaders")
        );
    }
}
