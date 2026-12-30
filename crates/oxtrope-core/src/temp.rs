//! The one temporary-file helper of the engine, used by the sinks (`oxtrope-encode`) and the named
//! file stores (`oxtrope-assets`): the data goes to
//! `<dir>/.oxtrope-tmp/<stem>.<pid>.<n>.tmp.<ext>` while `<stem>.<pid>.<n>.lock` in that directory
//! is held with `flock(LOCK_EX)`; after success `rename` to the target, on error both files are
//! removed. The names are those of `writeOutput` in `@oxtrope/runtime`
//! (`packages/runtime/src/node/outputs.ts`).

use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::PipelineError;

/// The directory of temporary files next to the outputs; `writeOutput` uses the same.
pub const TMP_DIR: &str = ".oxtrope-tmp";

/// `<n>` of the names: unique within the process.
static NEXT: AtomicU64 = AtomicU64::new(0);

/// How many times a writer takes a new `<n>` when another process removed the empty directory before
/// the lock file was in it, or start-up cleanup removed the lock file between `open` and `flock`; also
/// how many times it makes the directory. Only a lost race takes another attempt, so the count is
/// a bound on a lasting failure, not a cost: under load, a process that removes the directory every
/// millisecond won up to 53 races in a row against `writeOutput`'s `mkdir` and `open`.
const LOCK_ATTEMPTS: u32 = 100;

/// An I/O error on `path` (code 4).
pub fn io_error(path: &Path, source: io::Error) -> PipelineError {
    PipelineError::Io {
        path: path.to_path_buf(),
        source,
    }
}

/// The temporary file of one target and its held lock (`TempFileGuard`). Dropped without
/// [`TempFileGuard::commit`], it removes the data file, then the lock file; the lock file goes last, so
/// a data file never outlives its lock.
#[derive(Debug)]
pub struct TempFileGuard {
    target: PathBuf,
    tmp_path: PathBuf,
    lock_path: PathBuf,
    lock: Option<File>,
    committed: bool,
}

impl TempFileGuard {
    /// Creates `<dir>/.oxtrope-tmp/` if needed, then the lock file (`O_CLOEXEC`, `std`'s
    /// default) and takes its `flock`, before any data file exists. The data file is not created
    /// here: [`TempFileGuard::tmp_path`] names it, and a writer that creates its file itself
    /// (`AVAssetWriter`) gets a path that does not exist yet.
    pub fn new(target: &Path) -> Result<Self, PipelineError> {
        let name = target.file_name().and_then(|n| n.to_str()).ok_or_else(|| {
            PipelineError::internal(format!("temp file for {}", target.display()))
        })?;
        let (stem, ext) = split_name(name);
        let tmp_dir = target.parent().unwrap_or(Path::new("")).join(TMP_DIR);
        ensure_tmp_dir(&tmp_dir)?;
        for _ in 0..LOCK_ATTEMPTS {
            let base = format!(
                "{stem}.{}.{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            let lock_path = tmp_dir.join(format!("{base}.lock"));
            let lock = match OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&lock_path)
            {
                Ok(lock) => lock,
                // Another process removed the empty temporary directory in between
                // (`remove_dir_if_empty`): macOS APFS can return either `ENOENT` or `EINVAL` when
                // `open(O_CREAT)` races with `rmdir` on the parent directory.
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::InvalidInput
                    ) =>
                {
                    ensure_tmp_dir(&tmp_dir)?;
                    continue;
                }
                Err(e) => return Err(io_error(&lock_path, e)),
            };
            // Start-up cleanup of another process may have taken the lock between `open` and
            // `flock` and removed the file: then this lock guards nothing, so take a new name.
            match lock.lock().and_then(|()| still_linked(&lock_path, &lock)) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(e) => {
                    drop(lock);
                    let _ = fs::remove_file(&lock_path);
                    return Err(io_error(&lock_path, e));
                }
            }
            return Ok(Self {
                target: target.to_path_buf(),
                tmp_path: tmp_dir.join(format!("{base}.tmp.{ext}")),
                lock_path,
                lock: Some(lock),
                committed: false,
            });
        }
        Err(io_error(
            &tmp_dir,
            io::Error::other(format!(
                "no lock file after {LOCK_ATTEMPTS} attempts: removed by another process each time"
            )),
        ))
    }

    /// The data file: `<dir>/.oxtrope-tmp/<stem>.<pid>.<n>.tmp.<ext>`.
    pub fn tmp_path(&self) -> &Path {
        &self.tmp_path
    }

    /// Creates the data file (it must not exist).
    pub fn create(&self) -> Result<File, PipelineError> {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&self.tmp_path)
            .map_err(|e| io_error(&self.tmp_path, e))
    }

    /// `rename` of the data file to the target (atomic: the same file system), then the lock file
    /// is removed and released. The caller has written and `fsync`ed the data.
    pub fn commit(mut self) -> Result<(), PipelineError> {
        fs::rename(&self.tmp_path, &self.target).map_err(|e| io_error(&self.target, e))?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.tmp_path);
        }
        let _ = fs::remove_file(&self.lock_path);
        drop(self.lock.take());
    }
}

