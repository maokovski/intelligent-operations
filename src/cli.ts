import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { probe } from "./monitor/probe.ts";
import { handleTarget } from "./supervisor/handle.ts";

const USAGE = `intelligent-operations

Usage:
  node src/cli.ts list   --config <path>
  node src/cli.ts probe  --config <path> --target <name>
  node src/cli.ts handle --config <path> --target <name>

Commands:
  list     Show configured targets and whether recovery is authorized.
  probe    Run one read-only health probe; exit 0 when healthy.
  handle   Run one incident loop (probe, recovery, verification, record);
           exit 0 on healthy/recovered/stopped, 1 on escalated/unknown.

Options:
  -c, --config <path>   Target configuration JSON (default: config/targets.json)
  -t, --target <name>   Target name for probe/handle
  -h, --help            Show this help

State is stored outside the repository (IOA_STATE_DIR, default ~/.intelligent-operations).
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", short: "c" },
      target: { type: "string", short: "t" },
      help: { type: "boolean", short: "h" },
    },
  });

  const command = positionals[0];
  if (values.help === true || command === undefined) {
    process.stdout.write(USAGE);
    return command === undefined && values.help !== true ? 2 : 0;
  }

  const configPath = values.config ?? "config/targets.json";
  const config = await loadConfig(configPath);

  if (command === "list") {
    for (const target of config.targets) {
      const mode = target.recovery?.allowed === true ? "restart:authorized" : "read-only";
      process.stdout.write(`${target.name}\t${target.probe.url}\t${mode}\n`);
    }
    return 0;
  }

  if (command === "probe" || command === "handle") {
    const targetName = values.target;
    if (targetName === undefined) {
      process.stderr.write("missing --target\n");
      return 2;
    }
    const target = config.targets.find((candidate) => candidate.name === targetName);
    if (target === undefined) {
      process.stderr.write(`unknown target: ${targetName}\n`);
      return 2;
    }

    if (command === "probe") {
      const result = await probe(target);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ok ? 0 : 1;
    }

    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      const record = await handleTarget(target, { signal: controller.signal });
      process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
      return record.outcome === "escalated" || record.outcome === "unknown" ? 1 : 0;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  process.stderr.write(`unknown command: ${command}\n`);
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
