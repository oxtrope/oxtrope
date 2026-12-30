// The commands of `oxtrope` with their arguments and flags: what the parsers accept, what `--help` prints and what the
// page of the documentation says. `diff` and `replay` have parsers of their own, which a test compares with this table.
// The launcher answers `--help` from here before it loads the engine, so this file imports nothing.
//
// The descriptions are Markdown; the help prints them without the backticks.

export interface Flag {
  /** What follows `=`; a flag without it is a switch. */
  readonly value?: string;
  readonly repeat?: boolean;
  /** The command does not run without it. */
  readonly required?: boolean;
  readonly description: string;
}

export interface Command {
  readonly description: string;
  /** The arguments by position. */
  readonly arguments: Readonly<Record<string, string>>;
  readonly flags: Readonly<Record<string, Flag>>;
  readonly example?: { readonly title: string; readonly code: string };
}

const ENTRY = "The source file that calls `register`, such as `src/index.tsx`.";
const ID = "The `id` of the composition.";

const PROJECT = {
  "public-dir": { value: "<dir>", description: "The public folder. Default `publicDir` of the configuration, or `public` without one. A folder named here or there must exist." },
  "public-override": {
    value: "<rel>=<abs>", repeat: true,
    description: "Reads the file or folder `<rel>` of the public folder from the absolute path `<abs>` instead. Goes before `overlays` of the configuration.",
  },
  "ready-timeout": {
    value: "<s>",
    description: "How many seconds a frame may wait without progress, or a promise from `metadata` or `propsSchema` in all, before the run fails. Default 120.",
  },
  log: {
    value: "error|info|verbose",
    description: "What the engine reports: `error` only what ended the run, `info` (the default) also warnings, `verbose` also stack traces and details of the run.",
  },
} as const satisfies Command["flags"];

const SCENE = {
  frames: { value: "<from>[-[<to>]]", description: "The frames to go through: `10-20` with both ends, `10-` up to the last one, `10` alone." },
  "every-nth-frame": { value: "<n>", description: "Takes only every n-th of the frames." },
  props: { value: "<json|path>", description: "Props that replace those of the same name in `defaultProps`: a JSON object, or the path of a JSON file." },
  width: { value: "<px>", description: "The width, in place of the composition's." },
  height: { value: "<px>", description: "The height, in place of the composition's." },
  fps: { value: "<n>", description: "Frames per second, a whole number, in place of the composition's. The number of frames stays the same." },
  duration: { value: "<frames>", description: "The length in frames, in place of the composition's." },
  dpr: { value: "1|2", description: "Pixels a `Stage` draws per px of the composition along each axis, unless it sets its own. Default 2; 1 is faster and less sharp." },
  flag: { value: "<name>", repeat: true, description: "Adds a name to `renderEnv().flags`, for switches of your own." },
  "out-dir": { value: "<dir>", description: "The folder for the files of `writeOutput`, which needs it. A `manifest.json` there that Oxtrope did not write is an error." },
  "min-memory": {
    value: "<MiB>",
    description: "Ends the run before the first frame, with exit code 5, when less memory than this can be used for it. Default 2048.",
  },
} as const satisfies Command["flags"];

const SCALE = {
  scale: { value: "<factor>", description: "Makes the output larger or smaller than the composition, whose layout stays the same: `0.5` halves both sides. Default 1." },
} as const satisfies Command["flags"];

const DEBUG = {
  "dump-layers": { value: "<dir>", description: "Writes the layers and `Stage` pictures of each frame as separate PNGs, to find the one that is wrong. Each frame has a folder of its own, where the files of an earlier run are replaced; one with other files that this option did not make is an error." },
  record: { value: "<dir>", description: "Records the frames for `oxtrope replay`, each in a folder of its own, where the files of an earlier run are replaced; one with other files that this option did not make is an error." },
  profile: { value: "<out.jsonl>", description: "Writes the times and the memory use of each frame, one line of JSON per frame." },
  trace: { value: "<out.json>", description: "Writes the times as a timeline in the Chrome Trace format." },
  "gl-trace": { value: "<file>", description: "Writes every WebGL call and its error, which is slow. No `Stage`, no file." },
} as const satisfies Command["flags"];

