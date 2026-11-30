import { readFile } from "node:fs/promises";
import type {
  Config,
  EscalateOutcome,
  HandlerPolicy,
  Priority,
  ProbeKind,
  ProbeSettings,
  Severity,
  TargetConfig,
} from "./types.ts";

const MAX_TIMEOUT_MS = 60_000;
const SEVERITIES = new Set<Severity>(["critical", "high", "medium", "low", "info"]);
const PRIORITIES = new Set<Priority>(["P0", "P1", "P2", "P3", "P4"]);
const HANDLERS = new Set<HandlerPolicy>(["observe", "deterministic", "local-agent", "escalate"]);
const ESCALATE_OUTCOMES = new Set<EscalateOutcome>(["escalated", "unknown"]);
const PROBE_KINDS = new Set<ProbeKind>(["http", "tcp", "launchd", "interface", "dns", "command"]);
const FORBIDDEN_SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "csh",
  "tcsh",
  "ksh",
  "mksh",
  "ash",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
]);
const LAUNCHD_LABEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const LAUNCHD_DOMAIN_RE = /^(gui\/\d+|user\/\d+|system)$/;
const INTERFACE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const DNS_HOSTNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/;

function executableBasename(raw: string): string {
  const parts = raw.trim().split(/[/\\]/);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

function isEnvWrapper(base: string): boolean {
  return base === "env" || base === "env.exe";
}

/**
 * Blocks shell binaries (including via single or nested `env` wrappers) so
 * `command` probes execute direct read-only binaries with `shell: false`.
 */
export function isForbiddenShellExecutable(argv: readonly string[]): boolean {
  let index = 0;

  while (index < argv.length) {
    const rawExec = argv[index];
    if (typeof rawExec !== "string" || rawExec.trim() === "") {
      return true;
    }
    const base = executableBasename(rawExec);
    if (base === "" || FORBIDDEN_SHELLS.has(base)) {
      return true;
    }
    if (!isEnvWrapper(base)) {
      return false;
    }

    index += 1;
    while (index < argv.length) {
      const token = argv[index] ?? "";
      if (token === "--") {
        index += 1;
        break;
      }
      if (token.startsWith("--")) {
        if (token.startsWith("--split-string")) {
          return true;
        }
        if (token === "--unset" || token === "--chdir") {
          index += 2;
          continue;
        }
        index += 1;
        continue;
      }
      if (token.startsWith("-") && token.length > 1) {
        let consumedNextArg = false;
        for (let i = 1; i < token.length; i += 1) {
          const ch = token[i];
          if (ch === "S") {
            return true;
          }
          if (ch === "u" || ch === "C" || ch === "P") {
            if (i === token.length - 1) {
              consumedNextArg = true;
            }
            break;
          }
        }
        index += consumedNextArg ? 2 : 1;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        index += 1;
        continue;
      }
      break;
    }
  }

  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveInt(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > max) {
    throw new Error(`${field} must be an integer between 1 and ${max}`);
  }
  return value;
}

function optionalInt(value: unknown, field: string, max: number, fallback: number): number {
  return value === undefined ? fallback : positiveInt(value, field, max);
}

function nonNegativeInt(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`${field} must be an integer between 0 and ${max}`);
  }
  return value;
}

function boundedInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validateProbe(probe: unknown, where: string): ProbeSettings {
  if (!isRecord(probe)) {
    throw new Error(`${where}.probe must be an object`);
  }

  const rawKind = probe.kind;
  const kind: ProbeKind =
    rawKind === undefined
      ? "http"
      : typeof rawKind === "string" && PROBE_KINDS.has(rawKind as ProbeKind)
        ? (rawKind as ProbeKind)
        : (() => {
            throw new Error(
              `${where}.probe.kind must be one of http, tcp, launchd, interface, dns, command`,
            );
          })();

  const timeoutMs = optionalInt(probe.timeoutMs, `${where}.probe.timeoutMs`, MAX_TIMEOUT_MS, 3000);
  const intervalMs =
    probe.intervalMs === undefined
      ? 30_000
      : boundedInt(probe.intervalMs, `${where}.probe.intervalMs`, 100, 3_600_000);

  switch (kind) {
    case "http": {
      if (typeof probe.url !== "string" || !/^https?:\/\//.test(probe.url)) {
        throw new Error(`${where}.probe.url must be an http(s) URL`);
      }
      if (probe.method !== undefined && probe.method !== "GET" && probe.method !== "HEAD") {
        throw new Error(`${where}.probe.method must be GET or HEAD`);
      }
      let expectedStatus: number | undefined;
      if (probe.expectedStatus !== undefined) {
        const status = probe.expectedStatus;
        if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) {
          throw new Error(`${where}.probe.expectedStatus must be an HTTP status code`);
        }
        expectedStatus = status;
      }
      return {
        kind: "http",
        url: probe.url,
        method: probe.method,
        timeoutMs,
        expectedStatus,
        intervalMs,
      };
    }

    case "tcp": {
      const host = probe.host;
      if (
        typeof host !== "string" ||
        host.trim() === "" ||
        host.length > 255 ||
        /[\s\u0000-\u001f\u007f]/.test(host)
      ) {
        throw new Error(`${where}.probe.host must be a non-empty host string without whitespace`);
      }
      const port = boundedInt(probe.port, `${where}.probe.port`, 1, 65_535);
      return {
        kind: "tcp",
        host: host.trim(),
        port,
        timeoutMs,
        intervalMs,
      };
    }

    case "launchd": {
      const label = probe.label;
      if (typeof label !== "string" || label.length === 0 || label.length > 128 || !LAUNCHD_LABEL_RE.test(label)) {
        throw new Error(`${where}.probe.label must match ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ (1-128 chars)`);
      }
      if (
        probe.domain !== undefined &&
        (typeof probe.domain !== "string" || !LAUNCHD_DOMAIN_RE.test(probe.domain))
      ) {
        throw new Error(`${where}.probe.domain must match gui/<uid>, user/<uid>, or system`);
      }
      if (probe.requireRunning !== undefined && typeof probe.requireRunning !== "boolean") {
        throw new Error(`${where}.probe.requireRunning must be a boolean`);
      }
      return {
        kind: "launchd",
        label,
        ...(probe.domain !== undefined ? { domain: probe.domain } : {}),
        requireRunning: probe.requireRunning ?? true,
        timeoutMs,
        intervalMs,
      };
    }

    case "interface": {
      const iface = probe.interface;
      if (
        typeof iface !== "string" ||
        iface.length === 0 ||
        iface.length > 32 ||
        !INTERFACE_NAME_RE.test(iface)
      ) {
        throw new Error(`${where}.probe.interface must match ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ (1-32 chars)`);
      }
      if (probe.requireIpv4 !== undefined && typeof probe.requireIpv4 !== "boolean") {
        throw new Error(`${where}.probe.requireIpv4 must be a boolean`);
      }
      return {
        kind: "interface",
        interface: iface,
        requireIpv4: probe.requireIpv4 ?? false,
        timeoutMs,
        intervalMs,
      };
    }

    case "dns": {
      const hostname = probe.hostname;
      if (
        typeof hostname !== "string" ||
        hostname.length === 0 ||
        hostname.length > 253 ||
        hostname.startsWith(".") ||
        hostname.endsWith(".") ||
        hostname.includes("..") ||
        !DNS_HOSTNAME_RE.test(hostname)
      ) {
        throw new Error(`${where}.probe.hostname must be a valid hostname`);
      }
      if (probe.family !== undefined && probe.family !== 4 && probe.family !== 6) {
        throw new Error(`${where}.probe.family must be 4 or 6`);
      }
      const family = probe.family === undefined ? undefined : (probe.family as 4 | 6);
      return {
        kind: "dns",
        hostname,
        ...(family !== undefined ? { family } : {}),
        timeoutMs,
        intervalMs,
      };
    }

    case "command": {
      const rawArgv = probe.argv;
      if (!Array.isArray(rawArgv) || rawArgv.length === 0 || rawArgv.length > 32) {
        throw new Error(`${where}.probe.argv must be an array of 1 to 32 strings`);
      }
      const argv: string[] = [];
      for (let i = 0; i < rawArgv.length; i += 1) {
        const arg = rawArgv[i];
        if (typeof arg !== "string" || arg.length > 512 || arg.includes("\0")) {
          throw new Error(`${where}.probe.argv[${i}] must be a string <= 512 chars without NUL`);
        }
        if (i === 0 && arg.trim() === "") {
          throw new Error(`${where}.probe.argv[0] must be a non-empty executable`);
        }
        argv.push(i === 0 ? arg.trim() : arg);
      }
      if (isForbiddenShellExecutable(argv)) {
        throw new Error(`${where}.probe.argv cannot invoke a shell executable`);
      }
      const expectedExitCode =
        probe.expectedExitCode === undefined
          ? 0
          : boundedInt(probe.expectedExitCode, `${where}.probe.expectedExitCode`, 0, 255);
      let matchStdout: string | undefined;
      if (probe.matchStdout !== undefined) {
        if (
          typeof probe.matchStdout !== "string" ||
          probe.matchStdout.length === 0 ||
          probe.matchStdout.length > 256
        ) {
          throw new Error(`${where}.probe.matchStdout must be a non-empty string (<= 256 chars)`);
        }
        matchStdout = probe.matchStdout;
      }
      return {
        kind: "command",
        argv,
        expectedExitCode,
        ...(matchStdout !== undefined ? { matchStdout } : {}),
        timeoutMs,
        intervalMs,
      };
    }
  }
}

