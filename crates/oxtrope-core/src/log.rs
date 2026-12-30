//! The one log writer of the engine and its one filter point: every engine line, from Rust or
//! from JS through `log_line`, goes through [`write_line`] with its level; the process's level is
//! set once by [`set_level`] (`set_log_level`, before the config load). Every line is written
//! whole, under the `stderr` lock, so lines of different threads never interleave.

use std::io::Write;
use std::sync::atomic::{AtomicU8, Ordering};

use crate::PipelineError;

/// The `--log` levels, in increasing detail: `Error` = only the error line, `Info` (the default) =
/// plus engine warnings, `Verbose` = plus the stacks.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Error = 0,
    Info = 1,
    Verbose = 2,
}

impl Level {
    /// The level when [`set_level`] was never called.
    pub const DEFAULT: Self = Self::Info;

    fn name(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Info => "info",
            Self::Verbose => "verbose",
        }
    }

    fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Error),
            1 => Some(Self::Info),
            2 => Some(Self::Verbose),
            _ => None,
        }
    }
}

/// Not set yet: [`Level::DEFAULT`] applies.
const UNSET: u8 = u8::MAX;
static LEVEL: AtomicU8 = AtomicU8::new(UNSET);

/// The process's level: the one [`set_level`] set, or [`Level::DEFAULT`].
pub fn level() -> Level {
    Level::from_u8(LEVEL.load(Ordering::Relaxed)).unwrap_or(Level::DEFAULT)
}

/// Sets the process's level, once (`set_log_level`); a second call is `PipelineError::Usage` and
/// keeps the first level.
pub fn set_level(level: Level) -> Result<(), PipelineError> {
    LEVEL
        .compare_exchange(UNSET, level as u8, Ordering::Relaxed, Ordering::Relaxed)
        .map(|_| ())
        .map_err(|_| PipelineError::Usage {
            msg: format!(
                "the log level is set once per process (--log); it is already {}",
                self::level().name()
            ),
        })
}

/// Whether a line of `line` level is written at the process level `set`.
fn passes(line: Level, set: Level) -> bool {
    line <= set
}

/// Writes `line` and a newline to `stderr` as one write when `level` passes the process's level;
/// a failed write is dropped (a log line never fails a render).
pub fn write_line(level: Level, line: &str) {
    if !passes(level, self::level()) {
        return;
    }
    write_raw(line);
}

/// An error line (the one error line of a process): written at every level.
pub fn error(line: &str) {
    write_line(Level::Error, line);
}

/// An engine warning or diagnostic line: written at `info` and `verbose`.
pub fn info(line: &str) {
    write_line(Level::Info, line);
}

#[allow(clippy::disallowed_methods)] // the one writer itself
fn write_raw(line: &str) {
    let mut buf = String::with_capacity(line.len() + 1);
    buf.push_str(line);
    buf.push('\n');
    let _ = std::io::stderr().lock().write_all(buf.as_bytes());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_passes_at_its_own_level_and_above() {
        use Level::{Error, Info, Verbose};
        let table = [
            (Error, [true, true, true]),
            (Info, [false, true, true]),
            (Verbose, [false, false, true]),
        ];
        for (line, expected) in table {
            let got = [Error, Info, Verbose].map(|set| passes(line, set));
            assert_eq!(got, expected, "{line:?}");
        }
    }

    // The only test in this binary that sets the process level.
    #[test]
    fn the_level_is_set_once_and_a_second_call_is_usage() {
        assert_eq!(level(), Level::DEFAULT);
        set_level(Level::Error).expect("first call");
        assert_eq!(level(), Level::Error);
        let err = set_level(Level::Verbose).expect_err("second call");
        assert_eq!(err.exit_code(), 2);
        assert_eq!(
            err.to_string(),
            "usage: the log level is set once per process (--log); it is already error"
        );
        assert_eq!(level(), Level::Error);
    }
}
