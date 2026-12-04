import { parseArgs } from "node:util";
import { DEFAULT_PAUSE_MS, MAX_PAUSE_MS } from "../supervisor/state.ts";

const options = {
  config: { type: "string", short: "c" },
  target: { type: "string", short: "t" },
  business: { type: "string" },
  probe: { type: "boolean" },
  "all-records": { type: "boolean" },
  runtime: { type: "boolean" },
  limit: { type: "string", short: "n" },
  ttl: { type: "string" },
  human: { type: "boolean" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
} as const;

const optionHelp = {
  config: "-c, --config <path>   Use this configuration JSON",
  target: "-t, --target <name>   Select a target",
  business: "    --business <name> Select a business",
  probe: "    --probe           Run read-only preflight probes",
  "all-records": "    --all-records     Emit every watch cycle, including healthy heartbeats",
  runtime: "    --runtime         Inspect watch startup configuration without loading a config",
  limit: "-n, --limit <n>       Show up to this many records (1–500, default: 20)",
  ttl: "    --ttl <duration>  Pause for whole minutes or hours (default: 30m, max: 2h)",
  human: "    --human           Print human-readable output",
  json: "    --json            Print structured output (NDJSON for watch)",
  help: "-h, --help            Show help",
  version: "-V, --version         Show the IOA version",
} satisfies Record<keyof typeof options, string>;

type CommandSpec = {
  usage: string;
  summary: string;
  options: readonly (keyof typeof options)[];
  details?: string;
};

const commands = {
  validate: {
    usage: "[--config <path>] [--probe] [--target <name>]",
    summary: "Validate configuration and optionally run read-only probes.",
    options: ["config", "probe", "target"],
  },
  list: {
    usage: "[--config <path>]",
    summary: "List configured targets and businesses, with Watch coverage.",
    options: ["config"],
    details: "Non-interactive default: legacy target TSV. Use --json for targets and businesses.",
  },
  tools: {
    usage: "",
    summary: "List registered Read, Test, and Write tools.",
    options: [],
  },
  probe: {
    usage: "[--config <path>] --target <name>",
    summary: "Run one read-only health probe. Exit 0 when healthy, 1 otherwise.",
    options: ["config", "target"],
  },
  diagnose: {
    usage: "[--config <path>] (--target <name> | --business <name>)",
    summary: "Run bounded read-only diagnosis for one target or business.",
    options: ["config", "target", "business"],
    details: "Exit 0 on healthy, 1 on unhealthy, 2 on indeterminate or interrupted.",
  },
  handle: {
    usage: "[--config <path>] (--target <name> | --business <name>)",
    summary: "Run one supervised target or business recovery cycle.",
    options: ["config", "target", "business"],
    details: "Target: exit 0 on healthy/recovered/resolved_externally/stopped, 1 on escalated/unknown.\n"
      + "Business: exit 0 on healthy, 1 on unhealthy, 2 on indeterminate or interrupted.",
  },
  watch: {
    usage: "[--config <path>] [--target <name>] [--all-records]",
    summary: "Run periodic monitoring until SIGINT or SIGTERM.",
    options: ["config", "target", "all-records"],
  },
  deploy: {
    usage: "--config <path> [--probe]",
    summary: "Install or update the macOS watch service from a candidate config.",
    options: ["config", "probe"],
  },
  status: {
    usage: "([--config <path>] [--target <name>] | --runtime)",
    summary: "Inspect persisted target state or the watch runtime.",
    options: ["config", "target", "runtime"],
  },
  pause: {
    usage: "[--config <path>] --target <name> [--ttl <duration>]",
    summary: "Pause automated actions for one target. Exit 3 if busy.",
    options: ["config", "target", "ttl"],
  },
  resume: {
    usage: "[--config <path>] --target <name>",
    summary: "Clear the maintenance pause for one target. Exit 3 if busy.",
    options: ["config", "target"],
  },
  incidents: {
    usage: "[--target <name>] [--limit <n>]",
    summary: "Inspect recent incident records, newest first.",
    options: ["target", "limit"],
  },
} satisfies Record<string, CommandSpec>;

export type Command = keyof typeof commands;

export function help(command?: Command): string {
  if (command !== undefined) {
    const spec: CommandSpec = commands[command];
    return `${spec.summary}\n\nUsage: ioa ${[command, spec.usage, "[--human | --json]"].filter(Boolean).join(" ")}\n`
      + (spec.details === undefined ? "" : `\n${spec.details}\n`)
      + `\nOptions:\n${([...spec.options, "human", "json", "help"] as const).map((name) => `  ${optionHelp[name]}`).join("\n")}\n`;
  }
  return "intelligent-operations\n\nUsage: ioa <command> [options]\n\nCommands:\n"
    + Object.entries(commands).map(([name, spec]) => `  ${name.padEnd(10)} ${spec.summary}`).join("\n")
    + `\n\nOptions:\n  ${optionHelp.help}\n  ${optionHelp.version}\n`
    + "\nRun ioa <command> --help for command options.\n"
    + "Terminal output defaults to a summary. Use --json for structured output.\n"
    + "Use ioa status --runtime to find the active watch configuration. Use -c to select a config explicitly.\n"
    + "Equivalent checkout entry point: node src/cli.ts\n"
    + "State directory: IOA_STATE_DIR (default: ~/.intelligent-operations).\n";
}

export class UsageError extends Error {
  readonly command?: Command;

  constructor(message: string, command?: Command) {
    super(message);
    this.command = command;
  }
}

export function parseCommand(argv: string[]) {
  const parsed = parseArgs({ args: argv, allowPositionals: true, options });
  const { positionals, values } = parsed;
  const name = positionals[0];
  if (name !== undefined && !Object.hasOwn(commands, name)) {
    throw new UsageError(`unknown command: ${name}`);
  }
  const command = name as Command | undefined;
  const fail = (message: string): never => { throw new UsageError(message, command); };

  if (positionals.length > 1) fail(`unexpected argument: ${positionals.slice(1).join(" ")}`);
  for (const [option, value] of Object.entries(values)) {
    if (option === "help") continue;
    if (option === "version") {
      if (command !== undefined) fail("--version is a global option");
      continue;
    }
    if (option === "human" || option === "json") {
      if (command === undefined) fail(`--${option} requires a command`);
      continue;
    }
    const key = option as keyof typeof options;
    const spec: CommandSpec | undefined = command === undefined ? undefined : commands[command];
    if (!spec?.options.includes(key)) {
      const owners = Object.entries<CommandSpec>(commands).filter(([, entry]) => entry.options.includes(key));
      fail(`--${option} requires ${owners.map(([owner]) => owner).join(" or ")}`);
    }
    if (typeof value === "string" && value.trim() === "") fail(`--${option} requires a non-empty value`);
  }
  if (values.help && values.version) fail("--help and --version cannot be used together");
  if (values.human && values.json) fail("--human and --json cannot be used together");
  if (values.version) return { kind: "version" } as const;
  if (values.help || command === undefined) return { kind: "help", command, exitCode: values.help ? 0 : 2 } as const;

  if (values.runtime && (values.config !== undefined || values.target !== undefined)) {
    fail("--runtime requires status without --config or --target");
  }
  if (command === "diagnose" || command === "handle") {
    if ((values.target === undefined) === (values.business === undefined)) {
      fail(`${command} requires exactly one of --target or --business`);
    }
  } else if (["probe", "pause", "resume"].includes(command) && values.target === undefined) {
    fail("missing --target");
  }
  if (command === "deploy" && values.config === undefined) fail("deploy requires --config");

  const limit = Number(values.limit ?? "20");
  if (values.limit !== undefined && (!/^\d+$/.test(values.limit) || limit < 1 || limit > 500)) {
    fail("invalid --limit (must be an integer between 1 and 500)");
  }
  const duration = /^(\d+)(m|h)$/.exec(values.ttl ?? "");
  const ttlMs = values.ttl === undefined ? DEFAULT_PAUSE_MS : duration === null ? 0
    : Number(duration[1]) * (duration[2] === "h" ? 3_600_000 : 60_000);
  if (ttlMs <= 0 || ttlMs > MAX_PAUSE_MS) fail("invalid --ttl (use whole minutes or hours between 1m and 2h)");

  return { kind: "command", command, values, limit, ttlMs } as const;
}

export type Invocation = Extract<ReturnType<typeof parseCommand>, { kind: "command" }>;
