import { resolve } from "node:path";
import { inspectWatchRuntime } from "../monitor/watch-runtime.ts";
import type { describeRegisteredTools } from "../tools/registry.ts";
import type { ConfigSelection } from "./config.ts";

async function explicitWatchScope(path: string, digest: string | undefined, stateDir: string) {
  const { watchers, unreadableSnapshots } = await inspectWatchRuntime(stateDir);
  const relevant = watchers.filter((watcher) => watcher.configPath === path && watcher.status !== "stopped");
  const matching = relevant.filter((watcher) => watcher.status === "running" && digest !== undefined && watcher.configDigest === digest);
  const targets = [...new Set(matching.flatMap((watcher) => watcher.targets.map(({ target }) => target)))];
  const unconfirmed = unreadableSnapshots > 0 ||
    relevant.some((watcher) => watcher.status === "unknown" || watcher.configDigest === undefined);
  return { status: unconfirmed ? "unconfirmed" as const : matching.length > 0 ? "confirmed" as const : "not-watched" as const, targets };
}

export async function discoverConfiguration(selection: ConfigSelection, stateDir: string) {
  const configPath = resolve(selection.path);
  const watch = selection.watchScope ?? await explicitWatchScope(configPath, selection.configDigest, stateDir);
  const watched = new Set(watch.targets);
  return {
    configPath,
    source: selection.source,
    watch,
    targets: selection.declaredTargets.map((target) => ({
      name: target.name,
      probeKind: target.probe.kind ?? "http",
      authorized: target.recovery?.allowed === true,
      watched: watch.status === "unconfirmed" ? null : watched.has(target.name),
    })),
    businesses: (selection.config.businesses ?? []).map(({ name, mode, checks, write }) => ({
      name, mode, checks, write: write ?? null,
      watchCoverage: watch.status !== "confirmed" ? watch.status
        : checks.every(({ target }) => watched.has(target)) && (write === undefined || watched.has(write.target))
          ? "covered" : "outside-watch",
    })),
  };
}

export function configurationLines(catalog: Awaited<ReturnType<typeof discoverConfiguration>>): string[] {
  const targets = catalog.targets.map(({ name, probeKind, authorized, watched }) => {
    const recovery = authorized ? "recovery configured" : "read-only";
    const coverage = watched === null ? "Watch coverage unconfirmed" : watched ? "watched" : "not watched";
    return `  ${name}  ${probeKind}  ${recovery}  ${coverage}`;
  });
  const businesses = catalog.businesses.map(({ name, mode, checks, write, watchCoverage }) => {
    const conditions = checks.map(({ target, test }) => `${target}/${test}`).join(", ");
    const binding = write ? `Write target: ${write.target}` : "read-only";
    return `  ${name}  ${mode}  ${conditions}  ${binding}  ${watchCoverage}`;
  });
  return [
    `Config: ${catalog.configPath} (${catalog.source})`,
    `Watch coverage: ${catalog.watch.status}`,
    "Targets",
    ...(targets.length === 0 ? ["  None"] : targets),
    "Businesses",
    ...(businesses.length === 0 ? ["  None"] : businesses),
  ];
}

export function toolLines(catalog: ReturnType<typeof describeRegisteredTools>): string[] {
  return [
    "Read",
    ...catalog.read.map((tool) => `  ${tool.id}  [${tool.probeKind}]  ${tool.description}`),
    "Test",
    ...catalog.test.map((tool) =>
      `  ${tool.id}  [requires ${tool.requires}${tool.readRequirement ? `, ${tool.readRequirement}` : ""}]  ${tool.description}`),
    "Write (requires authorization)",
    ...catalog.write.map(({ id, probeKinds, description }) =>
      `  ${id}  ${probeKinds ? `[${probeKinds.join(", ")}]  ` : ""}${description}`),
  ];
}