export const COMMANDS = {
  render: {
    description: "Renders a composition into an MP4 with its sound, or as raw frames for another program. While another one runs on this machine it waits, unless `renderSlots` of the configuration allows more.",
    arguments: {
      "<entry>": ENTRY,
      "<id>": ID,
      "<out.mp4>": "The file to write, missing folders included; its name must end in `.mp4`. The video's width and height, after `--scale`, must be even. With `--raw-rgba` leave it out.",
    },
    flags: {
      ...SCENE,
      "every-nth-frame": { value: "<n>", description: "Takes only every n-th of the frames. Above 1 it is refused for an MP4 with sound." },
      ...SCALE,
      codec: { value: "h264|hevc|x264", description: "How the video is encoded. Default `h264`; `x264` is H.264 made by `ffmpeg`, which must be installed with libx264." },
      quality: { value: "<0..1>", description: "The quality with `h264` and `hevc`; higher is better, in a larger file. Default 0.75, less with `--encode-preset=draft`; with `h264`, 0.85 keeps more faint detail in very dark scenes." },
      crf: { value: "<0..51>", description: "The quality with `x264`; lower is better. Default 18." },
      "encode-preset": { value: "draft|final", description: "`draft` encodes faster, with a worse picture for its size. Default `final`." },
      "pixel-format": { value: "yuv420p|yuv420p10le", description: "`yuv420p10le` is 10-bit color, only with `--codec=hevc`. Default `yuv420p`." },
      audio: {
        value: "<file>[@<frame>]", repeat: true,
        description: "Adds a sound file, from that frame of the composition or from its start. The composition's own `audio` is then left out.",
      },
      json: { description: "Prints a report as JSON at the end: the file, the number of frames, the highest memory use and the font files used. `emit` is then refused." },
      "raw-rgba": {
        description: "Writes the frames to the standard output instead of an MP4: 4 bytes per pixel (RGBA, alpha not premultiplied), row by row, without sound. `emit`, `--json` and the flags of the MP4 are then refused.",
      },
      transparent: { description: "Keeps transparency instead of drawing on black. Only with `--raw-rgba`: an MP4 has none." },
      ...PROJECT,
      ...DEBUG,
    },
    example: {
      title: "A transparent video, as ProRes 4444 made by `ffmpeg`. The size and the frame rate are those of the composition",
      code: "npx oxtrope render src/index.tsx Intro --raw-rgba --transparent |\n" +
        "  ffmpeg -f rawvideo -pix_fmt rgba -s 1920x1080 -r 30 -i - \\\n    -c:v prores_ks -pix_fmt yuva444p10le out.mov",
    },
  },
  still: {
    description: "Draws one or more frames of a composition as PNGs.",
    arguments: {
      "<entry>": ENTRY,
      "<id>": ID,
      "<out.png>": "The file to write, missing folders included. For several frames its name holds `{frame}`, or `{frame:04}` for numbers of 4 digits.",
    },
    flags: {
      frame: { value: "<a,b,c>", description: "The frames to draw, in this order. Default 0. Not together with `--frames` or `--every-nth-frame`." },
      ...SCENE,
      ...SCALE,
      transparent: { description: "Keeps transparency instead of drawing on black." },
      ...PROJECT,
      ...DEBUG,
    },
  },
  compositions: {
    description: "Lists the compositions with their size, frame rate and length.",
    arguments: { "<entry>": ENTRY },
    flags: {
      json: { description: "Prints JSON for scripts: a list of `{ id, fps, width, height, frames }`. The text without it may change." },
      ...PROJECT,
    },
  },
  run: {
    description: "Runs a composition without drawing it, for what it writes with `writeOutput` and `emit`.",
    arguments: { "<entry>": ENTRY, "<id>": ID },
    flags: {
      gpu: { value: "none", required: true, description: "The only way to run it." },
      ...SCENE,
      ...PROJECT,
    },
  },
  diff: {
    description: "Measures how much two PNGs of the same size differ. The numbers for single pixels leave out shifts of one pixel, and the exit code does not depend on the result.",
    arguments: { "<a.png>": "The picture to compare with.", "<b.png>": "The picture to check." },
    flags: {
      json: {
        required: true,
        description: "Prints the result as JSON. `ssim` (1 when equal, `null` for a side under 8 px) and `psnr` (dB, `null` when equal) rate the whole picture. Of the differences of single pixels, 0 to 255, `p99` is the 99th percentile, `pct_over_12` the percentage over 12 and `largest_cluster_over_12` the pixels in the largest patch over 12.",
      },
      "diff-out": { value: "<d.png>", description: "Writes a picture with the differences marked." },
    },
  },
  replay: {
    description: "Draws the frames of a recording again as PNGs, without running the scene.",
    arguments: { "<record-dir>": "The folder written by `--record`." },
    flags: { out: { value: "<file>", description: "The PNG to write; for several frames its name holds `{frame}`. Default `replay/{frame}.png` in that folder." } },
  },
  "--version": {
    description: "Prints the version.",
    arguments: {},
    flags: { json: { description: "Prints it as JSON, for scripts." } },
  },
} as const satisfies Readonly<Record<string, Command>>;