function validateTarget(value: unknown, index: number): TargetConfig {
  const where = `targets[${index}]`;
  if (!isRecord(value)) {
    throw new Error(`${where} must be an object`);
  }

  const name = value.name;
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error(`${where}.name must be a non-empty string`);
  }

  const target: TargetConfig = {
    name,
    probe: validateProbe(value.probe, where),
  };

  if (value.dependsOn !== undefined) {
    if (!Array.isArray(value.dependsOn)) {
      throw new Error(`${where}.dependsOn must be an array of target names`);
    }
    const seen = new Set<string>();
    const dependsOn: string[] = [];
    for (let i = 0; i < value.dependsOn.length; i += 1) {
      const dep = value.dependsOn[i];
      if (typeof dep !== "string" || dep.trim() === "") {
        throw new Error(`${where}.dependsOn[${i}] must be a non-empty string`);
      }
      if (!seen.has(dep)) {
        seen.add(dep);
        dependsOn.push(dep);
      }
    }
    if (dependsOn.length > 0) {
      target.dependsOn = dependsOn;
    }
  }

  if (value.recovery !== undefined) {
    const recovery = value.recovery;
    if (!isRecord(recovery)) {
      throw new Error(`${where}.recovery must be an object`);
    }
    if (recovery.kind !== "restart") {
      throw new Error(`${where}.recovery.kind must be "restart"`);
    }
    if (typeof recovery.allowed !== "boolean") {
      throw new Error(`${where}.recovery.allowed must be a boolean`);
    }
    if (typeof recovery.command !== "string" || recovery.command.trim() === "") {
      throw new Error(`${where}.recovery.command must be a non-empty string`);
    }
    target.recovery = {
      kind: "restart",
      allowed: recovery.allowed,
      command: recovery.command,
      timeoutMs: optionalInt(recovery.timeoutMs, `${where}.recovery.timeoutMs`, MAX_TIMEOUT_MS, 15_000),
    };
  }

  if (value.verification !== undefined) {
    const verification = value.verification;
    if (!isRecord(verification)) {
      throw new Error(`${where}.verification must be an object`);
    }
    target.verification = {
      attempts: optionalInt(verification.attempts, `${where}.verification.attempts`, 20, 5),
      delayMs: optionalInt(verification.delayMs, `${where}.verification.delayMs`, 10_000, 1000),
    };
  }

  if (value.guardrails !== undefined) {
    const guardrails = value.guardrails;
    if (!isRecord(guardrails)) {
      throw new Error(`${where}.guardrails must be an object`);
    }
    target.guardrails = {
      confirmFailures: optionalInt(
        guardrails.confirmFailures,
        `${where}.guardrails.confirmFailures`,
        20,
        1,
      ),
      cooldownMs:
        guardrails.cooldownMs === undefined
          ? 0
          : nonNegativeInt(guardrails.cooldownMs, `${where}.guardrails.cooldownMs`, 86_400_000),
      maxAttempts:
        guardrails.maxAttempts === undefined
          ? undefined
          : positiveInt(guardrails.maxAttempts, `${where}.guardrails.maxAttempts`, 100),
      windowMs:
        guardrails.windowMs === undefined
          ? 300_000
          : boundedInt(guardrails.windowMs, `${where}.guardrails.windowMs`, 1000, 86_400_000),
    };
  }

  if (value.policy !== undefined) {
    const policy = value.policy;
    if (!isRecord(policy)) {
      throw new Error(`${where}.policy must be an object`);
    }
    const severity = policy.severity === undefined ? "medium" : policy.severity;
    if (typeof severity !== "string" || !SEVERITIES.has(severity as Severity)) {
      throw new Error(`${where}.policy.severity must be one of critical, high, medium, low, info`);
    }
    const priority = policy.priority === undefined ? "P2" : policy.priority;
    if (typeof priority !== "string" || !PRIORITIES.has(priority as Priority)) {
      throw new Error(`${where}.policy.priority must be one of P0, P1, P2, P3, P4`);
    }
    const handler = policy.handler === undefined ? "deterministic" : policy.handler;
    if (typeof handler !== "string" || !HANDLERS.has(handler as HandlerPolicy)) {
      throw new Error(
        `${where}.policy.handler must be one of observe, deterministic, local-agent, escalate`,
      );
    }
    let escalateOn: EscalateOutcome[] | undefined;
    if (policy.escalateOn !== undefined) {
      if (!Array.isArray(policy.escalateOn)) {
        throw new Error(`${where}.policy.escalateOn must be an array`);
      }
      const seen = new Set<EscalateOutcome>();
      for (const item of policy.escalateOn) {
        if (typeof item !== "string" || !ESCALATE_OUTCOMES.has(item as EscalateOutcome)) {
          throw new Error(`${where}.policy.escalateOn entries must be "escalated" or "unknown"`);
        }
        seen.add(item as EscalateOutcome);
      }
      escalateOn = [...seen];
    }
    target.policy = {
      severity: severity as Severity,
      priority: priority as Priority,
      handler: handler as HandlerPolicy,
      ...(escalateOn !== undefined ? { escalateOn } : {}),
    };
  }

  return target;
}

