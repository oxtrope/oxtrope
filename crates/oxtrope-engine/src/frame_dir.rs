//! The folder `<dir>/<frame>/` of `--dump-layers` and `--record`. Before a tool writes a frame it
//! removes the files of an earlier run, so none looks like part of the frame: only in a folder the same
//! tool made, and only files with the names it writes; whatever else is there stays. Its mark, an empty
//! hidden file, is there before the first picture, so a run that was stopped halfway counts too. A
//! folder of an earlier version has no mark; a complete one is known by its `packet.json`. Any other
//! folder that is not empty, and a symlink, is code 2 and stays as it is.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use oxtrope_core::PipelineError;
use oxtrope_core::temp::io_error;
use serde_json::Value;

/// The frame as JSON, the last file of a frame.
pub(crate) const PACKET: &str = "packet.json";

/// A tool that writes a folder per frame; `dump.rs` and `record.rs` each have theirs.
pub(crate) struct FrameTool {
    pub flag: &'static str,
    /// The file that says the tool made the folder.
    pub mark: &'static str,
    /// Every file it writes into the folder, `#` for a number. One that is missing here is an error at
    /// the write (`FrameDir::write`).
    pub files: &'static [&'static str],
    /// Whether its `packet.json` has the frame's size, which tells the two tools' files apart.
    pub sized: bool,
}

/// What is at the place of a frame's folder.
#[derive(Debug, PartialEq)]
pub(crate) enum Found {
    Missing,
    Empty,
    /// The tool made it.
    Ours,
}

/// The folder of one frame, without files of an earlier run.
pub(crate) struct FrameDir {
    path: PathBuf,
    files: &'static [&'static str],
}

impl FrameDir {
    /// Writes the new file `name`; it never opens one that is there, nor what a symlink leads to.
    pub fn write(&self, name: &str, bytes: &[u8]) -> Result<(), PipelineError> {
        if !self.files.iter().any(|form| matches(name, form)) {
            return Err(PipelineError::internal(format!(
                "{name} is not among the files a frame folder is cleared of"
            )));
        }
        let path = self.path.join(name);
        create(&path, bytes)
    }
}

fn create(path: &Path, bytes: &[u8]) -> Result<(), PipelineError> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .and_then(|mut file| file.write_all(bytes))
        .map_err(|e| io_error(path, e))
}

/// Whether `name` is `form` with a decimal number, written as Rust writes it, for each `#`.
fn matches(name: &str, form: &str) -> bool {
    let mut parts = form.split('#');
    let Some(mut rest) = parts.next().and_then(|start| name.strip_prefix(start)) else {
        return false;
    };
    for part in parts {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        let (number, after) = rest.split_at(digits);
        if number.is_empty() || (number.len() > 1 && number.starts_with('0')) {
            return false;
        }
        let Some(next) = after.strip_prefix(part) else {
            return false;
        };
        rest = next;
    }
    rest.is_empty()
}

impl FrameTool {
    /// What is at the place of `frame`'s folder; anything else than `Found` is code 2. Changes nothing.
    pub fn check(&self, dir: &Path, frame: u32) -> Result<Found, PipelineError> {
        let out = dir.join(frame.to_string());
        let io = |e| io_error(&out, e);
        let meta = match fs::symlink_metadata(&out) {
            Ok(meta) => meta,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Found::Missing),
            Err(e) => return Err(io(e)),
        };
        if meta.is_dir() {
            if is_file(&out.join(self.mark)) || self.is_packet(&out.join(PACKET), frame) {
                return Ok(Found::Ours);
            }
            if fs::read_dir(&out).map_err(io)?.next().is_none() {
                return Ok(Found::Empty);
            }
        }
        Err(PipelineError::usage(format!(
            "{flag}: {} was not made by {flag}, which replaces its files in the folder of each \
             frame; nothing in it was removed, name another folder",
            out.display(),
            flag = self.flag
        )))
    }

    /// The folder of `frame`, checked and marked, without the files of an earlier run.
    pub fn open(&self, dir: &Path, frame: u32) -> Result<FrameDir, PipelineError> {
        let found = self.check(dir, frame)?;
        self.take(dir, frame, &found)
    }

    /// `open` after its check: a folder that was missing must still be, and only one of ours loses files.
    fn take(&self, dir: &Path, frame: u32, found: &Found) -> Result<FrameDir, PipelineError> {
        let path = dir.join(frame.to_string());
        let io = |e| io_error(&path, e);
        if *found == Found::Missing {
            fs::create_dir_all(dir).map_err(|e| io_error(dir, e))?;
            fs::create_dir(&path).map_err(io)?;
        }
        let mark = path.join(self.mark);
        if *found != Found::Ours || !is_file(&mark) {
            create(&mark, b"")?;
        }
        if *found == Found::Ours {
            for entry in fs::read_dir(&path).map_err(io)? {
                let entry = entry.map_err(io)?;
                let name = entry.file_name();
                let ours = name
                    .to_str()
                    .is_some_and(|name| self.files.iter().any(|form| matches(name, form)));
                // The type of the entry itself: a symlink goes, what it leads to stays.
                if ours && !entry.file_type().map_err(io)?.is_dir() {
                    let file = entry.path();
                    fs::remove_file(&file).map_err(|e| io_error(&file, e))?;
                }
            }
        }
        Ok(FrameDir {
            path,
            files: self.files,
        })
    }

    /// Whether `path` is the `packet.json` this tool writes for `frame`.
    fn is_packet(&self, path: &Path, frame: u32) -> bool {
        let packet = is_file(path)
            .then(|| fs::read(path).ok())
            .flatten()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
        packet.is_some_and(|v| {
            v["frame"] == frame
                && v.get("width").is_some() == self.sized
                && ["shots", "groups", "layers", "stages"]
                    .iter()
                    .all(|key| v[key].is_array())
        })
    }
}