/** The flags of the launcher itself. */
export const EVERYWHERE = {
  "--help": "Prints the arguments and flags of the command.",
  "--inspect[=<port>]": "Opens the scene's JavaScript to a debugger, such as the one of Chrome. Only for commands that load a scene.",
} as const;

export const STREAMS =
  "The standard output holds only results: what `compositions`, `--version` and `--json` print, the lines of `emit` and the " +
  "frames of `--raw-rgba`. Messages and errors, `console.log` in a scene too, go to the standard error. " +
  "A `still` or `render` that succeeds says nothing. Unfinished files are in the folder `.oxtrope-tmp` beside the result, " +
  "which stays there empty: keep it out of git.";

/** The exit codes with the names that errors and descriptions use. */
export const EXITS: readonly (readonly [codes: string, names: string, description: string])[] = [
  ["0", "", "Done."],
  ["1", "`OX_SCENE`", "The scene is wrong or threw an error."],
  ["2", "`OX_USAGE`", "A wrong flag, configuration or call, or something not supported."],
  ["3", "`OX_GPU`", "The GPU failed, or a shader did not compile."],
  ["4", "`OX_ENCODER`, `OX_IO`", "Encoding the video or writing a file failed, such as on a full disk."],
  ["5", "`OX_MEMORY`", "Not enough memory."],
  ["6", "`OX_INTERNAL`", "A bug in the engine; please report it."],
  ["130, 143", "`OX_SIGINT`, `OX_SIGTERM`", "Stopped from outside, such as by Ctrl-C."],
];

/** `--name=<value>`, as the help and the page show it. */
export const flagSyntax = (name: string, flag: Flag): string => `--${name}${flag.value === undefined ? "" : `=${flag.value}`}`;

export const flagText = (flag: Flag): string => flag.description + (flag.repeat === true ? " Can be repeated." : "");

/** `oxtrope <name> <arguments> <required flags> [flags]`. */
export function usageOf(name: keyof typeof COMMANDS): string {
  const command: Command = COMMANDS[name];
  const flags = Object.entries(command.flags);
  const required = flags.filter(([, f]) => f.required === true).map(([n, f]) => flagSyntax(n, f));
  return ["oxtrope", name, ...Object.keys(command.arguments), ...required, ...(flags.length > required.length ? ["[flags]"] : [])].join(" ");
}

const WIDTH = 100;

/** `text` without backticks, in lines that begin with `indent`. */
function wrap(text: string, indent = ""): string {
  let out = "", line = indent;
  for (const word of text.replaceAll("`", "").split(" ")) {
    if (line.length + word.length > WIDTH && line !== indent) {
      out += line.trimEnd() + "\n";
      line = indent;
    }
    line += word + " ";
  }
  return out + line.trimEnd() + "\n";
}

/** A titled list: each name on a line, its text below. */
const list = (title: string, items: readonly (readonly [string, string])[]): string =>
  items.length === 0 ? "" : `\n${title}:\n${items.map(([name, text]) => `  ${name}\n${wrap(text, "      ")}`).join("")}`;

/** What `oxtrope --help` prints, or `oxtrope <name> --help`. */
export function help(name?: keyof typeof COMMANDS): string {
  if (name === undefined)
    return "Renders videos from React components.\n" +
      list("Commands", (Object.keys(COMMANDS) as (keyof typeof COMMANDS)[]).map((n) => [usageOf(n), COMMANDS[n].description])) +
      list("General flags", Object.entries(EVERYWHERE)) +
      `\nExit codes:\n${EXITS.map(([codes, , text]) => `  ${codes.padEnd(10)}${text}\n`).join("")}` +
      `\n${wrap(STREAMS)}` +
      "\nDocumentation of this version: node_modules/@oxtrope/react/docs/index.md\n";
  const command: Command = COMMANDS[name];
  return `usage: ${usageOf(name)}\n\n${wrap(command.description)}` +
    list("Arguments", Object.entries(command.arguments)) +
    list("Flags", Object.entries(command.flags).map(([n, f]) => [flagSyntax(n, f), flagText(f)])) +
    (command.example === undefined ? "" : `\n${wrap(`${command.example.title}:`)}${command.example.code.replace(/^/gm, "  ")}\n`);
}