export function validateConfig(value: unknown): Config {
  if (!isRecord(value) || !Array.isArray(value.targets)) {
    throw new Error("config.targets must be an array");
  }
  const targets = value.targets.map(validateTarget);
  const byName = new Map<string, TargetConfig>();
  for (const target of targets) {
    if (byName.has(target.name)) {
      throw new Error(`duplicate target name: ${target.name}`);
    }
    byName.set(target.name, target);
  }

  for (const target of targets) {
    for (const dep of target.dependsOn ?? []) {
      if (dep === target.name) {
        throw new Error(`target ${target.name} cannot depend on itself`);
      }
      if (!byName.has(dep)) {
        throw new Error(`target ${target.name} depends on unknown target: ${dep}`);
      }
    }
  }

  const visitState = new Map<string, "visiting" | "visited">();
  const visit = (name: string): void => {
    const state = visitState.get(name);
    if (state === "visited") {
      return;
    }
    if (state === "visiting") {
      throw new Error(`dependency cycle detected involving target: ${name}`);
    }
    visitState.set(name, "visiting");
    const target = byName.get(name);
    for (const dep of target?.dependsOn ?? []) {
      visit(dep);
    }
    visitState.set(name, "visited");
  };
  for (const target of targets) {
    visit(target.name);
  }

  return { targets };
}

export async function loadConfig(path: string): Promise<Config> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new Error(`cannot read config: ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`config is not valid JSON: ${path}`);
  }
  return validateConfig(parsed);
}