/// Writes `target` atomically: `write` fills the data file, which is `fsync`ed and renamed over
/// `target`; until the `rename` the target is untouched, and on any error the temporary files are
/// removed. Returns the bytes of the file.
pub fn write_atomic(
    target: &Path,
    write: impl FnOnce(&mut File) -> Result<(), PipelineError>,
) -> Result<u64, PipelineError> {
    let guard = TempFileGuard::new(target)?;
    let mut file = guard.create()?;
    write(&mut file)?;
    let tmp = guard.tmp_path();
    file.sync_all().map_err(|e| io_error(tmp, e))?;
    let bytes = file.metadata().map_err(|e| io_error(tmp, e))?.len();
    drop(file);
    guard.commit()?;
    Ok(bytes)
}

/// Process start: in `<dir>/.oxtrope-tmp/`, removes `<base>.tmp.*` and `<base>.lock` for every
/// `<base>.lock` whose `flock` can be taken; a writer that still runs holds its lock. A
/// temporary file without a lock file (e.g. one of `writeOutput`, which has no `flock` and
/// cleans up by pid) is left alone. Then removes the directory if it is empty.
pub fn remove_abandoned(dir: &Path) -> Result<(), PipelineError> {
    remove_abandoned_files(dir)?;
    remove_dir_if_empty(dir);
    Ok(())
}

/// [`remove_abandoned`] without removing the empty directory: for a store, which keeps it.
pub fn remove_abandoned_files(dir: &Path) -> Result<(), PipelineError> {
    let tmp = dir.join(TMP_DIR);
    let names: Vec<String> = match fs::read_dir(&tmp) {
        Ok(entries) => entries
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .collect(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(io_error(&tmp, e)),
    };
    for lock_name in &names {
        let Some(base) = lock_name.strip_suffix(".lock").filter(|b| is_sink_base(b)) else {
            continue;
        };
        let lock_path = tmp.join(lock_name);
        let Ok(lock) = File::open(&lock_path) else {
            continue;
        };
        if lock.try_lock().is_err() {
            continue;
        }
        // `<base>.tmp.<ext>` exactly: `<ext>` has no `.`, so the data file of a live writer whose
        // stem contains `.tmp.` (`<base>.tmp.<pid>.<n>.tmp.<ext>`) does not match.
        let data_prefix = format!("{base}.tmp.");
        let ours = |n: &&String| {
            n.strip_prefix(&data_prefix)
                .is_some_and(|ext| !ext.is_empty() && !ext.contains('.'))
        };
        for data in names.iter().filter(ours) {
            remove_if_present(&tmp.join(data))?;
        }
        remove_if_present(&lock_path)?;
    }
    Ok(())
}

/// Creates `tmp_dir`. `std::fs::create_dir_all` fails with `AlreadyExists` when `mkdir` found the
/// directory and another process removed it (empty, `remove_dir_if_empty`) before `std` looked
/// at it. By now a third one may have made it again: a directory there is what was asked for, none is
/// one more attempt, and only something else in its place is an error.
fn ensure_tmp_dir(tmp_dir: &Path) -> Result<(), PipelineError> {
    for _ in 0..LOCK_ATTEMPTS {
        match fs::create_dir_all(tmp_dir) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => match fs::metadata(tmp_dir) {
                Ok(m) if m.is_dir() => return Ok(()),
                Ok(_) => return Err(io_error(tmp_dir, e)),
                Err(gone) if gone.kind() == io::ErrorKind::NotFound => {
                    // A link to nothing is there to stay, unlike a directory removed meanwhile.
                    if fs::symlink_metadata(tmp_dir).is_ok_and(|m| m.is_symlink()) {
                        return Err(io_error(tmp_dir, e));
                    }
                }
                Err(other) => return Err(io_error(tmp_dir, other)),
            },
            Err(e) => return Err(io_error(tmp_dir, e)),
        }
    }
    Err(io_error(
        tmp_dir,
        io::Error::other(format!(
            "not created in {LOCK_ATTEMPTS} attempts: removed by another process each time"
        )),
    ))
}

