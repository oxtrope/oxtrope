//! Asset resolver, image decoder and table, and `mmap` file stores. No `napi`.

mod color;
mod convert;
mod data_url;
mod images;
mod macos;
mod orient;
mod png;
mod resolver;
mod store;

use std::path::PathBuf;

use oxtrope_core::{ErrorContext, PipelineError};

pub use color::{ColorSource, ColorWarnings, ImageColor};
pub use convert::{Converted, to_srgb, to_srgb_on};
pub use data_url::{DataUrlError, data_url};
pub use images::{
    DecodedImage, ImageInfo, ImageTable, decode, decode_file, read_file, svg_signature,
};
pub use macos::mmap::MmapMapping;
pub use oxtrope_core::{DecodedFormat, ImagePixels, PixelData};
pub use resolver::AssetResolver;
pub use store::{FileStore, LOCK_FILE, StoreConfig, StoreData, TMP_DIR, remove_unused_store};

/// The folder of a scene's store inside the `dir` of its configuration, which may hold the user's
/// own files: a store prunes the folder it is opened on, so it gets one of its own.
const STORE_DIR: &str = "oxtrope-store";

/// The asset part of `SessionConfig`, validated by the config loader.
#[derive(Debug, Clone)]
pub struct AssetsConfig {
    pub public_dir: PathBuf,
    /// A missing `public_dir` counts as an empty folder instead of being an error.
    pub public_dir_optional: bool,
    /// `(prefix, dir)`: `overlays` of the config and `--public-override`.
    pub overlays: Vec<(String, PathBuf)>,
    /// As configured: each store is opened on the folder `oxtrope-store` in its `dir`.
    pub stores: Vec<StoreConfig>,
}

/// The resolver and the open stores of one session.
#[derive(Debug)]
pub struct Assets {
    resolver: AssetResolver,
    stores: Vec<FileStore>,
}

impl Assets {
    pub fn open(cfg: &AssetsConfig) -> Result<Self, PipelineError> {
        let resolver = AssetResolver::new(&cfg.public_dir, cfg.public_dir_optional, &cfg.overlays)?;
        let mut stores: Vec<FileStore> = Vec::with_capacity(cfg.stores.len());
        for spec in &cfg.stores {
            if stores.iter().any(|s| s.name() == spec.name) {
                return Err(PipelineError::usage(format!(
                    "store {:?} is configured twice",
                    spec.name
                )));
            }
            stores.push(FileStore::open(&StoreConfig {
                dir: spec.dir.join(STORE_DIR),
                ..spec.clone()
            })?);
        }
        Ok(Self { resolver, stores })
    }

    pub fn resolver(&self) -> &AssetResolver {
        &self.resolver
    }

    /// `store(name)` of a scene: a name missing from `stores` is a scene error.
    pub fn store(&self, name: &str) -> Result<&FileStore, PipelineError> {
        self.stores
            .iter()
            .find(|s| s.name() == name)
            .ok_or_else(|| PipelineError::Scene {
                ctx: ErrorContext::default(),
                msg: format!("store {name:?} is not in oxtrope.config.json"),
            })
    }
}

#[cfg(test)]
pub(crate) mod test_dir {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};

    /// A fresh directory under the system temp dir, removed on drop.
    pub struct TestDir(PathBuf);

    impl TestDir {
        pub fn new() -> Self {
            static N: AtomicU32 = AtomicU32::new(0);
            let path = std::env::temp_dir().join(format!(
                "ox-assets-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        pub fn path(&self) -> &Path {
            &self.0
        }

        pub fn mkdir(&self, rel: &str) -> PathBuf {
            let dir = self.0.join(rel);
            std::fs::create_dir_all(&dir).unwrap();
            dir
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use test_dir::TestDir;

    #[test]
    fn stores_by_name_unknown_is_a_scene_error_duplicate_a_usage_error() {
        let t = TestDir::new();
        let store = |name: &str| StoreConfig {
            name: name.into(),
            dir: t.path().join(name),
            max_bytes: 1 << 20,
        };
        let cfg = AssetsConfig {
            public_dir: t.mkdir("library"),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![store("meshes"), store("other")],
        };
        let assets = Assets::open(&cfg).unwrap();
        assert_eq!(assets.store("other").unwrap().name(), "other");
        assert_eq!(assets.store("nope").unwrap_err().code(), "OX_SCENE");
        let twice = AssetsConfig {
            stores: vec![store("meshes"), store("meshes")],
            ..cfg
        };
        assert_eq!(Assets::open(&twice).unwrap_err().code(), "OX_USAGE");
    }

    // A configured `dir` may be a folder the user keeps files in: over `max_bytes`, with a stale
    // temporary file and names a store itself uses, it stays as it is through an open and a `put`
    // that prunes.
    #[test]
    fn a_store_never_touches_what_else_is_in_its_dir() {
        let t = TestDir::new();
        let media = t.mkdir("media");
        t.mkdir("media/.oxtrope-tmp");
        t.mkdir("media/shots");
        let mine = [
            "film.mov",
            "photo.png",
            "old",
            ".lock",
            ".oxtrope-tmp/out.1.0.lock",
            ".oxtrope-tmp/out.1.0.tmp.png",
            "shots/1.png",
        ];
        for name in mine {
            std::fs::write(media.join(name), name.repeat(10)).unwrap();
        }
        let cfg = AssetsConfig {
            public_dir: t.mkdir("library"),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![StoreConfig {
                name: "meshes".into(),
                dir: media.clone(),
                max_bytes: 8,
            }],
        };
        let untouched = |when: &str| {
            for name in mine {
                let bytes = std::fs::read(media.join(name)).ok();
                assert_eq!(bytes, Some(name.repeat(10).into_bytes()), "{name} {when}");
            }
            let mut names: Vec<_> = std::fs::read_dir(&media)
                .unwrap()
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            assert_eq!(
                names,
                [
                    ".lock",
                    ".oxtrope-tmp",
                    "film.mov",
                    "old",
                    "oxtrope-store",
                    "photo.png",
                    "shots"
                ],
                "{when}"
            );
        };
        let assets = Assets::open(&cfg).unwrap();
        untouched("after open");
        let store = assets.store("meshes").unwrap();
        assert!(
            store.get("old").unwrap().is_none(),
            "not an entry of the store"
        );
        store.put("a", &[b"aaaa"]).unwrap();
        store.put("b", &[b"bbbbbbbb"]).unwrap();
        untouched("after a put that prunes");
        assert!(store.get("a").unwrap().is_none(), "the store still prunes");
        assert!(store.get("b").unwrap().is_some());
        let own = media.canonicalize().unwrap().join("oxtrope-store");
        assert_eq!(store.dir(), own);
        assert!(own.join("b").is_file() && own.join(LOCK_FILE).is_file());
        assert!(own.join(TMP_DIR).is_dir());
    }
}
