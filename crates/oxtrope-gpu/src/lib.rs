//! Oxtrope GPU stages: the neutral slot state machine of the stage outputs, the program cache routing,
//! and in `src/macos/` the ANGLE Metal FFI with the WebGL2 binding core, and the stage backend over them
//! (neutral in `stage`, GL in `macos::stage`). The Final Stage Pass runs in the compositor kernel.

pub mod blob;
#[cfg(target_os = "macos")]
pub mod macos;
pub mod slots;
pub mod stage;
pub mod unpack;
