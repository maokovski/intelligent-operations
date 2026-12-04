import type { readWatchRuntime } from "../monitor/watch-runtime.ts";
import type { readPendingAlerts } from "../verification/notifier.ts";
import type { DiagnosisReport } from "../diagnostics/runtime.ts";
import type { ProbeEvent } from "../types.ts";
import { probeSummary } from "./incident-output.ts";
import type { TargetStatus } from "./target-status.ts";
import { localTime, writeHuman } from "./terminal.ts";

export type OutputFormat = "human" | "json" | "legacy";

export function outputFormat(values: { human?: boolean; json?: boolean }, terminal = process.stdout.isTTY): OutputFormat {
  if (values.json) return "json";
  return values.human || terminal ? "human" : "legacy";
}

function writeJson(result: unknown, pretty = true): void {
  process.stdout.write(`${JSON.stringify(result, null, pretty ? 2 : undefined)}\n`);
}

export function writeResult<Result>(
  format: OutputFormat, result: Result, render: (result: Result) => string[], pretty = true,
): void {
  if (format === "human") writeHuman(render(result));
  else writeJson(result, pretty);
}

export function diagnosisLines(report: Omit<DiagnosisReport, "stopReason"> & { stopReason: string }): string[] {
  const lines = [`${report.target}  Diagnosis: ${report.verdict} · ${report.stopReason}`];
  for (const step of report.steps) {
    const kind = step.write ? "Write" : step.verdict ? "Test" : step.observer ? "Read" : "Step";
    const summary = step.write ? `${step.write.action}${step.write.reason ? ` (${step.write.reason})` : ""}`
      : step.verdict ?? step.outcome;
    lines.push(`  ${kind} ${step.id} [${step.target}]: ${summary}${step.phase ? ` · ${step.phase}` : ""}`);
    if (step.write?.actionAt) lines.push(`    Action result recorded at ${localTime(step.write.actionAt)}`);
    if (step.write?.verification) {
      lines.push(`    Independent verification: ${step.write.verification.verdict} at ${localTime(step.write.verification.at)}`);
    }
  }
  if (report.recovery !== undefined) lines.push(`  Recovery verdict: ${report.recovery}`);
  return lines;
}

export function validationLines(result: {
  configPath: string;
  probesOk?: boolean;
  targets: readonly { target: string; probeKind: string; authorized: boolean; probeResult?: ProbeEvent }[];
}): string[] {
  return [
    `Valid configuration: ${result.configPath}`,
    ...result.targets.map((target) =>
      `  ${target.target}  ${target.probeKind}  ${target.authorized ? "recovery configured" : "read-only"}${target.probeResult ? `  ${probeSummary(target.probeResult)}` : ""}`),
    ...(result.probesOk === undefined ? [] : [result.probesOk ? "Preflight passed" : "Preflight did not pass"]),
  ];
}

export function writeRuntimeStatus(
  result: Awaited<ReturnType<typeof readWatchRuntime>> & { stateDir: string },
  format: OutputFormat,
): void {
  if (format !== "human") return writeJson(result);
  const lines = [`Watch: ${result.status}   State: ${result.stateDir}`];
  for (const watcher of result.watchers) {
    lines.push(`${watcher.status} (PID ${watcher.pid})  ${watcher.configPath}`);
    lines.push(`  Targets: ${watcher.targets.map(({ target }) => target).join(", ")}`);
    lines.push(`  Last heartbeat: ${new Date(watcher.lastHeartbeatAt).toLocaleString()}`);
  }
  if (result.unreadableSnapshots > 0) lines.push(`Unreadable snapshots: ${result.unreadableSnapshots}`);
  writeHuman(lines);
}

function describeObservation({ status, observation }: TargetStatus["health"]["routine"]): string {
  if (observation === null) return status;
  const time = new Date(observation.at).toLocaleString();
  const evidence = `${observation.verdict} at ${time}, ${observation.source}/${observation.kind}`;
  const detail = observation.errorCode
    ?? (observation.statusCode === undefined ? observation.errorSummary : `status ${observation.statusCode}`);
  const last = detail === undefined ? evidence : `${evidence}, ${detail}`;
  return status === "fresh" ? `fresh (${last})` : `${status} (last: ${last})`;
}

export function writeTargetStatus(
  result: {
    stateDir: string;
    configPath: string;
    targets: TargetStatus[];
    runtime: Awaited<ReturnType<typeof readWatchRuntime>>;
    pendingAlerts: { count: number; items: Awaited<ReturnType<typeof readPendingAlerts>> };
  },
  format: OutputFormat,
  source: string,
): void {
  if (format !== "human") return writeJson(result);
  const lines = [`Config: ${result.configPath} (${source})`, `State: ${result.stateDir}`];
  lines.push(`Watch: ${result.runtime.status}`);
  for (const watcher of result.runtime.watchers) {
    lines.push(`  ${watcher.status} ${watcher.configPath}: ${watcher.targets.map(({ target }) => target).join(", ")}`);
  }
  for (const target of result.targets) {
    const { control, health, recovery } = target;
    const maintenance = control.paused === null ? "unknown" : control.paused ? "paused" : "unpaused";
    const review = control.actionReviewRequiredAt === null ? "" : ", action review required";
    const cooldown = control.cooldownUntil === null ? "" : `, cooldown until ${new Date(control.cooldownUntil).toLocaleString()}`;
    lines.push(`${target.target}  state: ${target.stateStatus}  last outcome: ${recovery.lastOutcome ?? "—"}`);
    lines.push(`  Health: ${describeObservation(health.routine)}`);
    lines.push(`  Verification: ${describeObservation(health.verification)}`);
    lines.push(`  Recovery: ${recovery.lifecycle ?? "unknown"}, incident ${recovery.openIncidentId ?? "—"}`);
    lines.push(`  Control: ${control.authorized ? "authorized" : "read-only"}, maintenance ${maintenance}, lock ${control.lockStatus}${cooldown}${review}`);
  }
  lines.push(`Pending alerts: ${result.pendingAlerts.count}`);
  writeHuman(lines);
}
