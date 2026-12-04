import type { readWatchRuntime } from "../monitor/watch-runtime.ts";
import type { readPendingAlerts } from "../verification/notifier.ts";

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

type TargetStatus = {
  target: string;
  stateStatus: string;
  lastOutcome: string | null;
  paused: boolean | null;
  actionReviewRequiredAt: string | null;
};

export function writeTargetStatus(
  result: {
    stateDir: string;
    configPath: string;
    targets: TargetStatus[];
    pendingAlerts: { count: number; items: Awaited<ReturnType<typeof readPendingAlerts>> };
  },
  format: StatusFormat,
  source: string,
): void {
  if (format === "json") return writeJson(result);
  const lines = [`Config: ${result.configPath} (${source})`, `State: ${result.stateDir}`];
  for (const target of result.targets) {
    const maintenance = target.paused === null ? "unknown" : target.paused ? "paused" : "unpaused";
    const review = target.actionReviewRequiredAt === null ? "" : "  action review required";
    lines.push(`${target.target}  state: ${target.stateStatus}  last outcome: ${target.lastOutcome ?? "—"}  maintenance: ${maintenance}${review}`);
  }
  lines.push(`Pending alerts: ${result.pendingAlerts.count}`);
  process.stdout.write(lines.join("\n") + "\n");
}