/// Removes `<dir>/.oxtrope-tmp/` once it is empty (another writer may still use it).
pub fn remove_dir_if_empty(dir: &Path) {
    let _ = fs::remove_dir(dir.join(TMP_DIR));
}

/// `<stem>` and `<ext>` of a file name as `writeOutput` splits it: at the last `.` when both sides
/// are non-empty, otherwise the whole name and `bin`.
fn split_name(name: &str) -> (&str, &str) {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem, ext),
        _ => (name, "bin"),
    }
}

/// Whether `base` is `<stem>.<pid>.<n>`, the base of a sink's lock file. A temporary file of
/// `writeOutput` whose extension is `lock` (`<stem>.<pid>.<n>.tmp.lock`) has the base
/// `<stem>.<pid>.<n>.tmp`, so it is not taken for a lock.
fn is_sink_base(base: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let mut parts = base.rsplitn(3, '.');
    matches!(
        (parts.next(), parts.next(), parts.next()),
        (Some(n), Some(pid), Some(stem)) if digits(n) && digits(pid) && !stem.is_empty()
    )
}

/// Whether `name` has the form of a file in the directory of temporary files: a lock file or a data
/// file.
pub fn is_temp_name(name: &str) -> bool {
    let base = name.strip_suffix(".lock").or_else(|| {
        let (base, ext) = name.rsplit_once(".tmp.")?;
        (!ext.is_empty() && !ext.contains('.')).then_some(base)
    });
    base.is_some_and(is_sink_base)
}

