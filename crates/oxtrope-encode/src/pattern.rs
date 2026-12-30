//! The output path of an image sink: a single file or the `{frame}` pattern.

use std::path::{Path, PathBuf};

use oxtrope_core::PipelineError;

/// The widest zero padding `{frame:0N}` takes: the digits of `u32::MAX`.
const MAX_PAD: usize = 10;

/// A parsed `<out>` of an image sink.
///
/// At most one `{frame}` or `{frame:0N}` (`N` = 1–10, zero padding to `N` digits; a wider number is
/// not cut), only in the file name; no other `{` or `}` anywhere in the path; the file name ends
/// with `.png` (any case, PNG only) after a non-empty stem. Anything else is `OX_USAGE` (code 2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutputPattern {
    /// No `{frame}`: one file.
    Single(PathBuf),
    /// `<dir>/<prefix>{frame:0<pad>}<suffix>`; `pad` 0 = `{frame}`.
    Frames {
        dir: PathBuf,
        prefix: String,
        pad: usize,
        suffix: String,
    },
}

impl OutputPattern {
    pub fn parse(path: &Path) -> Result<Self, PipelineError> {
        let refuse =
            |why: &str| PipelineError::usage(format!("output path {}: {why}", path.display()));
        let name = path
            .file_name()
            .ok_or_else(|| refuse("no file name"))?
            .to_str()
            .ok_or_else(|| refuse("the file name is not UTF-8"))?;
        let dir = path.parent().unwrap_or(Path::new(""));
        if dir.to_string_lossy().contains(['{', '}']) {
            return Err(refuse("`{frame}` and braces go only in the file name"));
        }
        let lower = name.to_ascii_lowercase();
        if !lower.ends_with(".png") || name.len() == ".png".len() {
            return Err(refuse("the file name must be <name>.png (PNG only)"));
        }
        let Some(open) = name.find('{') else {
            if name.contains('}') {
                return Err(refuse("a `}` without `{frame`"));
            }
            return Ok(Self::Single(path.to_path_buf()));
        };
        let (prefix, rest) = name.split_at(open);
        let close = rest.find('}').ok_or_else(|| refuse("a `{` without `}`"))?;
        let (token, suffix) = (&rest[1..close], &rest[close + 1..]);
        if prefix.contains('}') || suffix.contains(['{', '}']) {
            return Err(refuse("more than one `{frame}`, or a stray brace"));
        }
        let pad = match token.strip_prefix("frame") {
            Some("") => 0,
            Some(spec) => parse_pad(spec).ok_or_else(|| {
                refuse("the padding is `{frame:0N}` with N from 1 to 10, e.g. `{frame:04}`")
            })?,
            None => return Err(refuse("the only placeholder is `{frame}` or `{frame:0N}`")),
        };
        Ok(Self::Frames {
            dir: dir.to_path_buf(),
            prefix: prefix.to_owned(),
            pad,
            suffix: suffix.to_owned(),
        })
    }

    /// The file of frame `frame_idx`, which replaces `{frame}`.
    pub fn path_for(&self, frame_idx: u32) -> PathBuf {
        match self {
            Self::Single(path) => path.clone(),
            Self::Frames {
                dir,
                prefix,
                pad,
                suffix,
            } => dir.join(format!("{prefix}{frame_idx:0pad$}{suffix}")),
        }
    }

    /// The directory of every file: its temporary files go to `<dir>/.oxtrope-tmp/`.
    pub fn dir(&self) -> &Path {
        match self {
            Self::Single(path) => path.parent().unwrap_or(Path::new("")),
            Self::Frames { dir, .. } => dir,
        }
    }

    pub fn is_single(&self) -> bool {
        matches!(self, Self::Single(_))
    }
}

/// `:0N` with `N` a decimal from 1 to [`MAX_PAD`] without a leading zero.
fn parse_pad(spec: &str) -> Option<usize> {
    let digits = spec.strip_prefix(":0")?;
    if digits.is_empty()
        || digits.len() > 2
        || digits.starts_with('0')
        || !digits.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let pad: usize = digits.parse().ok()?;
    (pad <= MAX_PAD).then_some(pad)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(s: &str) -> Result<OutputPattern, PipelineError> {
        OutputPattern::parse(Path::new(s))
    }

    // Without `{frame}`: one file for every frame.
    #[test]
    fn no_pattern_is_a_single_file() {
        for s in ["out/still.png", "still.png", "/abs/dir/a.b.PNG"] {
            let p = parse(s).unwrap();
            assert!(p.is_single(), "{s}");
            assert_eq!(p.path_for(0), Path::new(s));
            assert_eq!(p.path_for(77), Path::new(s));
        }
        assert_eq!(parse("out/still.png").unwrap().dir(), Path::new("out"));
        assert_eq!(parse("still.png").unwrap().dir(), Path::new(""));
    }

    #[test]
    fn frame_is_substituted_without_padding() {
        let p = parse("out/f{frame}.png").unwrap();
        assert!(!p.is_single());
        assert_eq!(p.dir(), Path::new("out"));
        assert_eq!(p.path_for(0), Path::new("out/f0.png"));
        assert_eq!(p.path_for(12), Path::new("out/f12.png"));
        assert_eq!(
            parse("{frame}.png").unwrap().path_for(4_294_967_295),
            Path::new("4294967295.png")
        );
    }

    #[test]
    fn frame_is_zero_padded_and_never_cut() {
        let p = parse("out/shot-{frame:04}-x.png").unwrap();
        assert_eq!(p.path_for(7), Path::new("out/shot-0007-x.png"));
        assert_eq!(p.path_for(1234), Path::new("out/shot-1234-x.png"));
        assert_eq!(p.path_for(12345), Path::new("out/shot-12345-x.png"));
        assert_eq!(
            parse("{frame:01}.png").unwrap().path_for(3),
            Path::new("3.png")
        );
        assert_eq!(
            parse("{frame:010}.png").unwrap().path_for(42),
            Path::new("0000000042.png")
        );
    }

    #[test]
    fn invalid_patterns_are_usage_errors() {
        for s in [
            "f{frame:4}.png",
            "f{frame:}.png",
            "f{frame:00}.png",
            "f{frame:004}.png",
            "f{frame:011}.png",
            "f{frame:0x}.png",
            "f{frames}.png",
            "f{Frame}.png",
            "f{}.png",
            "f{frame.png",
            "f}.png",
            "f{frame}}.png",
            "f{frame}{frame}.png",
            "{frame}/f.png",
            "dir{x}/f.png",
            "f{frame}.jpg",
            "f.png{frame}",
            "f",
            ".png",
            "out/",
            "",
        ] {
            let e = parse(s).unwrap_err();
            assert_eq!((e.code(), e.exit_code()), ("OX_USAGE", 2), "{s:?}: {e}");
        }
    }
}
