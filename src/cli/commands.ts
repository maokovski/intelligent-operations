import { resolve } from "node:path";
import type { Invocation } from "./args.ts";
import { selectConfig } from "./config.ts";
import { writeJson, writeRuntimeStatus, writeTargetStatus } from "./output.ts";
import { createLaunchAgentService } from "../deploy/launch-agent.ts";
import { deployWatch } from "../deploy/watch.ts";
import { diagnoseLocalTarget } from "../diagnostics/local.ts";
import { diagnoseBusiness, handleBusiness } from "../diagnostics/business.ts";
import { defaultStateDir, readRecentIncidents } from "../incidents/store.ts";
import { describeProbe, probe } from "../monitor/probe.ts";
import { readWatchRuntime, startWatchRuntime } from "../monitor/watch-runtime.ts";
import { watchTargets } from "../monitor/watcher.ts";
import { activeDeadline } from "../supervisor/classifier.ts";
import { handleTarget } from "../supervisor/handle.ts";
import { readTargetLockStatus, readTargetState, setTargetPause } from "../supervisor/state.ts";
import { bindRegisteredWrite } from "../tools/binding.ts";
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
  const statusFormat = values.human || (!values.json && process.stdout.isTTY) ? "human" : "json";
  if (values.runtime === true) {
    // The runtime view uses the daemon's snapshot without reading the caller's config.
    const stateDir = defaultStateDir();
    const runtime = await readWatchRuntime(stateDir);
    writeRuntimeStatus({ stateDir, ...runtime }, statusFormat);
    return 0;
  }

  if (command === "incidents") {
    const stateDir = defaultStateDir();
    const incidents = await readRecentIncidents(stateDir, { target: values.target, limit });
    writeJson({ stateDir, count: incidents.length, incidents });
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
      writeJson(result);
      return 0;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  const { path: configPath, config, source, watchDigest } = await selectConfig(invocation);
  if (source === "active watch" && (command !== "status" || statusFormat === "json")) {
    process.stderr.write(`using active watch config: ${configPath}\n`);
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
      writeJson(report);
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
      writeJson({ valid: true, configPath, targetCount: selected.length, targets: selected.map(describeTarget) });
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
      writeJson({ valid: true, configPath, targetCount: selected.length, probesOk, targets: results });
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

    writeTargetStatus({
      stateDir,
      configPath: resolve(configPath),
      targets,
      pendingAlerts: { count: alerts.length, items: alerts },
    }, statusFormat, source);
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
      stopRuntime = await startWatchRuntime(defaultStateDir(), configPath, selected, reportRuntimeError, watchDigest)
        .catch(reportRuntimeError) ?? undefined;
      const writeRecord = (record: IncidentRecord) => {
        writeJson(record, false);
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
      const result = await setTargetPause(target.name, command === "pause" ? ttlMs : null);
      writeJson(result, false);
      return result.status === "busy" ? 3 : 0;
    }

    if (command === "probe") {
      const result = await probe(target);
      writeJson(result);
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
      writeJson(record);
      return record.outcome === "escalated" || record.outcome === "unknown" ? 1 : 0;
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  throw new Error(`unhandled command: ${command}`);
}
