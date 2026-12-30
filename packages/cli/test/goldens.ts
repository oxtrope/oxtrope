// Engine goldens: the scenes, their frames, the key and the render. A test
// compares the PNGs bitwise against `goldens/<key>/<scene>/<id>/<frame>.png` and fails without them; only the explicit
// local command writes them, after `npm run build`:
//
//   npm run goldens -- <scene>
//
// The key is `(macOS version and build, GPU, ANGLE revision)` from `oxtrope --version --json`; the ANGLE revision is
// the pin of vendor/angle/BUILD.json (`none` without ANGLE), so a new pin regenerates the goldens in its commit.
// Engine test scenes only: no frames, renders or textures of other projects in this repo.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * One golden set: a composition, the frames it covers (`--frames=`), the extra `still` flags (none by default) and the
 * directory of its PNGs under the scene's goldens (`id` by default).
 */
export interface GoldenSpec {
  readonly id: string;
  readonly frames: string;
  readonly flags?: readonly string[];
  readonly dir?: string;
}

/**
 * Output scaling: the runs of the 48 × 30 compositions `StageComposed` and `Composed2D`, each a golden set: `--scale` 1
 * (`--dpr=2`, the default), 4/3 with `--dpr=2` and 0.5 with `--dpr=1` (the `--draft` pair), and the same layout at
 * 47 × 29 (`--width`/`--height`), where the rounding differs per axis (4/3 → 63 × 39, x by 63/47 and y by 39/29;
 * 0.5 → 24 × 15, both sides rounded up from a half), so a single scale factor shows.
 */
export const SCALES: readonly {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly flags: readonly string[];
}[] = [
  { name: "scale-1", width: 48, height: 30, scale: 1, flags: [] },
  { name: "scale-4-3", width: 48, height: 30, scale: 4 / 3, flags: [`--scale=${String(4 / 3)}`, "--dpr=2"] },
  { name: "scale-0.5", width: 48, height: 30, scale: 0.5, flags: ["--scale=0.5", "--dpr=1"] },
  { name: "47x29-scale-4-3", width: 47, height: 29, scale: 4 / 3, flags: ["--width=47", "--height=29", `--scale=${String(4 / 3)}`, "--dpr=2"] },
  { name: "47x29-scale-0.5", width: 47, height: 29, scale: 0.5, flags: ["--width=47", "--height=29", "--scale=0.5", "--dpr=1"] },
];

const scaled = (id: string): GoldenSpec[] => SCALES.map((s) => ({ id, frames: "0", flags: s.flags, dir: `${id}-${s.name}` }));

/**
 * The golden sets of each scene. `heavy2d` is the heavy 2D probe at a small size: hundreds of layers over many tiles of
 * the compositor kernel, in one and two shots, groups and clips.
 */
export const GOLDEN_SCENES: Readonly<Record<string, readonly GoldenSpec[]>> = {
  still: [{ id: "Layers", frames: "0-7" }, ...scaled("StageComposed"), ...scaled("Composed2D")],
  heavy2d: [{ id: "RectsSmall", frames: "0-1" }, { id: "RotatedSmall", frames: "0-1" }, { id: "MixedSmall", frames: "0-1" }],
};

/** The entry file of a scene (`index.tsx` unless named here): `heavy2d` has no JSX. */
const SCENE_ENTRIES: Readonly<Record<string, string>> = { heavy2d: "index.ts" };

/** The directory of a golden set's PNGs. */
export const goldenSetDir = (spec: GoldenSpec): string => spec.dir ?? spec.id;

export const bin = fileURLToPath(new URL("../dist/oxtrope.js", import.meta.url));
export const scenesDir = fileURLToPath(new URL("scenes/", import.meta.url));
const goldensRoot = fileURLToPath(new URL("goldens/", import.meta.url));

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-|-$/g, "");

/**
 * `macos-<version>-<build>_<gpu>_angle-<revision>`, read from `oxtrope --version --json` (`EngineVersion`): `platform`
 * is `<target>; macOS Version <v> (Build <b>); <Metal device>`, `angle_revision` `null` = `none`.
 */
export function goldenKey(): string {
  const v = JSON.parse(execFileSync(process.execPath, [bin, "--version", "--json"], { encoding: "utf8" })) as {
    platform: string;
    angle_revision: string | null;
  };
  const [, os = "", gpu = ""] = v.platform.split("; ");
  const m = /^macOS Version (\S+) \(Build (\S+)\)$/.exec(os);
  if (m === null || gpu === "") throw new Error(`goldens: unexpected EngineVersion.platform ${JSON.stringify(v.platform)}`);
  return `macos-${m[1] ?? ""}-${m[2] ?? ""}_${slug(gpu)}_angle-${slug(v.angle_revision ?? "none")}`;
}

/** Where the goldens of `scene` live for this machine's key. */
export const goldenDir = (scene: string, key = goldenKey()): string => join(goldensRoot, key, scene);

/** Renders every golden set of `scene` with `oxtrope still` into `<out>/<set dir>/<frame>.png`. */
export function renderGoldens(scene: string, out: string, env: NodeJS.ProcessEnv = process.env): void {
  const specs = GOLDEN_SCENES[scene];
  if (specs === undefined) throw new Error(`goldens: no scene ${JSON.stringify(scene)}; one of ${Object.keys(GOLDEN_SCENES).join(", ")}`);
  for (const spec of specs) {
    const { id, frames, flags = [] } = spec;
    const dir = join(out, goldenSetDir(spec));
    mkdirSync(dir, { recursive: true });
    const r = spawnSync(process.execPath, [bin, "still", SCENE_ENTRIES[scene] ?? "index.tsx", id, join(dir, "{frame}.png"), `--frames=${frames}`, ...flags],
                        { cwd: join(scenesDir, scene), encoding: "utf8", env, timeout: 120_000 });
    if (r.status !== 0) throw new Error(`goldens: oxtrope still ${scene} ${id} ${flags.join(" ")} exited ${String(r.status)}: ${r.stderr}`);
  }
}

// `npm run goldens -- <scene>…`: rewrites the goldens of each scene for this machine's key.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const scenes = process.argv.slice(2);
  if (scenes.length === 0) {
    process.stderr.write(`usage: npm run goldens -- <scene>… (${Object.keys(GOLDEN_SCENES).join(", ")})\n`);
    process.exit(2);
  }
  const key = goldenKey();
  for (const scene of scenes) {
    const dir = goldenDir(scene, key);
    rmSync(dir, { recursive: true, force: true });
    renderGoldens(scene, dir);
    process.stdout.write(`goldens: wrote ${dir}\n`);
  }
}
