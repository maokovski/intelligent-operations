import { hash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { readConfig } from "../config.ts";
import { deploymentLockPath } from "../deploy/watch.ts";
import { defaultStateDir } from "../incidents/store.ts";
import { inspectWatchRuntime } from "../monitor/watch-runtime.ts";
import { UsageError } from "./args.ts";
import type { Invocation } from "./args.ts";

const DEFAULT_CONFIG = "config/targets.json";

export async function selectConfig({ command, values }: Invocation) {
  const requestedPath = values.config;
  if (requestedPath !== undefined || command === "validate" || command === "watch") {
    const path = requestedPath ?? DEFAULT_CONFIG;
    const { config, raw } = await readConfig(path);
    const digest = command === "watch" || command === "list" ? hash("sha256", raw) : undefined;
    return {
      path, config,
      source: requestedPath === undefined ? "cwd default" as const : "explicit" as const,
      watchDigest: command === "watch" ? digest : undefined,
      declaredTargets: config.targets,
      configDigest: digest,
      watchScope: undefined,
    };
  }

  const stateDir = defaultStateDir();
  const changesState = command === "handle" || command === "pause" || command === "resume";
  const refuse = (reason: string): never => {
    throw new UsageError(`${reason}; inspect ioa status --runtime or pass --config explicitly`, command);
  };

  const confirmNoDeployment = async () => {
    const switching = await lstat(deploymentLockPath(stateDir)).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      return refuse("cannot confirm watch deployment state");
    });
    if (switching) refuse("watch deployment is in progress or its lock remains");
  };

  const activeSelection = async () => {
    await confirmNoDeployment();
    const { watchers, unreadableSnapshots } = await inspectWatchRuntime(stateDir);
    if (unreadableSnapshots > 0 || watchers.some(({ status }) => status === "unknown")) {
      return refuse("cannot confirm active watch configuration");
    }
    const active = watchers.filter(({ status }) => status === "running");
    const paths = new Set(active.map(({ configPath }) => configPath));
    if (paths.size > 1) return refuse("multiple active watch configurations");
    if (active.length === 0 && changesState) {
      const reason = watchers.length === 0 ? "no active watch configuration can be confirmed" : "the last watch deployment is stopped";
      return refuse(reason);
    }
    return active;
  };

  const active = await activeSelection();
  const path = active[0]?.configPath ?? DEFAULT_CONFIG;
  const { config, raw } = await readConfig(path);
  const declaredTargets = config.targets;
  const watched = new Set(active.flatMap(({ targets }) => targets.map(({ target }) => target)));
  if (active.length > 0) {
    const digest = hash("sha256", raw);
    if (active.some(({ configDigest }) => configDigest !== undefined && configDigest !== digest)) {
      refuse("active watch configuration has changed on disk");
    }
    if (changesState && active.some(({ configDigest }) => configDigest === undefined)) {
      refuse("watch startup configuration cannot be verified for this operation");
    }

    const business = config.businesses?.find(({ name }) => name === values.business);
    const selected = new Set(business?.checks.map(({ target }) => target));
    if (business?.write !== undefined && command === "handle") selected.add(business.write.target);
    if (values.target !== undefined) selected.add(values.target);
    for (const target of selected) {
      if (!watched.has(target)) refuse(`target is outside the active watch selection: ${target}`);
    }
    if (values.target === undefined && (command === "status" || command === "list")) {
      config.targets = config.targets.filter(({ name }) => watched.has(name));
    }
  }

  // Heartbeats can change while loading the config. Compare the generation, not the heartbeat.
  const current = await activeSelection();
  const generation = (entries: typeof active) => entries.map(({
    lastHeartbeatAt: _heartbeat, ...entry
  }) => JSON.stringify(entry)).sort().join("\n");
  if (generation(active) !== generation(current)) refuse("active watch configuration changed during selection");
  await confirmNoDeployment();

  return {
    path, config,
    source: active.length > 0 ? "active watch" as const : "cwd default" as const,
    declaredTargets,
    configDigest: undefined,
    watchScope: {
      status: active.length === 0 ? "not-watched" as const
        : active.some(({ configDigest }) => configDigest === undefined) ? "unconfirmed" as const : "confirmed" as const,
      targets: [...watched],
    },
  };
}

export type ConfigSelection = Awaited<ReturnType<typeof selectConfig>>;
