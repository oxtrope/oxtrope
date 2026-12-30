//! Apple types shared between crates, and the watch on the parent process.

pub mod leaks;
pub(crate) mod parent;
pub mod send;
pub mod slot;

/// Runs `f` in an autorelease pool: ObjC objects autoreleased by `f` are released when it returns.
/// After a panic the pool is left to the enclosing one.
pub(crate) fn autoreleasepool<T>(f: impl FnOnce() -> T) -> T {
    objc2::rc::autoreleasepool(|_| f())
}
