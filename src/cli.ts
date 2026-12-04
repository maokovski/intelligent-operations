import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { loadConfig } from "./config.ts";
import { createLaunchAgentService } from "./deploy/launch-agent.ts";
import { deployWatch } from "./deploy/watch.ts";
import { diagnoseLocalTarget } from "./diagnostics/local.ts";
import { diagnoseBusiness, handleBusiness } from "./diagnostics/business.ts";
import { bindSupervisedWrite } from "./diagnostics/supervised-write.ts";
import { defaultStateDir, readRecentIncidents } from "./incidents/store.ts";
import { describeProbe, probe } from "./monitor/probe.ts";
import { readWatchRuntime, startWatchRuntime } from "./monitor/watch-runtime.ts";
import { watchTargets } from "./monitor/watcher.ts";
import { activeDeadline } from "./supervisor/classifier.ts";
import { handleTarget } from "./supervisor/handle.ts";
import { DEFAULT_PAUSE_MS, MAX_PAUSE_MS, readTargetLockStatus, readTargetState, setTargetPause } from "./supervisor/state.ts";
import type { IncidentRecord, TargetConfig } from "./types.ts";
import { readPendingAlerts } from "./verification/notifier.ts";

const USAGE = `intelligent-operations

Usage:
  node src/cli.ts validate  --config <path> [--probe] [--target <name>]
  node src/cli.ts list      --config <path>
  node src/cli.ts probe     --config <path> --target <name>
  node src/cli.ts diagnose  --config <path> (--target <name> | --business <name>)
  node src/cli.ts handle    --config <path> (--target <name> | --business <name>)
  node src/cli.ts watch     --config <path> [--target <name>] [--all-records]
  node src/cli.ts deploy    --config <path> [--probe]
  node src/cli.ts status    --config <path> [--target <name>]
  node src/cli.ts status    --runtime
  node src/cli.ts pause     --config <path> --target <name> [--ttl <duration>]
  node src/cli.ts resume    --config <path> --target <name>
  node src/cli.ts incidents [--target <name>] [--limit <n>]

Commands:
  validate   Validate config schema, capability catalog, and optional read-only probes.
  list       Show configured targets and whether recovery is authorized.
  probe      Run one read-only health probe; exit 0 when healthy.
  diagnose   Run bounded read-only checks for a configured target or business.
  handle     Run one target incident loop or one supervised business composition.
             With --target, exit 0 on healthy/recovered/resolved_externally/stopped, 1 on escalated/unknown.
             With --business, exit 0 on healthy, 1 on unhealthy, 2 on indeterminate or interrupted.
  watch      Run periodic monitoring loops until SIGINT or SIGTERM.
  deploy     Install or update the macOS watch service from a candidate config.
  status     Inspect persisted state, or use --runtime for live watch configuration.
  pause      Pause automated actions for one target; exit 3 if busy (retry).
  resume     Clear the maintenance pause; exit 3 if busy (retry).
  incidents  Inspect recent incident records (newest first).

Options:
  -c, --config <path>   Target configuration JSON (default: config/targets.json)
  -t, --target <name>   Target name filter
      --business <name> Select a configured business for diagnose or handle
      --probe           Run read-only preflight probes for validate or deploy
      --all-records     Emit every watch cycle to stdout, including healthy heartbeats
      --runtime         Read watch startup configuration from IOA_STATE_DIR
  -n, --limit <n>       Maximum incident records to show (1-500, default: 20)
      --ttl <duration>  Pause duration in whole minutes or hours (default: 30m, max: 2h)
  -h, --help            Show this help

State is stored outside the repository (IOA_STATE_DIR, default ~/.intelligent-operations).
`;

function selectTargets(targets: TargetConfig[], targetName?: string): TargetConfig[] | null {
  if (targetName === undefined) {
    return targets;
  }
  const match = targets.find((candidate) => candidate.name === targetName);
  return match === undefined ? null : [match];
}

function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined) {
    return 20;
  }
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
    return null;
  }
  return parsed;
}

