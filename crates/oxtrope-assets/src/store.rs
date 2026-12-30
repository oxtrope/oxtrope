//! Named file stores: a directory of immutable files read through a private `mmap` and written
//! through `writev` to a temporary file and an atomic `rename`. The store does not know the data
//! format.
//!
//! `<dir>` is the store's own folder: any file in it that is not hidden counts as an entry, and prune
//! removes it. Whoever opens a store on a folder a user named gives it a subfolder.
//!
//! Layout of `<dir>`: one file per key; `.lock` (the `flock` of prune and startup cleanup);
//! `.oxtrope-tmp/` with `<stem>.<pid>.<n>.tmp.<ext>` and its `<stem>.<pid>.<n>.lock` (written
//! through `oxtrope_core::temp`, the engine's one temporary-file helper).

use std::fs::{self, File, OpenOptions};
use std::io::{self, IoSlice, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use oxtrope_core::temp::{
    TempFileGuard, io_error, is_temp_name, remove_abandoned_files, still_linked,
};
use oxtrope_core::{ErrorContext, PipelineError};

use crate::macos::mmap::{MmapMapping, read_ahead};

/// The directory of temporary files: `rename` from it stays on one file system, and nothing that
/// lists `<dir>` sees unfinished files.
pub use oxtrope_core::temp::TMP_DIR;
/// The `flock` of prune and startup cleanup.
pub const LOCK_FILE: &str = ".lock";

/// How many times `open` makes its folder again when `remove_unused_store` took it in between. The folder
/// counts as used from the first open that wins, so a second lost race in a row is already unlikely.
const OPEN_ATTEMPTS: u32 = 10;
/// What `mkdir` and `open` give when the folder goes in between (APFS: `EINVAL` too; `AlreadyExists` from
/// `create_dir_all`, which looks again at a folder `mkdir` found). A lasting cause is an error after the
/// last attempt.
const REMOVED: [io::ErrorKind; 3] = [
    io::ErrorKind::NotFound,
    io::ErrorKind::InvalidInput,
    io::ErrorKind::AlreadyExists,
];

/// The name, folder and size of a store. `FileStore::open` needs a `dir` that holds nothing else.
#[derive(Debug, Clone)]
pub struct StoreConfig {
    pub name: String,
    pub dir: PathBuf,
    pub max_bytes: u64,
}

/// What `get` finds for a key.
#[derive(Debug)]
pub enum StoreData {
    /// A file of length 0: no `mmap` (it would fail with `EINVAL`).
    Empty,
    Mapped(MmapMapping),
}

#[derive(Debug)]
pub struct FileStore {
    name: String,
    dir: PathBuf,
    max_bytes: u64,
}

impl FileStore {
    /// Creates the directory if needed and canonicalizes it, removes the temporary files whose
    /// `.lock` can be taken and prunes to `max_bytes`. A symlink at the directory or at its temporary
    /// one is a `Usage` error before anything is made or removed: behind it are files of someone else.
    pub fn open(cfg: &StoreConfig) -> Result<Self, PipelineError> {
        let tmp = cfg.dir.join(TMP_DIR);
        refuse_symlink(&cfg.name, &cfg.dir)?;
        refuse_symlink(&cfg.name, &tmp)?;
        let (store, lock) = Self::make(cfg, &tmp)?;
        // Startup: under the store lock, the temporary files whose `.lock` can be taken go; a writer
        // that still runs holds its lock.
        remove_abandoned_files(&store.dir)?;
        drop(lock);
        store.prune()?;
        Ok(store)
    }

    /// The folder of the store and its lock, held, with the lock file marked as used now
    /// (`remove_unused_store`).
    fn make(cfg: &StoreConfig, tmp: &Path) -> Result<(Self, File), PipelineError> {
        let mut attempt = 1;
        loop {
            match Self::try_make(cfg, tmp) {
                Err(PipelineError::Io { source, .. })
                    if attempt < OPEN_ATTEMPTS && REMOVED.contains(&source.kind()) =>
                {
                    attempt += 1;
                }
                made => return made,
            }
        }
    }

    /// One attempt of `make`: one of `REMOVED` when the folder went in between.
    fn try_make(cfg: &StoreConfig, tmp: &Path) -> Result<(Self, File), PipelineError> {
        fs::create_dir_all(tmp).map_err(|e| io_error(&cfg.dir, e))?;
        let dir = cfg.dir.canonicalize().map_err(|e| io_error(&cfg.dir, e))?;
        let store = Self {
            name: cfg.name.clone(),
            dir,
            max_bytes: cfg.max_bytes,
        };
        let lock = store.lock_dir(Lock::Exclusive)?;
        let path = store.dir.join(LOCK_FILE);
        if !still_linked(&path, &lock).map_err(|e| io_error(&path, e))? {
            return Err(io_error(&path, io::ErrorKind::NotFound.into()));
        }
        // Only an age: a store whose lock file cannot be marked still works.
        let _ = lock.set_modified(SystemTime::now());
        Ok((store, lock))
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// `store(name).get`: `None` without a file; the size comes from `fstat` of the open descriptor
    /// (no TOCTOU). A read sets the file's `mtime`, the prune order.
    pub fn get(&self, key: &str) -> Result<Option<StoreData>, PipelineError> {
        let path = self.path_of(key)?;
        let file = match File::open(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(io_error(&path, e)),
        };
        let len = file.metadata().map_err(|e| io_error(&path, e))?.len();
        // The prune order only; a store on a read-only volume still reads.
        let _ = file.set_modified(SystemTime::now());
        if len == 0 {
            return Ok(Some(StoreData::Empty));
        }
        let len = usize::try_from(len).map_err(|_| {
            io_error(
                &path,
                io::Error::new(io::ErrorKind::FileTooLarge, "larger than the address space"),
            )
        })?;
        let mapping = MmapMapping::map_private(&file, len).map_err(|e| io_error(&path, e))?;
        read_ahead(&file, len);
        Ok(Some(StoreData::Mapped(mapping)))
    }

    /// The bytes of a key copied into memory, `None` without a file: for small values read whole (ANGLE's
    /// program cache). A read sets the file's `mtime`, the prune order, as `get` does.
    pub fn read(&self, key: &str) -> Result<Option<Vec<u8>>, PipelineError> {
        let path = self.path_of(key)?;
        let mut file = match File::open(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(io_error(&path, e)),
        };
        let _ = file.set_modified(SystemTime::now());
        let mut bytes = Vec::new();
        io::Read::read_to_end(&mut file, &mut bytes).map_err(|e| io_error(&path, e))?;
        Ok(Some(bytes))
    }

    /// `store(name).put`: `writev` of `parts` to a temporary file, at most `WRITEV_MAX` bytes a call, then `rename` over
    /// `<dir>/<key>`. A file never changes in place: a mapping of the old file keeps its inode. Parts over `max_bytes` in total
    /// are a `Usage` error before any write: no prune could keep such a file.
    pub fn put(&self, key: &str, parts: &[&[u8]]) -> Result<(), PipelineError> {
        let target = self.path_of(key)?;
        let size = parts
            .iter()
            .fold(0u64, |sum, p| sum.saturating_add(p.len() as u64));
        if size > self.max_bytes {
            return Err(PipelineError::usage(format!(
                "store {:?}: put of key {key:?} is {size} bytes, over maxBytes {} \
                 (raise maxBytes of the store in oxtrope.config.json)",
                self.name, self.max_bytes
            )));
        }
        let temp = self.create_temp(&target)?;
        let mut file = temp.create()?;
        write_all_vectored(&mut file, parts, WRITEV_MAX)
            .map_err(|e| io_error(temp.tmp_path(), e))?;
        drop(file);
        {
            // Shared with other writers, exclusive against prune: another process's prune cannot
            // run between this `rename` and the prune below that sees the new file.
            let _dir = self.lock_dir(Lock::Shared)?;
            temp.commit()?;
        }
        self.prune_keeping(Some(key))
    }

    /// Keeps the newest files (by `mtime`) whose sizes sum to at most `max_bytes`, under the
    /// store's `flock`. Mapped files stay readable: `unlink` keeps the inode.
    pub fn prune(&self) -> Result<(), PipelineError> {
        self.prune_keeping(None)
    }

    /// `prune`, with `keep` (the file just written) counted first whatever its `mtime`, so it is
    /// never removed and a `put` never empties the store (`put` checked its size).
    fn prune_keeping(&self, keep: Option<&str>) -> Result<(), PipelineError> {
        let _lock = self.lock_dir(Lock::Exclusive)?;
        let mut files = Vec::new();
        for entry in fs::read_dir(&self.dir).map_err(|e| io_error(&self.dir, e))? {
            let entry = entry.map_err(|e| io_error(&self.dir, e))?;
            let name = entry.file_name();
            let Some(name) = name.to_str().filter(|n| valid_key(n).is_ok()) else {
                continue;
            };
            let meta = entry.metadata().map_err(|e| io_error(&entry.path(), e))?;
            if meta.is_file() {
                let mtime = meta.modified().map_err(|e| io_error(&entry.path(), e))?;
                files.push((mtime, name.to_owned(), meta.len()));
            }
        }
        let kept_last = |name: &str| keep != Some(name);
        files.sort_by(|a, b| {
            kept_last(&a.1)
                .cmp(&kept_last(&b.1))
                .then_with(|| b.0.cmp(&a.0))
                .then_with(|| a.1.cmp(&b.1))
        });
        let mut total = 0u64;
        for (_, name, len) in files {
            total = total.saturating_add(len);
            if total > self.max_bytes {
                let path = self.dir.join(name);
                match fs::remove_file(&path) {
                    Err(e) if e.kind() != io::ErrorKind::NotFound => {
                        return Err(io_error(&path, e));
                    }
                    _ => {}
                }
            }
        }
        Ok(())
    }

    fn path_of(&self, key: &str) -> Result<PathBuf, PipelineError> {
        valid_key(key).map_err(|why| PipelineError::Scene {
            ctx: ErrorContext::default(),
            msg: format!("store {:?} key {key:?}: {why}", self.name),
        })?;
        Ok(self.dir.join(key))
    }

    fn lock_dir(&self, lock: Lock) -> Result<File, PipelineError> {
        let path = self.dir.join(LOCK_FILE);
        // `std` opens with `O_CLOEXEC`.
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|e| io_error(&path, e))?;
        match lock {
            Lock::Exclusive => file.lock(),
            Lock::Shared => file.lock_shared(),
        }
        .map_err(|e| io_error(&path, e))?;
        Ok(file)
    }

    /// The temporary file of `target`: its lock file is created and locked under the store's shared
    /// lock, so startup cleanup of another process cannot take it in between.
    fn create_temp(&self, target: &Path) -> Result<TempFileGuard, PipelineError> {
        let _dir = self.lock_dir(Lock::Shared)?;
        TempFileGuard::new(target)
    }
}

/// Removes the store folder `dir` when nothing has used it for `unused`, holding its lock; `false`: it
/// stays, because it was used, another process holds the lock, or it is not a store's folder with
/// nothing else in it. `is_entry` says whether a file name is one of the store's keys. Anything but
/// such files, the lock file, temporary files of a store and Finder's `.DS_Store` keeps the folder whole.
///
/// The last use is the newest `mtime` of the files directly in it: `open` sets that of the lock file,
/// `get` and `read` that of the entry (earlier versions do only the latter), and `put` writes a new
/// file. The lock file goes after the others, so a removal that was stopped can go on later; stopped
/// between the lock file and the folder itself, it leaves an empty folder.
pub fn remove_unused_store(
    dir: &Path,
    unused: Duration,
    is_entry: impl Fn(&str) -> bool,
) -> io::Result<bool> {
    let lock_path = dir.join(LOCK_FILE);
    if !fs::symlink_metadata(dir)?.is_dir() || !fs::symlink_metadata(&lock_path)?.is_file() {
        return Ok(false);
    }
    let lock = File::open(&lock_path)?;
    if lock.try_lock().is_err() || !still_linked(&lock_path, &lock)? {
        return Ok(false);
    }
    let Some(limit) = SystemTime::now().checked_sub(unused) else {
        return Ok(false);
    };
    let tmp = dir.join(TMP_DIR);
    let mut has_tmp = false;
    let mut files = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        // Of the entry itself: a symlink is no file of a store.
        let meta = entry.metadata()?;
        let name = entry.file_name();
        if name == TMP_DIR && meta.is_dir() {
            has_tmp = true;
            continue;
        }
        let ours = name == LOCK_FILE || name == ".DS_Store" || name.to_str().is_some_and(&is_entry);
        if !ours || !meta.is_file() || meta.modified()? > limit {
            return Ok(false);
        }
        if name != LOCK_FILE {
            files.push(entry.path());
        }
    }
    if has_tmp {
        for entry in fs::read_dir(&tmp)? {
            let entry = entry?;
            if !entry.file_type()?.is_file()
                || !entry.file_name().to_str().is_some_and(is_temp_name)
            {
                return Ok(false);
            }
            files.push(entry.path());
        }
    }
    for file in files {
        fs::remove_file(file)?;
    }
    if has_tmp {
        fs::remove_dir(&tmp)?;
    }
    fs::remove_file(&lock_path)?;
    fs::remove_dir(dir)?;
    Ok(true)
}

