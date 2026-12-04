#!/usr/bin/env node
import manifest from "../package.json" with { type: "json" };
import { help, parseCommand, UsageError } from "./cli/args.ts";
import { runCommand } from "./cli/commands.ts";
import { terminalText } from "./cli/terminal.ts";

async function main(): Promise<number> {
  const invocation = parseCommand(process.argv.slice(2));
  switch (invocation.kind) {
    case "help":
      process.stdout.write(help(invocation.command));
      return invocation.exitCode;
    case "version":
      process.stdout.write(`ioa ${manifest.version}\n`);
      return 0;
    case "command":
      return runCommand(invocation);
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (error: unknown) => {
    process.stderr.write(`${terminalText(error instanceof Error ? error.message : String(error))}\n`);
    if (error instanceof UsageError || (error as NodeJS.ErrnoException | null)?.code?.startsWith("ERR_PARSE_ARGS")) {
      const command = error instanceof UsageError && error.command !== undefined ? ` ${error.command}` : "";
      process.stderr.write(`Run ioa${command} --help for usage.\n`);
    }
    process.exitCode = error instanceof UsageError ? 2 : 1;
  },
);