function parsePauseTtl(raw: string | undefined): number | null {
  if (raw === undefined) {
    return DEFAULT_PAUSE_MS;
  }
  const parts = /^(\d+)(m|h)$/.exec(raw);
  if (parts === null) {
    return null;
  }
  const durationMs = Number(parts[1]) * (parts[2] === "h" ? 3_600_000 : 60_000);
  return durationMs > 0 && durationMs <= MAX_PAUSE_MS ? durationMs : null;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", short: "c" },
      target: { type: "string", short: "t" },
      business: { type: "string" },
      probe: { type: "boolean" },
      "all-records": { type: "boolean" },
      runtime: { type: "boolean" },
      limit: { type: "string", short: "n" },
      ttl: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  const command = positionals[0];
  if (values.help === true || command === undefined) {
    process.stdout.write(USAGE);
    return command === undefined && values.help !== true ? 2 : 0;
  }

  if (values.ttl !== undefined && command !== "pause") {
    process.stderr.write("--ttl requires pause\n");
    return 2;
  }

  if (values["all-records"] === true && command !== "watch") {
    process.stderr.write("--all-records requires watch\n");
    return 2;
  }

  const handlingBusiness = command === "handle" && values.business !== undefined;
  if (values.business !== undefined && command !== "diagnose" && !handlingBusiness) {
    process.stderr.write("--business requires diagnose or handle\n");
    return 2;
  }

  if (values.runtime === true) {
    // The runtime view uses the daemon's snapshot without reading the caller's config.
    if (command !== "status" || values.config !== undefined || values.target !== undefined) {
      process.stderr.write("--runtime requires status without --config or --target\n");
      return 2;
    }
    const stateDir = defaultStateDir();
    const runtime = await readWatchRuntime(stateDir);
    process.stdout.write(`${JSON.stringify({ stateDir, ...runtime }, null, 2)}\n`);
    return 0;
  }

  if (command === "incidents") {
    const limit = parseLimit(values.limit);
    if (limit === null) {
      process.stderr.write("invalid --limit (must be an integer between 1 and 500)\n");
      return 2;
    }
    const stateDir = defaultStateDir();
    const incidents = await readRecentIncidents(stateDir, { target: values.target, limit });
    process.stdout.write(
      `${JSON.stringify({ stateDir, count: incidents.length, incidents }, null, 2)}\n`,
    );
    return 0;
  }

  if ((command === "diagnose" || handlingBusiness) && (
    positionals.length !== 1 || (values.target === undefined) === (values.business === undefined)
    || (values.target ?? values.business) === "" || values.probe || values.limit !== undefined
  )) {
    process.stderr.write(`${command} requires exactly one of --target or --business\n`);
    return 2;
  }

  if (command === "deploy") {
    if (values.config === undefined || values.target !== undefined) {
      process.stderr.write("deploy requires --config and deploys all configured targets\n");
      return 2;
    }
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      const result = await deployWatch({
        configPath: values.config,
        stateDir: defaultStateDir(),
        probeTargets: values.probe,
        signal: controller.signal,
      }, createLaunchAgentService());
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  const configPath = values.config ?? "config/targets.json";
  const config = await loadConfig(configPath);

  if (command === "diagnose" || handlingBusiness) {
    const target = config.targets.find(({ name }) => name === values.target);
    const business = config.businesses?.find(({ name }) => name === values.business);
    if (handlingBusiness && business !== undefined && business.write === undefined) {
      process.stderr.write("business has no Write binding\n");
      return 2;
    }
    const run = target !== undefined ? (signal: AbortSignal) => diagnoseLocalTarget(target, config.targets, { signal })
      : business !== undefined ? (signal: AbortSignal) => handlingBusiness
        ? handleBusiness(business, config.targets, bindSupervisedWrite, { signal })
        : diagnoseBusiness(business, config.targets, { signal }) : undefined;
    if (run === undefined) {
      process.stderr.write(values.business === undefined ? "unknown diagnosis target\n"
        : handlingBusiness ? "unknown recovery business\n" : "unknown diagnosis business\n");
      return 2;
    }
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      const report = await run(controller.signal);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (report.stopReason === "cancelled" || report.stopReason === "timeout") return 2;
      const verdict = report.recovery ?? report.verdict;
      return verdict === "healthy" ? 0 : verdict === "unhealthy" ? 1 : 2;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  if (command === "validate") {
    const selected = selectTargets(config.targets, values.target);
    if (selected === null) {
      process.stderr.write(`unknown target: ${values.target}\n`);
      return 2;
    }

    const describeTarget = (target: TargetConfig) => ({
      target: target.name,
      probeKind: target.probe.kind ?? "http",
      probe: describeProbe(target.probe),
      dependsOn: target.dependsOn ?? [],
      authorized: target.recovery?.allowed === true,
      ...(target.probe.kind === "composite" ? {
        probePlan: {
          mode: target.probe.mode,
          intervalMs: target.probe.intervalMs ?? 30_000,
          checks: target.probe.checks.map(({ id, probe }) => ({
            id, kind: probe.kind ?? "http", timeoutMs: probe.timeoutMs ?? 3000,
          })),
        },
      } : {}),
      ...(target.verification?.probe === undefined ? {} : {
        verificationPlan: {
          probeKind: target.verification.probe.kind ?? "http",
          timeoutMs: target.verification.probe.timeoutMs ?? 3000,
          attempts: target.verification.attempts ?? 5,
          delayMs: target.verification.delayMs ?? 1000,
        },
      }),
    });
    if (values.probe !== true) {
      process.stdout.write(
        `${JSON.stringify(
          {
            valid: true,
            configPath,
            targetCount: selected.length,
            targets: selected.map(describeTarget),
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      const results = [];
      let probesOk = true;
      for (const target of selected) {
        if (controller.signal.aborted) {
          probesOk = false;
          break;
        }
        const probeResult = await probe(target, { signal: controller.signal });
        if (!probeResult.ok) {
          probesOk = false;
        }
        results.push({
          ...describeTarget(target),
          probeResult,
        });
      }
      process.stdout.write(
        `${JSON.stringify(
          {
            valid: true,
            configPath,
            targetCount: selected.length,
            probesOk,
            targets: results,
          },
          null,
          2,
        )}\n`,
      );
      return probesOk ? 0 : 1;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  if (command === "list") {
    for (const target of config.targets) {
      const mode = target.recovery?.allowed === true ? "restart:authorized" : "read-only";
      process.stdout.write(`${target.name}\t${describeProbe(target.probe)}\t${mode}\n`);
    }
    return 0;
  }

  if (command === "status") {
    const selected = selectTargets(config.targets, values.target);
    if (selected === null) {
      process.stderr.write(`unknown target: ${values.target}\n`);
      return 2;
    }
    const stateDir = defaultStateDir();
    // State is keyed by target name and may have been recorded under a different config.
    const nowMs = Date.now();
    const targets = [];
    for (const target of selected) {
      const [result, lockStatus] = await Promise.all([
        readTargetState(target.name, stateDir),
        readTargetLockStatus(target.name, stateDir),
      ]);
      const state = result.status === "available" ? result.state : undefined;
      const missing = result.status === "missing";
      const probeKind = target.probe.kind ?? "http";
      targets.push({
        target: target.name,
        probeKind,
        probe: describeProbe(target.probe),
        ...(target.probe.kind === undefined || target.probe.kind === "http"
          ? { url: target.probe.url }
          : {}),
        dependsOn: target.dependsOn ?? [],
        intervalMs: target.probe.intervalMs ?? 30_000,
        authorized: target.recovery?.allowed === true,
        policy: {
          severity: target.policy?.severity ?? "medium",
          priority: target.policy?.priority ?? "P2",
          handler: target.policy?.handler ?? "deterministic",
        },
        stateStatus: result.status,
        lockStatus,
        lifecycle: state?.lifecycle ?? (missing ? "idle" : null),
        consecutiveFailures: state?.consecutiveFailures ?? (missing ? 0 : null),
        openIncidentId: state?.openIncidentId ?? null,
        cooldownUntil: state?.cooldownUntil ?? null,
        paused: state === undefined ? (missing ? false : null) : activeDeadline(state.pausedUntil, nowMs) !== undefined,
        pausedUntil: state?.pausedUntil ?? null,
        lastUnknownAt: state?.lastUnknownAt ?? null,
        actionReviewRequiredAt: state?.actionReviewRequiredAt ?? null,
        lastOutcome: state?.lastOutcome ?? null,
        lastProbeAt: state?.lastProbeAt ?? null,
        ...(probeKind === "composite" ? { lastCompositeProbe: state?.lastCompositeProbe ?? null } : {}),
      });
    }
    const allAlerts = await readPendingAlerts(stateDir);
    const alerts =
      values.target === undefined
        ? allAlerts
        : allAlerts.filter((alert) => alert.target === values.target);

    process.stdout.write(
      `${JSON.stringify(
        {
          stateDir,
          configPath: resolve(configPath),
          targets,
          pendingAlerts: { count: alerts.length, items: alerts },
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  if (command === "watch") {
    const selected = selectTargets(config.targets, values.target);
    if (selected === null) {
      process.stderr.write(`unknown target: ${values.target}\n`);
      return 2;
    }
    if (selected.length === 0) {
      process.stderr.write("no targets configured for watch\n");
      return 2;
    }
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    const reportRuntimeError = (error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[watch:runtime] ${msg}\n`);
    };
    let stopRuntime: (() => Promise<void>) | undefined;
    try {
      stopRuntime = await startWatchRuntime(defaultStateDir(), configPath, selected, reportRuntimeError)
        .catch(reportRuntimeError) ?? undefined;
      const writeRecord = (record: IncidentRecord) => {
        process.stdout.write(`${JSON.stringify(record)}\n`);
      };
      await watchTargets(
        { targets: selected },
        {
          allTargets: config.targets,
          signal: controller.signal,
          ...(values["all-records"] === true ? { onRecord: writeRecord } : { onIncident: writeRecord }),
          onError: (target, error) => {
            const msg = error instanceof Error ? error.message : String(error);
            process.stderr.write(`[watch:${target.name}] ${msg}\n`);
          },
        },
      );
      return 0;
    } finally {
      await stopRuntime?.().catch(reportRuntimeError);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  if (command === "probe" || command === "handle" || command === "pause" || command === "resume") {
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

    if (command === "pause" || command === "resume") {
      if (positionals.length !== 1 || values.probe !== undefined || values.limit !== undefined) {
        process.stderr.write("unexpected maintenance arguments\n");
        return 2;
      }
      const ttlMs = command === "pause" ? parsePauseTtl(values.ttl) : null;
      if (command === "pause" && ttlMs === null) {
        process.stderr.write("invalid --ttl (use whole minutes or hours between 1m and 2h)\n");
        return 2;
      }
      const result = await setTargetPause(target.name, ttlMs);
      process.stdout.write(JSON.stringify(result) + "\n");
      return result.status === "busy" ? 3 : 0;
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
      const record = await handleTarget(target, {
        allTargets: config.targets,
        signal: controller.signal,
      });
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
