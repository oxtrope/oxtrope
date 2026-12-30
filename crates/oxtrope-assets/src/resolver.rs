//! `AssetResolver`: `staticFile(relPath)` → a file path through a stack of layers, overlays first,
//! then the library root. Pure path work: nothing is read here.

use std::path::{Component, Path, PathBuf};

use oxtrope_core::{ErrorContext, PipelineError};

#[derive(Debug, Clone)]
pub struct AssetResolver {
    /// `(prefix, canonical dir)`, in the order given; the first matching prefix wins.
    overlays: Vec<(String, PathBuf)>,
    library_root: PathBuf,
}

impl AssetResolver {
    /// Canonicalizes the roots once, at startup. A missing root or an invalid overlay prefix is a
    /// configuration error (`Usage`, code 2); an `optional` library root that is missing counts as
    /// an empty folder.
    pub fn new(
        library_root: &Path,
        optional: bool,
        overlays: &[(String, PathBuf)],
    ) -> Result<Self, PipelineError> {
        // Only a path with nothing at it: a broken link is an error, since someone put it there.
        let absent = |e: std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
        let library_root = if optional && library_root.symlink_metadata().is_err_and(absent) {
            library_root.to_owned()
        } else {
            canonical_root(library_root, "public dir")?
        };
        let overlays = overlays
            .iter()
            .map(|(prefix, dir)| {
                let prefix = overlay_prefix(prefix)?;
                Ok((prefix, canonical_root(dir, "public override")?))
            })
            .collect::<Result<_, PipelineError>>()?;
        Ok(Self {
            overlays,
            library_root,
        })
    }

    pub fn library_root(&self) -> &Path {
        &self.library_root
    }

    /// `relPath` as `staticFile` passes it (segments percent-encoded): decoded, then validated,
    /// then joined to the first overlay whose prefix matches, otherwise to the library root; the
    /// path has no `.` or empty segments. An invalid path is a scene error (code 1).
    pub fn resolve(&self, rel_path: &str) -> Result<PathBuf, PipelineError> {
        let decoded = percent_decode(rel_path).ok_or_else(|| invalid(rel_path, "bad encoding"))?;
        let rel = validate(&decoded).map_err(|why| invalid(rel_path, why))?;
        // Without `.` or empty segments: one path per file for every address. (`components` drops
        // inner `.` and empty segments; a leading `.` it keeps is dropped here.)
        let rel: PathBuf = Path::new(rel)
            .components()
            .filter(|c| *c != Component::CurDir)
            .collect();
        let rel = rel.to_str().expect("a decoded UTF-8 string");
        for (prefix, dir) in &self.overlays {
            if let Some(rest) = strip_prefix(rel, prefix) {
                return Ok(if rest.is_empty() {
                    dir.clone()
                } else {
                    dir.join(rest)
                });
            }
        }
        Ok(self.library_root.join(rel))
    }
}

fn canonical_root(dir: &Path, what: &str) -> Result<PathBuf, PipelineError> {
    dir.canonicalize()
        .map_err(|e| PipelineError::usage(format!("{what} {}: {e}", dir.display())))
}

/// An overlay prefix is a relative path like `relPath` itself; stored without its trailing `/`.
fn overlay_prefix(prefix: &str) -> Result<String, PipelineError> {
    let rel = validate(prefix)
        .map_err(|why| PipelineError::usage(format!("public override prefix {prefix:?}: {why}")))?;
    let rel = rel.trim_end_matches('/');
    if rel.is_empty() {
        return Err(PipelineError::usage(format!(
            "public override prefix {prefix:?}: empty"
        )));
    }
    Ok(rel.to_owned())
}

/// `rel` under `prefix`, segment-wise: `a/b` matches `a/b` and `a/b/c`, not `a/bc`.
fn strip_prefix<'a>(rel: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = rel.strip_prefix(prefix)?;
    if rest.is_empty() {
        Some(rest)
    } else {
        rest.strip_prefix('/')
    }
}

