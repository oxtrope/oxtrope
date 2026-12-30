//! Memory probe on macOS: `TASK_VM_INFO`, `HOST_VM_INFO64` and
//! `DISPATCH_SOURCE_TYPE_MEMORYPRESSURE`.

use std::ffi::c_void;
use std::mem::size_of;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Once, OnceLock};

use dispatch2::{
    _dispatch_source_type_memorypressure, DispatchObject, DispatchRetained, DispatchSource,
    dispatch_source_memorypressure_flags_t as Flags, dispatch_source_type_t,
};
use mach2::host_info::{HOST_VM_INFO64_COUNT, host_flavor_t, host_info64_t};
use mach2::kern_return::KERN_SUCCESS;
use mach2::mach_host::host_statistics64;
use mach2::mach_init::mach_host_self;
use mach2::message::mach_msg_type_number_t;
use mach2::port::mach_port_t;
use mach2::task::task_info;
use mach2::task_info::{TASK_VM_INFO, task_info_t, task_vm_info};
use mach2::traps::mach_task_self;
use mach2::vm_page_size::vm_page_size;
use mach2::vm_statistics::vm_statistics64;
use mach2::vm_types::natural_t;
use objc2_metal::MTLDevice;
use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::{MemoryPressure, MemorySnapshot, PipelineError, catch_panic};

/// `HOST_VM_INFO64` from `mach/host_info.h` (not exported by `mach2`).
const HOST_VM_INFO64: host_flavor_t = 4;
const TASK_VM_INFO_COUNT: mach_msg_type_number_t =
    (size_of::<task_vm_info>() / size_of::<natural_t>()) as mach_msg_type_number_t;

/// The memory probe of a session: `gpu_allocated` and `gpu_budget` from the session's one device
/// (`MTLDevice.currentAllocatedSize`, `recommendedMaxWorkingSetSize`; ANGLE draws on the same
/// device); `NoGpu` has no device, so both are `0`.
#[derive(Debug, Clone)]
pub struct MemoryProbe {
    gpu: Option<GpuDevice>,
}

impl MemoryProbe {
    /// Starts the process-wide memory pressure source on first use.
    pub(crate) fn new(gpu: Option<GpuDevice>) -> Self {
        start_pressure_source();
        Self { gpu }
    }

    pub fn snapshot(&self) -> Result<MemorySnapshot, PipelineError> {
        let (gpu_allocated, gpu_budget) = match &self.gpu {
            Some(gpu) => {
                let device = gpu.device();
                (
                    device.currentAllocatedSize() as u64,
                    device.recommendedMaxWorkingSetSize(),
                )
            }
            None => (0, 0),
        };
        Ok(MemorySnapshot {
            footprint: task_vm()?.phys_footprint,
            free: free_bytes()?,
            gpu_allocated,
            gpu_budget,
            pressure: pressure(),
        })
    }

    /// Peak `phys_footprint` of the process so far (`ledger_phys_footprint_peak`), bytes.
    pub fn peak_footprint(&self) -> Result<u64, PipelineError> {
        let peak = task_vm()?.ledger_phys_footprint_peak;
        Ok(u64::try_from(peak).unwrap_or(0))
    }
}

fn task_vm() -> Result<task_vm_info, PipelineError> {
    let mut info = task_vm_info::default();
    let mut count = TASK_VM_INFO_COUNT;
    // SAFETY: `info` is a `task_vm_info` of `count` naturals; the kernel writes at most `count`.
    let kr = unsafe {
        task_info(
            mach_task_self(),
            TASK_VM_INFO,
            (&raw mut info).cast::<i32>() as task_info_t,
            &mut count,
        )
    };
    if kr != KERN_SUCCESS {
        return Err(PipelineError::internal(format!(
            "task_info(TASK_VM_INFO) failed: {kr}"
        )));
    }
    Ok(info)
}

fn host_port() -> mach_port_t {
    // `mach_host_self()` adds a send right on every call: take it once.
    static HOST: OnceLock<mach_port_t> = OnceLock::new();
    // SAFETY: a plain Mach trap without arguments.
    *HOST.get_or_init(|| unsafe { mach_host_self() })
}

/// `(free + inactive + purgeable + speculative) × page_size`.
fn free_bytes() -> Result<u64, PipelineError> {
    let mut stats = vm_statistics64::default();
    let mut count = HOST_VM_INFO64_COUNT;
    // SAFETY: `stats` is a `vm_statistics64` of `count` integers; the kernel writes at most `count`.
    let kr = unsafe {
        host_statistics64(
            host_port(),
            HOST_VM_INFO64,
            (&raw mut stats).cast::<i32>() as host_info64_t,
            &mut count,
        )
    };
    if kr != KERN_SUCCESS {
        return Err(PipelineError::internal(format!(
            "host_statistics64(HOST_VM_INFO64) failed: {kr}"
        )));
    }
    let pages = u64::from(stats.free_count)
        + u64::from(stats.inactive_count)
        + u64::from(stats.purgeable_count)
        + u64::from(stats.speculative_count);
    // SAFETY: `vm_page_size` is set by the system before `main` and never written again.
    let page = unsafe { vm_page_size } as u64;
    Ok(pages * page)
}