/// Whether `path` still names the file `file` is open on.
pub fn still_linked(path: &Path, file: &File) -> io::Result<bool> {
    let open = file.metadata()?;
    match fs::metadata(path) {
        Ok(named) => Ok(named.dev() == open.dev() && named.ino() == open.ino()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn remove_if_present(path: &Path) -> Result<(), PipelineError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_error(path, e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// A fresh empty directory under the system temporary directory.
    fn fresh_dir(name: &str) -> PathBuf {
        static N: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "ox-temp-{name}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn tmp_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = match fs::read_dir(dir.join(TMP_DIR)) {
            Ok(entries) => entries
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect(),
            Err(_) => vec![],
        };
        names.sort();
        names
    }

    #[test]
    fn names_carry_the_pid_and_write_output() {
        let dir = fresh_dir("names");
        let guard = TempFileGuard::new(&dir.join("shot.0001.png")).unwrap();
        let pid = std::process::id();
        let name = guard.tmp_path().file_name().unwrap().to_str().unwrap();
        let (base, ext) = name.split_once(".tmp.").unwrap();
        assert_eq!(ext, "png");
        let n = base
            .strip_prefix(&format!("shot.0001.{pid}."))
            .unwrap_or_else(|| panic!("{name}"));
        assert!(n.bytes().all(|b| b.is_ascii_digit()), "{name}");
        assert_eq!(guard.tmp_path().parent().unwrap(), dir.join(TMP_DIR));
        // The lock file exists before the data file, which the guard does not create.
        assert_eq!(tmp_names(&dir), [format!("{base}.lock")]);
        drop(guard);
        assert_eq!(split_name("noext"), ("noext", "bin"));
        assert_eq!(split_name(".hidden"), (".hidden", "bin"));
        assert_eq!(split_name("a."), ("a.", "bin"));
        fs::remove_dir_all(&dir).unwrap();
    }

    // The target is untouched until the `rename`, and the lock is held for the whole write.
    #[test]
    fn the_target_is_untouched_until_the_rename() {
        let dir = fresh_dir("atomic");
        let target = dir.join("still.png");
        fs::write(&target, b"old").unwrap();
        let bytes = write_atomic(&target, |file| {
            file.write_all(b"new data").unwrap();
            assert_eq!(fs::read(&target).unwrap(), b"old");
            let names = tmp_names(&dir);
            let lock = names.iter().find(|n| n.ends_with(".lock")).unwrap();
            let data = names.iter().find(|n| n.contains(".tmp.")).unwrap();
            assert_eq!(fs::read(dir.join(TMP_DIR).join(data)).unwrap(), b"new data");
            // `flock` is per open file: another open of the lock file cannot take it.
            let other = File::open(dir.join(TMP_DIR).join(lock)).unwrap();
            assert!(other.try_lock().is_err(), "the lock is held while writing");
            Ok(())
        })
        .unwrap();
        assert_eq!(bytes, 8);
        assert_eq!(fs::read(&target).unwrap(), b"new data");
        assert_eq!(tmp_names(&dir), Vec::<String>::new());
        fs::remove_dir_all(&dir).unwrap();
    }

    // `TempFileGuard` deletes both files on error; the target keeps its old content.
    #[test]
    fn an_error_while_writing_removes_both_files() {
        let dir = fresh_dir("write-error");
        let target = dir.join("still.png");
        fs::write(&target, b"old").unwrap();
        let e = write_atomic(&target, |file| {
            file.write_all(b"partial").unwrap();
            Err(PipelineError::usage("stop"))
        })
        .unwrap_err();
        assert_eq!(e.code(), "OX_USAGE");
        assert_eq!(fs::read(&target).unwrap(), b"old");
        assert_eq!(tmp_names(&dir), Vec::<String>::new());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_failed_rename_is_code_4_and_removes_both_files() {
        let dir = fresh_dir("rename-error");
        // A non-empty directory where the file should go: `rename` fails.
        let target = dir.join("still.png");
        fs::create_dir_all(target.join("inside")).unwrap();
        let e = write_atomic(&target, |file| {
            file.write_all(b"data").map_err(|e| io_error(&target, e))
        })
        .unwrap_err();
        assert_eq!((e.code(), e.exit_code()), ("OX_IO", 4), "{e}");
        assert!(target.join("inside").is_dir());
        assert_eq!(tmp_names(&dir), Vec::<String>::new());
        fs::remove_dir_all(&dir).unwrap();
    }

    // Process start deletes only those files whose `.lock` can be taken.
    #[test]
    fn start_up_cleanup_removes_only_files_whose_lock_can_be_taken() {
        let dir = fresh_dir("cleanup");
        let tmp = dir.join(TMP_DIR);
        fs::create_dir_all(&tmp).unwrap();
        let write = |name: &str| fs::write(tmp.join(name), b"x").unwrap();
        // Abandoned: a lock nobody holds, its data file, and a lock left without data.
        write("dead.111.0.lock");
        write("dead.111.0.tmp.png");
        write("bare.111.1.lock");
        // A live writer: its lock is held (on another open file, as another process would).
        write("live.222.0.lock");
        write("live.222.0.tmp.png");
        let held = File::open(tmp.join("live.222.0.lock")).unwrap();
        held.lock().unwrap();
        // A live writer whose stem holds `.tmp.` must not match the abandoned `dead.111.0`.
        write("dead.111.0.tmp.333.0.tmp.png");
        write("dead.111.0.tmp.333.0.lock");
        let held_too = File::open(tmp.join("dead.111.0.tmp.333.0.lock")).unwrap();
        held_too.lock().unwrap();
        // No lock file (`writeOutput` of `@oxtrope/runtime`), and an unrelated file.
        write("scene.444.0.tmp.glb");
        write("unrelated");
        // A `writeOutput` file whose extension is `lock` is not a sink's lock file.
        write("notes.555.0.tmp.lock");

        remove_abandoned(&dir).unwrap();
        let mut kept = vec![
            "live.222.0.lock",
            "live.222.0.tmp.png",
            "dead.111.0.tmp.333.0.tmp.png",
            "dead.111.0.tmp.333.0.lock",
            "scene.444.0.tmp.glb",
            "unrelated",
            "notes.555.0.tmp.lock",
        ];
        kept.sort_unstable();
        assert_eq!(tmp_names(&dir), kept);

        // Once the writers are gone, their files go too; the rest stays, so the directory too.
        drop((held, held_too));
        remove_abandoned(&dir).unwrap();
        assert_eq!(
            tmp_names(&dir),
            ["notes.555.0.tmp.lock", "scene.444.0.tmp.glb", "unrelated"]
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn start_up_cleanup_removes_the_empty_directory_and_tolerates_none() {
        let dir = fresh_dir("cleanup-empty");
        remove_abandoned(&dir).unwrap();
        fs::create_dir_all(dir.join(TMP_DIR)).unwrap();
        fs::write(dir.join(TMP_DIR).join("a.1.0.lock"), b"").unwrap();
        remove_abandoned(&dir).unwrap();
        assert!(!dir.join(TMP_DIR).exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_stem_pid_n_is_a_sink_lock_base() {
        for base in ["still.12.0", "a.b.12.345", "a.tmp.1.2"] {
            assert!(is_sink_base(base), "{base}");
        }
        for base in [
            "notes.555.0.tmp",
            "x.1",
            "1.2",
            ".1.2",
            "x.a.2",
            "x.1.",
            "x",
        ] {
            assert!(!is_sink_base(base), "{base}");
        }
    }

    // The writer's side of the race with another process's cleanup: a lock file removed between
    // `open` and `flock` is not used.
    #[test]
    fn an_unlinked_lock_file_is_not_linked() {
        let dir = fresh_dir("linked");
        let path = dir.join("a.lock");
        let file = File::create(&path).unwrap();
        assert!(still_linked(&path, &file).unwrap());
        fs::remove_file(&path).unwrap();
        assert!(!still_linked(&path, &file).unwrap());
        File::create(&path).unwrap();
        assert!(
            !still_linked(&path, &file).unwrap(),
            "a new file of the same name"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    /// `ensure_tmp_dir` while other threads remove the empty directory and make it again.
    #[test]
    fn ensure_tmp_dir_holds_against_removal_and_creation() {
        let dir = fresh_dir("ensure");
        let tmp = dir.join(TMP_DIR);
        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    for _ in 0..500 {
                        ensure_tmp_dir(&tmp).unwrap();
                        remove_dir_if_empty(&dir);
                    }
                });
            }
        });
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_file_or_a_dangling_link_in_place_of_the_temporary_directory_is_code_4() {
        let dir = fresh_dir("tmp-file");
        let tmp = dir.join(TMP_DIR);
        let refused = || {
            let e = TempFileGuard::new(&dir.join("still.png")).unwrap_err();
            assert_eq!((e.code(), e.exit_code()), ("OX_IO", 4), "{e}");
            let PipelineError::Io { path, source } = e else {
                panic!("{e}")
            };
            assert_eq!(
                (path, source.kind()),
                (tmp.clone(), io::ErrorKind::AlreadyExists)
            );
        };
        fs::write(&tmp, b"x").unwrap();
        refused();
        assert_eq!(fs::read(&tmp).unwrap(), b"x");
        fs::remove_file(&tmp).unwrap();
        std::os::unix::fs::symlink(dir.join("nowhere"), &tmp).unwrap();
        refused();
        assert!(tmp.is_symlink() && !dir.join("nowhere").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn parallel_writers_and_cleanup_do_not_race_on_tmp_dir() {
        let dir = fresh_dir("parallel-tmp");
        std::thread::scope(|s| {
            for t in 0..8usize {
                let dir = &dir;
                s.spawn(move || {
                    for i in 0..40usize {
                        let target = dir.join(format!("out-{t}-{i}.png"));
                        remove_abandoned(dir).unwrap();
                        write_atomic(&target, |f| {
                            f.write_all(b"png-bytes").map_err(|e| io_error(&target, e))
                        })
                        .unwrap();
                        remove_dir_if_empty(dir);
                    }
                });
            }
        });
        assert!(!dir.join(TMP_DIR).exists());
        fs::remove_dir_all(&dir).unwrap();
    }
}
