//! The GLES entry points of ANGLE's `libGLESv2.dylib`: one function-pointer table, resolved by name at load.
//! The list is generated from the pinned revision's headers (`gl_api.rs`, `scripts/webgl/gen-gl-api.py`).

#![allow(non_snake_case, clippy::too_many_arguments)]

use std::ffi::{c_char, c_void};

macro_rules! gl_api {
    ($( fn $name:ident ( $( $arg:ident : $ty:ty ),* ) $( -> $ret:ty )? ; )*) => {
        /// Every GLES entry point the binding may call, resolved from `libGLESv2.dylib`.
        pub struct GlFns {
            $( pub $name: unsafe extern "C" fn( $( $ty ),* ) $( -> $ret )?, )*
        }

        impl GlFns {
            /// Resolves every entry point; a missing one names itself.
            pub fn load(lib: &libloading::Library) -> Result<Self, String> {
                Ok(Self {
                    $( $name: {
                        let s: libloading::Symbol<'_, unsafe extern "C" fn( $( $ty ),* ) $( -> $ret )?> =
                            // SAFETY: the symbol is the GLES function of that name, whose C signature
                            // the field's type spells (generated from the pinned revision's headers).
                            unsafe { lib.get(concat!(stringify!($name), "\0").as_bytes()) }
                                .map_err(|e| format!("{}: {e}", stringify!($name)))?;
                        *s
                    }, )*
                })
            }
        }
    };
}

include!("gl_api.rs");