static PRESSURE: AtomicU8 = AtomicU8::new(0);
static SOURCE: OnceLock<DispatchRetained<DispatchSource>> = OnceLock::new();

fn pressure() -> MemoryPressure {
    match PRESSURE.load(Ordering::Relaxed) {
        2 => MemoryPressure::Critical,
        1 => MemoryPressure::Warn,
        _ => MemoryPressure::Normal,
    }
}

/// The level of a `DISPATCH_SOURCE_TYPE_MEMORYPRESSURE` event (`0` Normal, `1` Warn, `2` Critical).
pub(crate) fn pressure_level(data: usize) -> u8 {
    let flags = data as std::ffi::c_ulong;
    if flags & Flags::DISPATCH_MEMORYPRESSURE_CRITICAL.0 != 0 {
        2
    } else if flags & Flags::DISPATCH_MEMORYPRESSURE_WARN.0 != 0 {
        1
    } else {
        0
    }
}

fn start_pressure_source() {
    static START: Once = Once::new();
    START.call_once(|| {
        let mask = Flags::DISPATCH_MEMORYPRESSURE_NORMAL.0
            | Flags::DISPATCH_MEMORYPRESSURE_WARN.0
            | Flags::DISPATCH_MEMORYPRESSURE_CRITICAL.0;
        let source = SOURCE.get_or_init(|| {
            let kind = (&raw const _dispatch_source_type_memorypressure) as dispatch_source_type_t;
            // SAFETY: a memory pressure source takes handle 0 and a mask of its flags; `None` =
            // the default global queue.
            let source = unsafe { DispatchSource::new(kind, 0, mask as usize, None) };
            source.set_event_handler_f(on_pressure);
            source
        });
        // Activated after `SOURCE` is set, so the handler always finds it.
        source.activate();
    });
}

extern "C" fn on_pressure(_context: *mut c_void) {
    // No panic crosses the FFI boundary. The level is a plain store; a panic here would only leave
    // the previous level. In a pool, as every engine block on a dispatch worker.
    let _ = catch_panic(|| {
        super::autoreleasepool(|| {
            if let Some(source) = SOURCE.get() {
                PRESSURE.store(pressure_level(source.data()), Ordering::Relaxed);
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_reads_footprint_and_free_without_gpu_fields() {
        let probe = MemoryProbe::new(None);
        let s = probe.snapshot().unwrap();
        let total = {
            let mut size = 0u64;
            let mut len = size_of::<u64>();
            // SAFETY: `hw.memsize` is a u64; `len` is its size.
            let rc = unsafe {
                libc::sysctlbyname(
                    c"hw.memsize".as_ptr(),
                    (&raw mut size).cast(),
                    &mut len,
                    std::ptr::null_mut(),
                    0,
                )
            };
            assert_eq!(rc, 0);
            size
        };
        assert!(s.footprint > 0 && s.footprint < total, "{s:?}");
        assert!(s.free > 0 && s.free < total, "{s:?}");
        assert_eq!((s.gpu_allocated, s.gpu_budget), (0, 0));

        // A 64 MiB allocation that is touched grows the footprint and its peak.
        let before = probe.snapshot().unwrap().footprint;
        let block = vec![1u8; 64 << 20];
        std::hint::black_box(&block);
        let after = probe.snapshot().unwrap().footprint;
        assert!(after >= before + (60 << 20), "{before} -> {after}");
        assert!(probe.peak_footprint().unwrap() >= after);
        drop(block);
    }

    /// A GPU session's probe reads its device: `gpu_budget` is `recommendedMaxWorkingSetSize` and
    /// `gpu_allocated` follows what the device holds (a 64 MiB slot texture over its `IOSurface` is
    /// in it while it lives).
    #[test]
    fn a_gpu_probe_reads_the_device_allocation_and_budget() {
        let device = crate::macos::gpu_device().unwrap();
        let probe = MemoryProbe::new(Some(device.clone()));
        let s = probe.snapshot().unwrap();
        assert_eq!(s.gpu_budget, device.device().recommendedMaxWorkingSetSize());
        assert!(s.gpu_budget > 0, "{s:?}");
        let before = probe.snapshot().unwrap().gpu_allocated;
        let slot = oxtrope_core::macos::slot::new_slot(&device, 1, 4096, 4096).unwrap();
        let during = probe.snapshot().unwrap().gpu_allocated;
        assert!(during >= before + (60 << 20), "{before} -> {during}");
        drop(slot);
        let after = probe.snapshot().unwrap().gpu_allocated;
        assert!(after + (60 << 20) <= during, "{during} -> {after}");
    }

    #[test]
    fn pressure_level_from_flags() {
        assert_eq!(pressure_level(0x1), 0);
        assert_eq!(pressure_level(0x2), 1);
        assert_eq!(pressure_level(0x4), 2);
        assert_eq!(pressure_level(0x2 | 0x4), 2);
    }
}