fn refuse_symlink(store: &str, path: &Path) -> Result<(), PipelineError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_symlink() => Err(PipelineError::usage(format!(
            "store {store:?}: {} is a symlink, and a store deletes files in its folder; remove the \
             link and point the setting in oxtrope.config.json (dir of the store, or shaderCacheDir) \
             at the target instead",
            path.display()
        ))),
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(io_error(path, e)),
        _ => Ok(()),
    }
}

enum Lock {
    Exclusive,
    Shared,
}

/// A key names one file in the store directory: not empty, no `/` or `\0`, and not hidden (so
/// never `.`, `..`, `.lock` or the temporary directory).
fn valid_key(key: &str) -> Result<(), &'static str> {
    if key.is_empty() {
        Err("empty")
    } else if key.contains('/') || key.contains('\0') {
        Err("contains / or \\0")
    } else if key.starts_with('.') {
        Err("starts with .")
    } else {
        Ok(())
    }
}

/// The most bytes one `writev` of `put` carries. macOS refuses a `writev` whose total is over 2³¹ −
/// 1 bytes with `EINVAL`, so an entry over 2 GiB takes several calls; 1 GiB keeps each call
/// page-aligned and far from the limit.
const WRITEV_MAX: usize = 1 << 30;
/// The most slices one `writev` carries (`IOV_MAX` on macOS); `std` would cut the list there too.
const WRITEV_SLICES: usize = 1024;

