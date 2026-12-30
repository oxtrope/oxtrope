#!/usr/bin/env node
// The `oxtrope` command, run by its path or by the `bin` of `@oxtrope/react`. `--help` is answered here, before the launcher loads the engine's addon.
import { COMMANDS, help } from "./commands.ts";
import { writeAll } from "./streams.ts";

const args = process.argv.slice(2);
// Without a command, or after one; an unknown command is the launcher's error.
const command = args.find((a) => a !== "--help" && !/^--inspect(?:=|$)/.test(a));
const known = (name: string): name is keyof typeof COMMANDS => Object.hasOwn(COMMANDS, name);

if (args.includes("--help") && (command === undefined || known(command))) writeAll(1, help(command));
else await import("./launcher.ts");
