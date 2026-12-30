//! Session mode (`SessionMode`).

/// What a session renders. `NoGpu`: `oxtrope run --gpu=none`, no `GpuDevice`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionMode {
    Video,
    Still,
    NoGpu,
}