/// Writes all of `parts` in order through `write_vectored`, each call at most `max` bytes in at most
/// `WRITEV_SLICES` slices (a part longer than `max` is cut), looping over partial writes.
fn write_all_vectored(w: &mut impl Write, parts: &[&[u8]], max: usize) -> io::Result<()> {
    let mut part = 0;
    let mut offset = 0;
    let mut slices: Vec<IoSlice<'_>> = Vec::with_capacity(WRITEV_SLICES);
    loop {
        slices.clear();
        let mut room = max;
        let (mut i, mut off) = (part, offset);
        while i < parts.len() && room > 0 && slices.len() < WRITEV_SLICES {
            let rest = &parts[i][off..];
            let take = rest.len().min(room);
            if take > 0 {
                slices.push(IoSlice::new(&rest[..take]));
                room -= take;
            }
            if take < rest.len() {
                break;
            }
            (i, off) = (i + 1, 0);
        }
        if slices.is_empty() {
            return Ok(());
        }
        let mut n = match w.write_vectored(&slices) {
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        // Advance `(part, offset)` by the `n` bytes written.
        while n > 0 {
            let rest = parts[part].len() - offset;
            if n < rest {
                offset += n;
                n = 0;
            } else {
                n -= rest;
                (part, offset) = (part + 1, 0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    fn open(t: &TestDir, max_bytes: u64) -> FileStore {
        FileStore::open(&StoreConfig {
            name: "meshes".into(),
            dir: t.path().join("cache/meshes"),
            max_bytes,
        })
        .unwrap()
    }

    fn bytes(data: Option<StoreData>) -> Vec<u8> {
        match data.expect("a file") {
            StoreData::Empty => Vec::new(),
            StoreData::Mapped(m) => m.bytes().to_vec(),
        }
    }

    fn temp_files(s: &FileStore) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(s.dir().join(TMP_DIR))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    fn set_mtime(path: &Path, secs_ago: u64) {
        let t = SystemTime::now() - Duration::from_secs(secs_ago);
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(t)
            .unwrap();
    }

    #[test]
    fn put_writes_all_parts_and_get_maps_them() {
        let t = TestDir::new();
        let s = open(&t, 1 << 20);
        assert_eq!(
            s.dir(),
            t.path().canonicalize().unwrap().join("cache/meshes")
        );
        assert!(s.get("k1").unwrap().is_none());
        s.put("k1", &[b"MCM1", b"", &[1, 2, 3], b"tail"]).unwrap();
        assert_eq!(bytes(s.get("k1").unwrap()), b"MCM1\x01\x02\x03tail");
        assert_eq!(
            fs::read(s.dir().join("k1")).unwrap(),
            b"MCM1\x01\x02\x03tail"
        );
        assert_eq!(
            temp_files(&s),
            Vec::<String>::new(),
            "no temporary file left"
        );
    }

    #[test]
    fn many_parts_past_iov_max() {
        let t = TestDir::new();
        let s = open(&t, 1 << 30);
        let parts: Vec<Vec<u8>> = (0..3000u32).map(|i| i.to_le_bytes().to_vec()).collect();
        let refs: Vec<&[u8]> = parts.iter().map(Vec::as_slice).collect();
        s.put("big.mcm", &refs).unwrap();
        assert_eq!(bytes(s.get("big.mcm").unwrap()), parts.concat());
    }

    #[test]
    fn an_empty_file_is_empty_data_without_mmap() {
        let t = TestDir::new();
        let s = open(&t, 1 << 20);
        s.put("empty", &[]).unwrap();
        assert!(matches!(s.get("empty").unwrap(), Some(StoreData::Empty)));
    }

    #[test]
    fn get_reads_a_file_on_disk_ahead_without_copying_its_pages() {
        let t = TestDir::new();
        let s = open(&t, 1 << 30);
        // Several steps of `read_ahead`, the last one short and not a whole page.
        let len = (33 << 20) + 5;
        s.put("k", &[&vec![7; len]]).unwrap();
        let file = File::open(s.dir().join("k")).unwrap();
        file.sync_all().unwrap();
        let resident = |m: &MmapMapping| {
            let flags = m.page_flags();
            let n = flags
                .iter()
                .filter(|&&f| i32::from(f) & libc::MINCORE_INCORE != 0)
                .count();
            (n, flags.len())
        };
        let probe = MmapMapping::map_private(&file, len).unwrap();
        crate::macos::mmap::evict(&file, len);
        assert_eq!(resident(&probe).0, 0, "the file is on disk only");

        let Some(StoreData::Mapped(m)) = s.get("k").unwrap() else {
            panic!("mapped")
        };
        // Nothing here touches the mapping: only the read-ahead brings its pages in. The deadline
        // is for a hang, not a time to meet.
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        loop {
            let (n, all) = resident(&m);
            if n == all {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "{n} of {all} pages in memory"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        // `MADV_WILLNEED` fails here: on a writable private mapping it copies every page.
        // `MINCORE_COPIED | MINCORE_ANONYMOUS` of `sys/mman.h`, which `libc` does not have.
        let private = 0x40 | 0x80;
        assert!(
            m.page_flags().iter().all(|&f| i32::from(f) & private == 0),
            "clean file pages, not the process's own memory"
        );
    }

    #[test]
    fn a_mapping_is_copy_on_write_and_survives_replacement_and_unlink() {
        let t = TestDir::new();
        let s = open(&t, 1 << 20);
        s.put("k", &[b"abcd"]).unwrap();
        let Some(StoreData::Mapped(mut m)) = s.get("k").unwrap() else {
            panic!("mapped")
        };
        m.bytes_mut()[0] = b'X';
        assert_eq!(m.bytes(), b"Xbcd");
        assert_eq!(fs::read(s.dir().join("k")).unwrap(), b"abcd");
        // `put` of the same key replaces the name, not the inode the mapping reads.
        s.put("k", &[b"wxyz"]).unwrap();
        assert_eq!(m.bytes(), b"Xbcd");
        assert_eq!(bytes(s.get("k").unwrap()), b"wxyz");
        fs::remove_file(s.dir().join("k")).unwrap();
        assert_eq!(m.bytes(), b"Xbcd");
        assert!(s.get("k").unwrap().is_none());
    }

    #[test]
    fn invalid_keys_are_scene_errors() {
        let t = TestDir::new();
        let s = open(&t, 1 << 20);
        for key in ["", "a/b", "../x", ".lock", ".oxtrope-tmp", "a\0b", "."] {
            let e = s.get(key).unwrap_err();
            assert_eq!(e.code(), "OX_SCENE", "{key:?}");
            assert_eq!(s.put(key, &[b"x"]).unwrap_err().code(), "OX_SCENE");
        }
    }

    #[test]
    fn prune_keeps_the_newest_files_within_max_bytes() {
        let t = TestDir::new();
        let s = open(&t, 10);
        s.put("old", &[b"1234"]).unwrap();
        s.put("mid", &[b"1234"]).unwrap();
        set_mtime(&s.dir().join("old"), 300);
        set_mtime(&s.dir().join("mid"), 200);
        // 4 + 4 + 4 > 10: the oldest goes.
        s.put("new", &[b"1234"]).unwrap();
        assert!(s.get("old").unwrap().is_none());
        assert!(s.get("mid").unwrap().is_some());
        assert!(s.get("new").unwrap().is_some());
        // Reading sets `mtime`: `mid` is now newer than `new`.
        set_mtime(&s.dir().join("new"), 100);
        set_mtime(&s.dir().join("mid"), 200);
        let _ = s.get("mid").unwrap();
        s.put("newest", &[b"1234"]).unwrap();
        assert!(s.get("new").unwrap().is_none());
        assert!(s.get("mid").unwrap().is_some());
        // The lock file and the temporary directory are not store files.
        assert!(s.dir().join(LOCK_FILE).exists());
    }

    #[test]
    fn an_oversized_put_is_usage_before_any_write() {
        let t = TestDir::new();
        let s = open(&t, 8);
        s.put("a", &[b"aaaa"]).unwrap();
        s.put("b", &[b"bbbb"]).unwrap();
        let e = s.put("big", &[b"12345", b"6789"]).unwrap_err();
        assert_eq!(e.code(), "OX_USAGE");
        let msg = e.to_string();
        for part in [
            "\"meshes\"",
            "\"big\"",
            "9 bytes",
            "maxBytes 8",
            "raise maxBytes",
        ] {
            assert!(msg.contains(part), "{msg:?} names {part}");
        }
        // Nothing written, nothing pruned: the old keys stay readable.
        assert!(!s.dir().join("big").exists());
        assert_eq!(temp_files(&s), Vec::<String>::new());
        assert_eq!(bytes(s.get("a").unwrap()), b"aaaa");
        assert_eq!(bytes(s.get("b").unwrap()), b"bbbb");
        // Exactly `max_bytes` is accepted.
        s.put("fits", &[b"1234", b"5678"]).unwrap();
        assert_eq!(bytes(s.get("fits").unwrap()), b"12345678");
    }

    #[test]
    fn prune_never_removes_the_file_just_written() {
        let t = TestDir::new();
        let s = open(&t, 10);
        s.put("a", &[b"aaaa"]).unwrap();
        s.put("b", &[b"bbbb"]).unwrap();
        // Older keys newer than the new file (a read in another process, a clock step): the new file
        // still counts first.
        let ahead = SystemTime::now() + Duration::from_secs(100);
        for key in ["a", "b"] {
            File::options()
                .write(true)
                .open(s.dir().join(key))
                .unwrap()
                .set_modified(ahead)
                .unwrap();
        }
        s.put("near", &[b"1234567", b"8"]).unwrap();
        assert_eq!(bytes(s.get("near").unwrap()), b"12345678");
        assert!(s.get("a").unwrap().is_none());
        assert!(s.get("b").unwrap().is_none());
    }

    #[test]
    fn a_pruned_file_stays_readable_through_its_mapping() {
        let t = TestDir::new();
        let s = open(&t, 4);
        s.put("a", &[b"aaaa"]).unwrap();
        set_mtime(&s.dir().join("a"), 100);
        let Some(StoreData::Mapped(m)) = s.get("a").unwrap() else {
            panic!("mapped")
        };
        set_mtime(&s.dir().join("a"), 100);
        s.put("b", &[b"bbbb"]).unwrap();
        assert!(!s.dir().join("a").exists());
        assert_eq!(m.bytes(), b"aaaa");
    }

    #[test]
    fn startup_removes_only_temp_files_whose_lock_can_be_taken() {
        let t = TestDir::new();
        let tmp = t.path().join("cache/meshes").join(TMP_DIR);
        fs::create_dir_all(&tmp).unwrap();
        for name in [
            "dead.11.0.lock",
            "dead.11.0.tmp.bin",
            "live.12.0.lock",
            "live.12.0.tmp.bin",
            "orphan.13.0.tmp.bin",
        ] {
            fs::write(tmp.join(name), b"x").unwrap();
        }
        // A live writer of the key `dead.11.0.tmp.mcm`: its data name starts with `dead.11.0.tmp.`.
        for name in ["dead.11.0.tmp.14.0.lock", "dead.11.0.tmp.14.0.tmp.mcm"] {
            fs::write(tmp.join(name), b"x").unwrap();
        }
        let held = File::open(tmp.join("live.12.0.lock")).unwrap();
        held.lock().unwrap();
        let held_too = File::open(tmp.join("dead.11.0.tmp.14.0.lock")).unwrap();
        held_too.lock().unwrap();
        let s = open(&t, 1 << 20);
        assert_eq!(
            temp_files(&s),
            [
                "dead.11.0.tmp.14.0.lock",
                "dead.11.0.tmp.14.0.tmp.mcm",
                "live.12.0.lock",
                "live.12.0.tmp.bin",
                "orphan.13.0.tmp.bin"
            ]
        );
        drop(held_too);
        drop(held);
        drop(s);
        let s = open(&t, 1 << 20);
        assert_eq!(temp_files(&s), ["orphan.13.0.tmp.bin"]);
    }

    /// Opens a store on `dir`, where `link` leads to a folder of the user, and checks that the open
    /// is refused by the link's path with nothing removed or made in that folder.
    fn refused(dir: &Path, link: &Path, target: &Path) {
        let mine = ["film.mov", "a.1.0.lock", "a.1.0.tmp.png"];
        fs::create_dir_all(target).unwrap();
        for name in mine {
            fs::write(target.join(name), b"over max_bytes").unwrap();
        }
        std::os::unix::fs::symlink(target, link).unwrap();
        let opened = FileStore::open(&StoreConfig {
            name: "meshes".into(),
            dir: dir.to_owned(),
            max_bytes: 4,
        });
        let mut left: Vec<_> = fs::read_dir(target)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(left, ["a.1.0.lock", "a.1.0.tmp.png", "film.mov"]);
        let e = opened.unwrap_err();
        assert_eq!(e.code(), "OX_USAGE");
        let msg = e.to_string();
        assert!(
            msg.contains(&format!("{} is a symlink", link.display())),
            "{msg}"
        );
    }

    #[test]
    fn a_store_folder_that_is_a_symlink_is_refused() {
        let t = TestDir::new();
        let dir = t.mkdir("cache").join("store");
        refused(&dir, &dir, &t.path().join("media"));
    }

    #[test]
    fn a_temporary_folder_that_is_a_symlink_is_refused() {
        let t = TestDir::new();
        let dir = t.mkdir("cache/store");
        refused(&dir, &dir.join(TMP_DIR), &t.path().join("media"));
        assert!(!dir.join(LOCK_FILE).exists(), "nothing made in the store");
    }

    #[test]
    fn an_unused_store_is_removed_only_past_its_age_and_with_its_lock() {
        const UNUSED: Duration = Duration::from_secs(1000);
        let t = TestDir::new();
        let s = open(&t, 1 << 20);
        s.put("a", &[b"1"]).unwrap();
        s.put("b", &[b"2"]).unwrap();
        let dir = s.dir().to_owned();
        let age = |lock, a, b| {
            set_mtime(&dir.join(LOCK_FILE), lock);
            set_mtime(&dir.join("a"), a);
            set_mtime(&dir.join("b"), b);
        };
        let remove = |dir: &Path| remove_unused_store(dir, UNUSED, |name| name.len() == 1);

        // Used: opened, read or written, each alone.
        age(2000, 2000, 2000);
        open(&t, 1 << 20);
        assert!(!remove(&dir).unwrap(), "opened");
        age(2000, 2000, 2000);
        s.read("a").unwrap().unwrap();
        assert!(!remove(&dir).unwrap(), "read");
        age(2000, 2000, 2000);
        s.put("b", &[b"3"]).unwrap();
        assert!(!remove(&dir).unwrap(), "written");

        age(2000, 2000, 2000);
        let held = s.lock_dir(Lock::Shared).unwrap();
        assert!(!remove(&dir).unwrap(), "locked");
        drop(held);

        // A symlink to a store, or a folder without a lock file, is no store of ours.
        let link = t.path().join("link");
        std::os::unix::fs::symlink(&dir, &link).unwrap();
        assert!(!remove(&link).unwrap());
        assert_eq!(fs::read(dir.join("b")).unwrap(), b"3");
        let other = t.path().join("other");
        fs::create_dir(&other).unwrap();
        fs::write(other.join("mine"), "x").unwrap();
        set_mtime(&other.join("mine"), 2000);
        remove(&other).unwrap_err();
        assert!(other.join("mine").exists());

        // Something of the user's in it, also behind a symlink or among the temporary files: all stays.
        let tmp = dir.join(TMP_DIR);
        let photo = dir.join("photo.jpg");
        let notes = dir.join("my-notes");
        let foreign: [(&Path, &dyn Fn()); 6] = [
            (&photo, &|| fs::write(&photo, "x").unwrap()),
            (&notes, &|| {
                fs::create_dir(&notes).unwrap();
                fs::write(notes.join("n.txt"), "x").unwrap();
            }),
            (&dir.join("c"), &|| {
                std::os::unix::fs::symlink(other.join("mine"), dir.join("c")).unwrap();
            }),
            (&dir.join("d"), &|| fs::create_dir(dir.join("d")).unwrap()),
            (&tmp.join("n.txt"), &|| {
                fs::write(tmp.join("n.txt"), "x").unwrap();
            }),
            (&tmp.join("a.1.0.lock"), &|| {
                fs::create_dir(tmp.join("a.1.0.lock")).unwrap();
            }),
        ];
        for (path, make) in foreign {
            make();
            if fs::symlink_metadata(path).unwrap().is_file() {
                set_mtime(path, 2000);
            }
            age(2000, 2000, 2000);
            assert!(!remove(&dir).unwrap(), "{}", path.display());
            assert!(fs::symlink_metadata(path).is_ok());
            assert!(dir.join("a").exists() && dir.join("b").exists());
            if fs::symlink_metadata(path).unwrap().is_dir() {
                fs::remove_dir_all(path).unwrap();
            } else {
                fs::remove_file(path).unwrap();
            }
        }
        // A temporary folder that is a symlink.
        fs::remove_dir(&tmp).unwrap();
        std::os::unix::fs::symlink(&other, &tmp).unwrap();
        assert!(!remove(&dir).unwrap());
        fs::remove_file(&tmp).unwrap();
        fs::create_dir(&tmp).unwrap();

        // Finder's file and what a writer that died left are no reason to keep it.
        for name in ["a.1.0.lock", "a.1.0.tmp.bin"] {
            fs::write(tmp.join(name), "x").unwrap();
        }
        fs::write(dir.join(".DS_Store"), "x").unwrap();
        set_mtime(&dir.join(".DS_Store"), 2000);
        assert!(remove(&dir).unwrap());
        assert!(!dir.exists());
        assert!(other.join("mine").exists());
        // A session that still has the store open: a miss, and its folder comes back with the next open.
        assert!(s.read("a").unwrap().is_none());
        open(&t, 1 << 20).put("a", &[b"4"]).unwrap();
        assert_eq!(s.read("a").unwrap().unwrap(), b"4");
    }

    #[test]
    fn a_store_opens_while_another_process_removes_it() {
        let t = TestDir::new();
        let dir = open(&t, 1 << 20).dir().to_owned();
        let stop = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|scope| {
            // No age at all: each removal the lock allows happens, unlike in a real run.
            scope.spawn(|| {
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    let _ = remove_unused_store(&dir, Duration::ZERO, |_| false);
                    std::thread::sleep(Duration::from_micros(200));
                }
            });
            let cfg = StoreConfig {
                name: "meshes".into(),
                dir: dir.clone(),
                max_bytes: 1 << 20,
            };
            let failed: Vec<_> = (0..300)
                .filter_map(|_| FileStore::make(&cfg, &dir.join(TMP_DIR)).err())
                .collect();
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
            assert!(failed.is_empty(), "{failed:?}");
        });
    }

    #[test]
    fn a_symlink_above_the_store_folder_is_followed() {
        let t = TestDir::new();
        let disk = t.mkdir("disk");
        std::os::unix::fs::symlink(&disk, t.path().join("cache")).unwrap();
        let s = open(&t, 1 << 20);
        s.put("k", &[b"abcd"]).unwrap();
        assert_eq!(fs::read(disk.join("meshes/k")).unwrap(), b"abcd");
    }

    // Temporary files go through `oxtrope_core::temp`: the store's names are the sinks'
    // (`<stem>.<pid>.<n>.tmp.<ext>` and `<stem>.<pid>.<n>.lock`), the lock is held while writing,
    // and both files go on error.
    #[test]
    fn temp_names_carry_the_pid_and_are_removed_on_error() {
        let t = TestDir::new();
        let s = open(&t, 1 << 20);
        let temp: TempFileGuard = s.create_temp(&s.dir().join("world.mcm")).unwrap();
        let pid = std::process::id();
        let name = temp.tmp_path().file_name().unwrap().to_str().unwrap();
        let n = name
            .strip_prefix(&format!("world.{pid}."))
            .and_then(|r| r.strip_suffix(".tmp.mcm"))
            .unwrap_or_else(|| panic!("{name}"));
        assert!(n.bytes().all(|b| b.is_ascii_digit()), "{name}");
        assert_eq!(temp.tmp_path().parent().unwrap(), s.dir().join(TMP_DIR));
        let lock = s.dir().join(TMP_DIR).join(format!("world.{pid}.{n}.lock"));
        drop(temp.create().unwrap());
        fs::write(temp.tmp_path(), b"partial").unwrap();
        // The lock is held while writing: startup cleanup elsewhere cannot take it.
        assert!(File::open(&lock).unwrap().try_lock().is_err());
        drop(temp);
        assert_eq!(temp_files(&s), Vec::<String>::new());
        let temp = s.create_temp(&s.dir().join("0123abcd")).unwrap();
        let name = temp.tmp_path().file_name().unwrap().to_str().unwrap();
        assert!(
            name.starts_with(&format!("0123abcd.{pid}.")) && name.ends_with(".tmp.bin"),
            "{name}"
        );
    }

    /// A writer that behaves like macOS `writev`: a total over `limit` is `EINVAL`; otherwise it
    /// takes at most `step` bytes (a partial write), or is `Interrupted` once every 3rd call.
    struct Writev {
        limit: usize,
        step: usize,
        calls: usize,
        out: Vec<u8>,
    }

    impl Write for Writev {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.write_vectored(&[IoSlice::new(buf)])
        }
        fn write_vectored(&mut self, bufs: &[IoSlice<'_>]) -> io::Result<usize> {
            self.calls += 1;
            assert!(bufs.len() <= WRITEV_SLICES, "{} slices", bufs.len());
            let total: usize = bufs.iter().map(|b| b.len()).sum();
            if total > self.limit {
                return Err(io::Error::from_raw_os_error(libc::EINVAL));
            }
            if self.calls.is_multiple_of(3) {
                return Err(io::ErrorKind::Interrupted.into());
            }
            let mut left = self.step.min(total);
            let n = left;
            for b in bufs {
                let take = b.len().min(left);
                self.out.extend_from_slice(&b[..take]);
                left -= take;
            }
            Ok(n)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    // The `writev` limit injected (the cheap form of `put_over_2_gib_round_trips_byte_exact`): each
    // call stays within the cap, a part longer than the cap is cut, partial and interrupted writes
    // continue where they stopped, and more parts than `IOV_MAX` go in several calls.
    #[test]
    fn each_writev_stays_within_the_cap() {
        let long: Vec<u8> = (0..1000u32).map(|j| big_byte(1, j as usize)).collect();
        let many: Vec<Vec<u8>> = (0..2500u32).map(|i| i.to_le_bytes().to_vec()).collect();
        let mut parts: Vec<&[u8]> = vec![b"MCM1", &long, b"", &long[..7]];
        parts.extend(many.iter().map(Vec::as_slice));
        parts.push(&long);
        for (cap, step) in [
            (64, 64),
            (64, 13),
            (100, 1000),
            (1 << 20, 1 << 20),
            (1 << 20, 999),
        ] {
            let mut w = Writev {
                limit: cap,
                step,
                calls: 0,
                out: Vec::new(),
            };
            write_all_vectored(&mut w, &parts, cap).unwrap();
            assert!(w.out == parts.concat(), "cap {cap} step {step}");
        }
        // Without the cap the injected limit refuses the call, as macOS does over 2³¹ − 1.
        let mut w = Writev {
            limit: 64,
            step: 64,
            calls: 0,
            out: Vec::new(),
        };
        let e = write_all_vectored(&mut w, &parts, usize::MAX).unwrap_err();
        assert_eq!(e.raw_os_error(), Some(libc::EINVAL));
        const { assert!(WRITEV_MAX < i32::MAX as usize) };
    }

    /// The bytes of `put_over_2_gib`'s part `i` at offset `j`: a position-dependent pattern, so a part
    /// written twice, skipped or shifted shows.
    fn big_byte(i: usize, j: usize) -> u8 {
        let x = (i as u64) << 40 | j as u64;
        (x.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 56) as u8
    }

    // A `put` over 2³¹ − 1 bytes, which one macOS `writev` refuses with `EINVAL`, round-trips
    // byte-exact through `get`'s mapping. 2.25 GiB on disk for a few seconds, ~300 MiB of memory: 9
    // parts that are slices of one buffer at different offsets. Ignored by default (the CI disk is
    // unknown; `each_writev_stays_within_the_cap` covers the loop): `cargo test -p oxtrope-assets
    // --release -- --ignored put_over_2_gib`.
    #[test]
    #[ignore = "writes 2.25 GiB; run by `cargo test -p oxtrope-assets -- --ignored put_over_2_gib`"]
    fn put_over_2_gib_round_trips_byte_exact() {
        const PART: usize = 256 << 20;
        const STEP: usize = 4099;
        const N: usize = 9;
        let buf: Vec<u8> = (0..PART + N * STEP).map(|j| big_byte(0, j)).collect();
        let parts: Vec<&[u8]> = (0..N).map(|i| &buf[i * STEP..i * STEP + PART]).collect();
        let total = N * PART;
        assert!(total > i32::MAX as usize);
        let t = TestDir::new();
        let s = open(&t, u64::MAX);
        s.put("large.bin", &parts).unwrap();
        assert_eq!(
            fs::metadata(s.dir().join("large.bin")).unwrap().len(),
            total as u64
        );
        let Some(StoreData::Mapped(m)) = s.get("large.bin").unwrap() else {
            panic!("mapped")
        };
        assert_eq!(m.len(), total);
        for (i, chunk) in m.bytes().chunks(PART).enumerate() {
            assert!(chunk == parts[i], "part {i} differs");
        }
        drop(m);
        assert_eq!(temp_files(&s), Vec::<String>::new());
    }

    #[test]
    fn concurrent_puts_of_one_key_leave_one_whole_file() {
        let t = TestDir::new();
        let s = std::sync::Arc::new(open(&t, 1 << 30));
        let threads: Vec<_> = (0..8u8)
            .map(|i| {
                let s = std::sync::Arc::clone(&s);
                std::thread::spawn(move || {
                    let part = vec![i; 64 * 1024];
                    s.put("same", &[&part, &part]).unwrap();
                })
            })
            .collect();
        for th in threads {
            th.join().unwrap();
        }
        let data = bytes(s.get("same").unwrap());
        assert_eq!(data.len(), 128 * 1024);
        assert!(data.iter().all(|b| *b == data[0]), "one writer's bytes");
        assert_eq!(temp_files(&s), Vec::<String>::new());
    }
}
