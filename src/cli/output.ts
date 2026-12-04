import type { readWatchRuntime } from "../monitor/watch-runtime.ts";
import type { readPendingAlerts } from "../verification/notifier.ts";
import type { TargetStatus } from "./target-status.ts";

type StatusFormat = "human" | "json";

export function writeJson(result: unknown, pretty = true): void {
  process.stdout.write(`${JSON.stringify(result, null, pretty ? 2 : undefined)}\n`);
}

export function writeRuntimeStatus(
  result: Awaited<ReturnType<typeof readWatchRuntime>> & { stateDir: string },
  format: StatusFormat,
): void {
  if (format === "json") return writeJson(result);
  const lines = [`Watch: ${result.status}   State: ${result.stateDir}`];
  for (const watcher of result.watchers) {
    lines.push(`${watcher.status} (PID ${watcher.pid})  ${watcher.configPath}`);
    lines.push(`  Targets: ${watcher.targets.map(({ target }) => target).join(", ")}`);
    lines.push(`  Last heartbeat: ${new Date(watcher.lastHeartbeatAt).toLocaleString()}`);
  }
  if (result.unreadableSnapshots > 0) lines.push(`Unreadable snapshots: ${result.unreadableSnapshots}`);
  process.stdout.write(lines.join("\n") + "\n");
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
  format: StatusFormat,
  source: string,
): void {
  if (format === "json") return writeJson(result);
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
  process.stdout.write(lines.join("\n") + "\n");
}
