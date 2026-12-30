// The launcher's memory budget, used for the child's Node flags.

const MIB = 2 ** 20;

/** V8 heap (`--max-old-space-size`, MiB): `clamp(0.12·RAM, 2, 8 GB)`, GB = GiB, RAM = `hw.memsize`. */
export const v8HeapMiB = (ramBytes: number): number =>
  Math.min(8192, Math.max(2048, Math.floor((0.12 * ramBytes) / MIB)));
