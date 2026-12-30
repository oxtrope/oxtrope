//! The hint for a missing file.

use std::path::Path;

/// For the message about a file at `path` that is not there: which folder above it is missing too,
/// the topmost one, as `; the folder … does not exist`. Empty when the file's own folder exists.
pub fn missing_folder(path: &Path) -> String {
    path.ancestors()
        .skip(1)
        .take_while(|dir| !dir.as_os_str().is_empty() && matches!(dir.try_exists(), Ok(false)))
        .last()
        .map_or_else(String::new, |dir| {
            format!("; the folder {} does not exist", dir.display())
        })
}