/// Whether `path` itself is a regular file.
fn is_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dump::DUMP_LAYERS;
    use crate::record::RECORD;
    use std::os::unix::fs::symlink;

    fn fresh_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ox-frame-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn files(dir: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    /// The packet of versions without the mark; only `--dump-layers` wrote the size.
    fn packet(tool: &FrameTool, frame: u32) -> String {
        let size = if tool.sized {
            r#""width": 4, "height": 2,"#
        } else {
            ""
        };
        format!(
            r#"{{ "frame": {frame}, {size} "shots": [], "groups": [], "layers": [], "stages": [] }}"#
        )
    }

    #[test]
    fn a_folder_of_the_same_tool_loses_only_its_files_also_after_a_run_that_was_stopped() {
        let dir = fresh_dir("ours");
        let out = dir.join("3");
        for tool in [&DUMP_LAYERS, &RECORD] {
            // Stopped after its first picture: the mark is there, `packet.json` is not.
            let opened = tool.open(&dir, 3).unwrap();
            opened.write("layer-0.svg", b"x").unwrap();
            assert_eq!(files(&out), [tool.mark, "layer-0.svg"]);
            // Every file it writes goes; the user's stay, also with names that are nearly its own.
            for form in tool.files.iter().filter(|form| **form != "layer-#.svg") {
                opened.write(&form.replace('#', "10"), b"x").unwrap();
            }
            let mut user = [
                "layer-07.png",
                "layer-.png",
                "layer-1.png.bak",
                "my-layer-1.png",
                "photo.jpg",
            ]
            .map(str::to_owned)
            .to_vec();
            for name in &user {
                fs::write(out.join(name), "mine").unwrap();
            }
            fs::create_dir(out.join("sub")).unwrap();
            fs::write(out.join("sub/layer-1.png"), "mine").unwrap();
            user.extend(["sub".to_owned(), tool.mark.to_owned()]);
            user.sort();
            tool.open(&dir, 3).unwrap();
            assert_eq!(files(&out), user);
            assert_eq!(files(&out.join("sub")), ["layer-1.png"]);

            // A complete frame of a version without the mark.
            fs::remove_dir_all(&out).unwrap();
            fs::create_dir(&out).unwrap();
            fs::write(out.join(PACKET), packet(tool, 3)).unwrap();
            fs::write(out.join("layer-0.svg"), "x").unwrap();
            tool.open(&dir, 3).unwrap();
            assert_eq!(files(&out), [tool.mark]);

            // An empty folder is anyone's.
            fs::remove_dir_all(&out).unwrap();
            fs::create_dir(&out).unwrap();
            tool.open(&dir, 3).unwrap();
            fs::remove_dir_all(&out).unwrap();
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn what_appears_after_the_check_is_not_removed() {
        let dir = fresh_dir("race");
        let out = dir.join("3");
        for tool in [&DUMP_LAYERS, &RECORD] {
            assert_eq!(tool.check(&dir, 3).unwrap(), Found::Missing);
            fs::create_dir(&out).unwrap();
            assert_eq!(tool.check(&dir, 3).unwrap(), Found::Empty);
            fs::write(out.join("layer-0.svg"), "mine").unwrap();
            assert_eq!(
                tool.take(&dir, 3, &Found::Missing)
                    .err()
                    .unwrap()
                    .exit_code(),
                4
            );
            assert_eq!(files(&out), ["layer-0.svg"]);
            let opened = tool.take(&dir, 3, &Found::Empty).unwrap();
            assert_eq!(
                opened.write("layer-0.svg", b"x").unwrap_err().exit_code(),
                4
            );
            assert_eq!(fs::read_to_string(out.join("layer-0.svg")).unwrap(), "mine");
            fs::remove_dir_all(&out).unwrap();
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_that_would_not_be_removed_later_is_not_written() {
        let dir = fresh_dir("unlisted");
        for tool in [&DUMP_LAYERS, &RECORD] {
            let e = tool
                .open(&dir, 3)
                .unwrap()
                .write("new.png", b"x")
                .unwrap_err();
            assert_eq!(e.exit_code(), 6, "{e}");
            assert_eq!(files(&dir.join("3")), [tool.mark]);
            fs::remove_dir_all(dir.join("3")).unwrap();
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn any_other_folder_is_usage_and_stays() {
        let dir = fresh_dir("foreign");
        let out = dir.join("3");
        for (tool, other) in [(&DUMP_LAYERS, &RECORD), (&RECORD, &DUMP_LAYERS)] {
            let foreign = [
                ("photo.jpg", "mine".to_owned()),
                (PACKET, "{}".to_owned()),
                (PACKET, "not JSON".to_owned()),
                (PACKET, packet(tool, 4)),
                (PACKET, packet(other, 3)),
                (other.mark, String::new()),
            ];
            for (name, text) in foreign {
                fs::create_dir(&out).unwrap();
                fs::write(out.join(name), &text).unwrap();
                for result in [tool.check(&dir, 3).map(drop), tool.open(&dir, 3).map(drop)] {
                    let e = result.expect_err(name);
                    assert_eq!(e.exit_code(), 2, "{e}");
                    let message = e.to_string();
                    assert!(message.contains(tool.flag), "{message}");
                    assert!(message.contains(&out.display().to_string()), "{message}");
                }
                assert_eq!(files(&out), [name]);
                assert_eq!(fs::read_to_string(out.join(name)).unwrap(), text);
                fs::remove_dir_all(&out).unwrap();
            }
            // A file in the folder's place.
            fs::write(&out, "mine").unwrap();
            assert_eq!(tool.open(&dir, 3).err().unwrap().exit_code(), 2);
            assert_eq!(fs::read_to_string(&out).unwrap(), "mine");
            fs::remove_file(&out).unwrap();
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_symlink_never_leads_out_of_the_folder() {
        let dir = fresh_dir("links");
        let (out, user) = (dir.join("3"), dir.join("user"));
        fs::create_dir(&user).unwrap();
        for tool in [&DUMP_LAYERS, &RECORD] {
            // In the folder's place, to a folder the tool made and to nothing.
            tool.open(&dir, 5)
                .unwrap()
                .write("layer-0.svg", b"x")
                .unwrap();
            for target in [dir.join("5"), dir.join("nowhere")] {
                symlink(&target, &out).unwrap();
                assert_eq!(tool.open(&dir, 3).err().unwrap().exit_code(), 2);
                fs::remove_file(&out).unwrap();
            }
            assert_eq!(files(&dir.join("5")), [tool.mark, "layer-0.svg"]);
            fs::remove_dir_all(dir.join("5")).unwrap();

            // In the place of its files: the links go, their targets stay.
            fs::write(user.join("photo.png"), "mine").unwrap();
            tool.open(&dir, 3).unwrap();
            symlink(user.join("photo.png"), out.join("layer-0.svg")).unwrap();
            symlink(&user, out.join("layer-1.svg")).unwrap();
            let opened = tool.open(&dir, 3).unwrap();
            assert_eq!(files(&out), [tool.mark]);
            // One that comes after that is not written through.
            symlink(user.join("photo.png"), out.join("layer-0.svg")).unwrap();
            assert_eq!(
                opened.write("layer-0.svg", b"x").unwrap_err().exit_code(),
                4
            );
            // The mark and the packet as links are not this tool's.
            for name in [tool.mark, PACKET] {
                fs::remove_dir_all(&out).unwrap();
                fs::create_dir(&out).unwrap();
                fs::write(user.join("packet"), packet(tool, 3)).unwrap();
                symlink(user.join("packet"), out.join(name)).unwrap();
                assert_eq!(tool.open(&dir, 3).err().unwrap().exit_code(), 2);
            }
            assert_eq!(fs::read_to_string(user.join("photo.png")).unwrap(), "mine");
            fs::remove_dir_all(&out).unwrap();
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}
