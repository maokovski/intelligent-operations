import { resolve } from "node:path";
import type { Invocation } from "./args.ts";
import { selectConfig } from "./config.ts";
import { diagnosisLines, outputFormat, validationLines, writeResult, writeRuntimeStatus, writeTargetStatus } from "./output.ts";
import { configurationLines, discoverConfiguration, toolLines } from "./discovery.ts";
import { incidentLines, incidentSummary, probeSummary } from "./incident-output.ts";
import { localTime, terminalText } from "./terminal.ts";
import { readTargetStatus } from "./target-status.ts";
import { createLaunchAgentService } from "../deploy/launch-agent.ts";
import { deployWatch } from "../deploy/watch.ts";
import { diagnoseLocalTarget } from "../diagnostics/local.ts";
import { diagnoseBusiness, handleBusiness } from "../diagnostics/business.ts";
import { defaultStateDir, readRecentIncidents } from "../incidents/store.ts";
import { describeProbe, probe } from "../monitor/probe.ts";
import { readWatchRuntime, startWatchRuntime } from "../monitor/watch-runtime.ts";
import { watchTargets } from "../monitor/watcher.ts";
import { handleTarget } from "../supervisor/handle.ts";
import { setTargetPause } from "../supervisor/state.ts";
import { bindRegisteredWrite } from "../tools/binding.ts";
import { describeRegisteredTools } from "../tools/registry.ts";
import type { IncidentRecord, TargetConfig } from "../types.ts";
import { readPendingAlerts } from "../verification/notifier.ts";

function selectTargets(targets: TargetConfig[], targetName?: string): TargetConfig[] | null {
  if (targetName === undefined) {
    return targets;
  }
  const match = targets.find((candidate) => candidate.name === targetName);
  return match === undefined ? null : [match];
}

export async function runCommand(invocation: Invocation): Promise<number> {
  const { command, values, limit, ttlMs } = invocation;
  const format = outputFormat(values);
  if (command === "tools") {
    writeResult(format, describeRegisteredTools(), toolLines);
    return 0;
  }
  if (values.runtime === true) {
    // The runtime view uses the daemon's snapshot without reading the caller's config.
    const stateDir = defaultStateDir();
    const runtime = await readWatchRuntime(stateDir);
    writeRuntimeStatus({ stateDir, ...runtime }, format);
    return 0;
  }

  if (command === "incidents") {
    const stateDir = defaultStateDir();
    const gaps = new Set<number>();
    const incidents = await readRecentIncidents(stateDir, {
      target: values.target, limit,
      onGap: format === "human" ? (nextIndex) => { gaps.add(nextIndex); } : undefined,
    });
    writeResult(format, { stateDir, count: incidents.length, incidents },
      ({ incidents }) => incidentSummary(incidents, gaps, limit));
    return 0;
  }

  if (command === "deploy" && values.config !== undefined) {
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
      writeResult(format, result, ({ configuration, watcher }) => [
        `Deployed configuration: ${configuration}`,
        `Watch ${watcher.status} (PID ${watcher.pid}): ${watcher.targets.map(({ target }) => target).join(", ")}`,
      ]);
      return 0;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  const selection = await selectConfig(invocation);
  const { path: configPath, config, source, watchDigest } = selection;
  if (source === "active watch" && (format !== "human" || (command !== "status" && command !== "list"))) {
    process.stderr.write(`using active watch config: ${terminalText(configPath)}\n`);
  }
  const handlingBusiness = command === "handle" && values.business !== undefined;

  if (command === "diagnose" || handlingBusiness) {
    const target = config.targets.find(({ name }) => name === values.target);
    const business = config.businesses?.find(({ name }) => name === values.business);
    if (handlingBusiness && business !== undefined && business.write === undefined) {
      process.stderr.write("business has no Write binding\n");
      return 2;
    }
    const run = target !== undefined ? (signal: AbortSignal) => diagnoseLocalTarget(target, config.targets, { signal })
      : business !== undefined ? (signal: AbortSignal) => handlingBusiness
        ? handleBusiness(business, config.targets, bindRegisteredWrite, { signal })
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
      writeResult(format, report, diagnosisLines);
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
      process.stderr.write(`unknown target: ${terminalText(values.target!)}\n`);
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
      writeResult(format, { valid: true, configPath, targetCount: selected.length, targets: selected.map(describeTarget) },
        validationLines);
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
      writeResult(format, { valid: true, configPath, targetCount: selected.length, probesOk, targets: results }, validationLines);
      return probesOk ? 0 : 1;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  if (command === "list") {
    if (format !== "legacy") {
      writeResult(format, await discoverConfiguration(selection, defaultStateDir()), configurationLines);
      return 0;
    }
    for (const target of config.targets) {
      const mode = target.recovery?.allowed === true ? "restart:authorized" : "read-only";
      process.stdout.write(`${target.name}\t${describeProbe(target.probe)}\t${mode}\n`);
    }
    return 0;
  }

  if (command === "status") {
    const selected = selectTargets(config.targets, values.target);
    if (selected === null) {
      process.stderr.write(`unknown target: ${terminalText(values.target!)}\n`);
      return 2;
    }
    const stateDir = defaultStateDir();
    const [targets, runtime] = await Promise.all([
      Promise.all(selected.map((target) => readTargetStatus(target, stateDir))),
      readWatchRuntime(stateDir),
    ]);
    const allAlerts = await readPendingAlerts(stateDir);
    const alerts =
      values.target === undefined
        ? allAlerts
        : allAlerts.filter((alert) => alert.target === values.target);

    writeTargetStatus({
      stateDir,
      configPath: resolve(configPath),
      targets,
      runtime,
      pendingAlerts: { count: alerts.length, items: alerts },
    }, format, source);
    return 0;
  }

  if (command === "watch") {
    const selected = selectTargets(config.targets, values.target);
    if (selected === null) {
      process.stderr.write(`unknown target: ${terminalText(values.target!)}\n`);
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
      process.stderr.write(`[watch:runtime] ${terminalText(msg)}\n`);
    };
    let stopRuntime: (() => Promise<void>) | undefined;
    try {
      stopRuntime = await startWatchRuntime(defaultStateDir(), configPath, selected, reportRuntimeError, watchDigest)
        .catch(reportRuntimeError) ?? undefined;
      const writeRecord = (record: IncidentRecord) => {
        writeResult(format, record, incidentLines, false);
      };
      await watchTargets(
        { targets: selected },
        {
          allTargets: config.targets,
          signal: controller.signal,
          ...(values["all-records"] === true ? { onRecord: writeRecord } : { onIncident: writeRecord }),
          onError: (target, error) => {
            const msg = error instanceof Error ? error.message : String(error);
            process.stderr.write(`[watch:${target.name}] ${terminalText(msg)}\n`);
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
      process.stderr.write(`unknown target: ${terminalText(targetName)}\n`);
      return 2;
    }

    if (command === "pause" || command === "resume") {
      const result = await setTargetPause(target.name, command === "pause" ? ttlMs : null);
      writeResult(format, result, (receipt) => [
        `${receipt.target}  Maintenance: ${receipt.status}${receipt.status === "paused" ? ` until ${localTime(receipt.pausedUntil)}` : ""}`,
      ], false);
      return result.status === "busy" ? 3 : 0;
    }

    if (command === "probe") {
      const result = await probe(target);
      writeResult(format, result, (event) => [`${target.name}  Probe: ${probeSummary(event)}`]);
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
      writeResult(format, record, incidentLines);
      return record.outcome === "escalated" || record.outcome === "unknown" ? 1 : 0;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  throw new Error(`unhandled command: ${command}`);
}
