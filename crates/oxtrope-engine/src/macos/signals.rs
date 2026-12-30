//! Signal disposition: the only `unsafe` call of the signal handling.

/// Sets `signo` to `SIG_DFL`. Node installs its own `SIGINT`/`SIGTERM` handler at startup
/// (`node::SignalExit`), and `signal-hook` chains the handler it finds; with `SIG_DFL` there is
/// nothing to chain, so the first signal does not end the process without cleanup.
pub(crate) fn reset_to_default(signo: i32) -> std::io::Result<()> {
    // SAFETY: `signal(2)` with a valid signal number and `SIG_DFL`; no handler of ours runs yet.
    let previous = unsafe { libc::signal(signo, libc::SIG_DFL) };
    if previous == libc::SIG_ERR {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}