/// Strip the leading `/`, reject absolute paths, `..` and `\0`.
fn validate(path: &str) -> Result<&str, &'static str> {
    if path.contains('\0') {
        return Err("contains \\0");
    }
    let rel = path.strip_prefix('/').unwrap_or(path);
    for component in Path::new(rel).components() {
        match component {
            Component::ParentDir => return Err("contains .."),
            Component::RootDir | Component::Prefix(_) => return Err("absolute path"),
            Component::CurDir | Component::Normal(_) => {}
        }
    }
    Ok(rel)
}

fn invalid(rel_path: &str, why: &str) -> PipelineError {
    PipelineError::Scene {
        ctx: ErrorContext::default(),
        msg: format!("asset path {rel_path:?}: {why}"),
    }
}

/// Percent-decoding (`decodeURIComponent` of each segment). `None` for a malformed escape or bytes
/// that are not UTF-8.
fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            let hex = std::str::from_utf8(hex).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    fn resolver(t: &TestDir, overlays: &[(&str, &str)]) -> AssetResolver {
        let overlays: Vec<_> = overlays
            .iter()
            .map(|(p, d)| ((*p).to_owned(), t.mkdir(d)))
            .collect();
        AssetResolver::new(&t.mkdir("library"), false, &overlays).unwrap()
    }

    fn scene_error(r: Result<PathBuf, PipelineError>) -> String {
        let e = r.unwrap_err();
        assert_eq!(e.code(), "OX_SCENE", "{e}");
        e.to_string()
    }

    #[test]
    fn joins_the_library_root_and_strips_the_leading_slash() {
        let t = TestDir::new();
        let r = resolver(&t, &[]);
        let root = t.path().canonicalize().unwrap().join("library");
        assert_eq!(r.library_root(), root);
        assert_eq!(r.resolve("tex/a.png").unwrap(), root.join("tex/a.png"));
        assert_eq!(r.resolve("/tex/a.png").unwrap(), root.join("tex/a.png"));
    }

    /// The returned path has no `.` or empty segments, so every address of a file is one path:
    /// `asset://./p.png` and `asset://p.png` are one image table entry, decoded once; an overlay
    /// prefix matches through them too.
    #[test]
    fn every_address_of_a_file_resolves_to_one_path_and_one_table_entry() {
        let t = TestDir::new();
        let r = resolver(&t, &[("experiments/foo", "renders/b")]);
        let root = r.library_root().to_owned();
        std::fs::copy(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata/rgb.png"),
            root.join("p.png"),
        )
        .unwrap();
        let plain = r.resolve("p.png").unwrap();
        for other in ["./p.png", "/./p.png", ".//p.png", "%2E/p.png"] {
            let got = r.resolve(other).unwrap();
            assert_eq!(got.as_os_str(), plain.as_os_str(), "{other}");
        }
        assert_eq!(
            r.resolve("./experiments//foo/./x.png").unwrap().as_os_str(),
            t.path()
                .canonicalize()
                .unwrap()
                .join("renders/b/x.png")
                .as_os_str()
        );
        let mut table = crate::ImageTable::default();
        let (a, _) = table.file(&r.resolve("./p.png").unwrap()).unwrap();
        let (b, _) = table.file(&r.resolve("p.png").unwrap()).unwrap();
        assert_eq!(a, b, "one entry");
    }

    #[test]
    fn rejects_absolute_paths_dotdot_and_nul() {
        let t = TestDir::new();
        let r = resolver(&t, &[]);
        assert!(scene_error(r.resolve("//etc/passwd")).contains("absolute path"));
        assert!(scene_error(r.resolve("../secret")).contains(".."));
        assert!(scene_error(r.resolve("a/../../secret")).contains(".."));
        assert!(scene_error(r.resolve("a/b\0.png")).contains("\\0"));
    }

    #[test]
    fn decodes_percent_escapes_before_validation() {
        let t = TestDir::new();
        let r = resolver(&t, &[]);
        let root = r.library_root().to_owned();
        assert_eq!(
            r.resolve("fonts/My%20Font%2B1.ttf").unwrap(),
            root.join("fonts/My Font+1.ttf")
        );
        assert_eq!(r.resolve("caf%C3%A9.png").unwrap(), root.join("café.png"));
        // Escapes cannot smuggle `..`, `/` + root or `\0` past validation.
        assert!(scene_error(r.resolve("a/%2E%2E/%2e%2e/x")).contains(".."));
        assert!(scene_error(r.resolve("%2F%2Fetc")).contains("absolute path"));
        assert!(scene_error(r.resolve("a%00.png")).contains("\\0"));
        // Malformed escapes and non-UTF-8 bytes.
        for bad in ["a%2", "a%zz", "%FF.png"] {
            assert!(
                scene_error(r.resolve(bad)).contains("bad encoding"),
                "{bad}"
            );
        }
    }

    #[test]
    fn the_first_matching_overlay_wins_otherwise_the_library() {
        let t = TestDir::new();
        let r = resolver(
            &t,
            &[
                ("experiments/foo/shots/", "renders/a"),
                ("/experiments/foo", "renders/b"),
                ("experiments/foo/shots", "renders/c"),
            ],
        );
        let base = t.path().canonicalize().unwrap();
        assert_eq!(
            r.resolve("experiments/foo/shots/1.png").unwrap(),
            base.join("renders/a/1.png")
        );
        assert_eq!(
            r.resolve("/experiments/foo/x/2.png").unwrap(),
            base.join("renders/b/x/2.png")
        );
        // Segment-wise: `experiments/foobar` is not under `experiments/foo`.
        assert_eq!(
            r.resolve("experiments/foobar/3.png").unwrap(),
            base.join("library/experiments/foobar/3.png")
        );
        assert_eq!(
            r.resolve("experiments/foo%2Fshots/4.png").unwrap(),
            base.join("renders/a/4.png")
        );
    }

    #[test]
    fn roots_are_canonicalized_once_at_startup() {
        let t = TestDir::new();
        let real = t.mkdir("real-library");
        let link = t.path().join("linked");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let r = AssetResolver::new(&link, false, &[]).unwrap();
        assert_eq!(r.library_root(), real.canonicalize().unwrap());
        assert_eq!(
            r.resolve("a.png").unwrap(),
            real.canonicalize().unwrap().join("a.png")
        );
    }

    /// An optional root that is missing: its files are missing files, named with the folder, and the
    /// overlays work.
    #[test]
    fn a_missing_optional_root_counts_as_empty() {
        let t = TestDir::new();
        let root = t.path().join("public");
        let over = t.mkdir("over");
        std::fs::write(over.join("a.txt"), "over").unwrap();
        let r = AssetResolver::new(&root, true, &[("tex".to_owned(), over)]).unwrap();
        assert_eq!(
            crate::read_file(&r.resolve("tex/a.txt").unwrap()).unwrap(),
            b"over"
        );
        let missing = crate::read_file(&r.resolve("deep/b.png").unwrap()).unwrap_err();
        assert_eq!(missing.code(), "OX_SCENE");
        let folder = format!("; the folder {} does not exist", root.display());
        assert!(missing.to_string().contains(&folder), "{missing}");
        // With the folder there, the file alone is missing.
        t.mkdir("public");
        let missing = crate::read_file(&r.resolve("b.png").unwrap()).unwrap_err();
        assert!(!missing.to_string().contains("the folder"), "{missing}");
        let link = t.path().join("linked");
        std::os::unix::fs::symlink(t.path().join("nowhere"), &link).unwrap();
        let broken = AssetResolver::new(&link, true, &[]).unwrap_err();
        assert_eq!(broken.code(), "OX_USAGE");
    }

    #[test]
    fn a_missing_root_or_a_bad_prefix_is_a_usage_error() {
        let t = TestDir::new();
        let missing = AssetResolver::new(&t.path().join("nope"), false, &[]).unwrap_err();
        assert_eq!(missing.code(), "OX_USAGE");
        let lib = t.mkdir("library");
        for prefix in ["../x", "/", "a/\0"] {
            let e =
                AssetResolver::new(&lib, false, &[(prefix.to_owned(), lib.clone())]).unwrap_err();
            assert_eq!(e.code(), "OX_USAGE", "{prefix:?}");
        }
    }
}
