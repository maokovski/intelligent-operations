import { readFile } from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import { isAbsolute } from "node:path";
import { BUSINESS_TEST_KIND } from "./types.ts";
import type {
  BusinessConfig,
  BusinessTest,
  CompositeProbeSettings,
  Config,
  EscalateOutcome,
  HandlerPolicy,
  HttpReadRequest,
  HttpTestConditions,
  JsonFieldCheck,
  LaunchdProbeSettings,
  Priority,
  LeafProbeKind,
  LeafProbeSettings,
  ProbeSettings,
  Severity,
  TargetConfig,
  TcpProbeSettings,
} from "./types.ts";

const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_RECOVERY_TIMEOUT_MS = 15_000;
const SEVERITIES = new Set<Severity>(["critical", "high", "medium", "low", "info"]);
const PRIORITIES = new Set<Priority>(["P0", "P1", "P2", "P3", "P4"]);
const HANDLERS = new Set<HandlerPolicy>(["observe", "deterministic", "local-agent", "escalate"]);
const ESCALATE_OUTCOMES = new Set<EscalateOutcome>(["escalated", "unknown"]);
const LEAF_PROBE_FIELDS = {
  http: ["url", "method", "expectedStatus", "jsonEquals"],
  tcp: ["host", "port"],
  launchd: ["label", "domain", "requireRunning"],
  interface: ["interface", "requireIpv4"],
  dns: ["hostname", "family"],
  command: ["argv", "expectedExitCode", "matchStdout"],
} satisfies Record<LeafProbeKind, readonly string[]>;
export const MAX_COMPOSITE_CHECKS = 8;
const COMPOSITE_CHECK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ALLOWED_COMMAND_PROBE = ["/usr/sbin/scutil", "--dns"] as const;
const LAUNCHD_LABEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const LAUNCHD_DOMAIN_RE = /^(gui\/\d+|user\/\d+|system)$/;
const INTERFACE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const DNS_HOSTNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/;

// Check the full argv in both config loading and probe execution.
export function isAllowedCommandProbe(argv: unknown): argv is [string, string] {
  return (
    Array.isArray(argv) &&
    argv.length === ALLOWED_COMMAND_PROBE.length &&
    argv[0] === ALLOWED_COMMAND_PROBE[0] &&
    argv[1] === ALLOWED_COMMAND_PROBE[1]
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownFields(value: Record<string, unknown>, field: string, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue;
    const suffix = /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
    throw new Error(`${field}${suffix} is an unknown field`);
  }
}

export function isLeafProbeKind(value: unknown): value is LeafProbeKind {
  return typeof value === "string" && Object.hasOwn(LEAF_PROBE_FIELDS, value);
}

export function isCompositeCheckId(value: unknown): value is string {
  return typeof value === "string" && COMPOSITE_CHECK_ID_RE.test(value);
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

export function validateRestartCommand(
  recovery: Record<string, unknown>,
  where: string,
): { executable: string; args: string[]; timeoutMs: number } {
  if (recovery.command !== undefined) {
    throw new Error(`${where}.command is a legacy shell command. Migrate it to executable and args, or set allowed to false`);
  }
  const executable = recovery.executable;
  if (typeof executable !== "string" || !isAbsolute(executable) || executable.includes("\0")) {
    throw new Error(`${where}.executable must be an absolute path without NUL bytes`);
  }
  if (!Array.isArray(recovery.args)) {
    throw new Error(`${where}.args must be an array of strings without NUL bytes`);
  }
  const args: unknown[] = [...recovery.args];
  if (!args.every((arg): arg is string => typeof arg === "string" && !arg.includes("\0"))) {
    throw new Error(`${where}.args must be an array of strings without NUL bytes`);
  }
  return {
    executable,
    args,
    timeoutMs: optionalInt(recovery.timeoutMs, `${where}.timeoutMs`, MAX_TIMEOUT_MS, DEFAULT_RECOVERY_TIMEOUT_MS),
  };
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

function validateJsonEquals(value: unknown, field: string): JsonFieldCheck[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) {
    throw new Error(`${field} must contain 1 to 16 field checks`);
  }
  return Array.from(value, (check: unknown, index) => {
    const entry = `${field}[${index}]`;
    if (!isRecord(check)) {
      throw new Error(`${entry} must contain path and equals`);
    }
    rejectUnknownFields(check, entry, ["path", "equals"]);
    const { path, equals } = check;
    if (!Array.isArray(path) || path.length === 0 || path.length > 8 ||
        ![...path].every((key) => typeof key === "string" && key.length > 0 && key.length <= 128)) {
      throw new Error(`${entry}.path must contain 1 to 8 non-empty object keys of at most 128 characters`);
    }
    if (equals !== null && typeof equals !== "string" && typeof equals !== "boolean" &&
        !(typeof equals === "number" && Number.isFinite(equals))) {
      throw new Error(`${entry}.equals must be a JSON scalar`);
    }
    return { path: [...path], equals };
  });
}

export function isHttpStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;
}

export function validateProbeTimeout(value: unknown, field = "timeoutMs"): number {
  return positiveInt(value, field, MAX_TIMEOUT_MS);
}

export function canonicalIp(host: string): string | undefined {
  if (isIPv4(host)) return host;
  if (isIPv6(host)) return URL.parse(`http://[${host}]/`)?.hostname.slice(1, -1);
}

export function isLoopbackIp(host: string): boolean {
  const address = canonicalIp(host);
  return address === "::1" || address?.startsWith("127.") === true;
}

export function validateHttpReadRequest(value: unknown, field = "HTTP read request"): HttpReadRequest {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  rejectUnknownFields(value, field, ["url", "method", "timeoutMs", "readBodyForStatus"]);
  const { url, method, readBodyForStatus } = value;
  if (typeof url !== "string" || !/^https?:\/\//.test(url) || URL.parse(url) === null) {
    throw new Error(`${field}.url must be an http(s) URL`);
  }
  if (method !== undefined && method !== "GET" && method !== "HEAD") {
    throw new Error(`${field}.method must be GET or HEAD`);
  }
  if (readBodyForStatus !== undefined && (!isHttpStatus(readBodyForStatus) || method === "HEAD")) {
    throw new Error(`${field}.readBodyForStatus requires an HTTP status code and GET`);
  }
  return {
    url, method, timeoutMs: validateProbeTimeout(value.timeoutMs, `${field}.timeoutMs`),
    ...(readBodyForStatus !== undefined ? { readBodyForStatus } : {}),
  };
}

export function validateHttpTestConditions(value: unknown, field = "HTTP test conditions"): HttpTestConditions {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
  rejectUnknownFields(value, field, ["expectedStatus", "jsonEquals"]);
  const { expectedStatus, jsonEquals } = value;
  if (expectedStatus !== undefined && !isHttpStatus(expectedStatus)) {
    throw new Error(`${field}.expectedStatus must be an HTTP status code`);
  }
  return {
    expectedStatus,
    ...(jsonEquals === undefined ? {} : { jsonEquals: validateJsonEquals(jsonEquals, `${field}.jsonEquals`) }),
  };
}

export function validateTcpEndpoint(
  host: unknown, port: unknown, field = "TCP endpoint",
): Pick<TcpProbeSettings, "host" | "port"> {
  if (
    typeof host !== "string" ||
    host.trim() === "" ||
    host.length > 255 ||
    /[\s\u0000-\u001f\u007f]/.test(host)
  ) {
    throw new Error(`${field}.host must be a non-empty host string without whitespace`);
  }
  return { host, port: boundedInt(port, `${field}.port`, 1, 65_535) };
}

export function validateLaunchdService(
  label: unknown, domain: unknown, field = "launchd service",
): Pick<LaunchdProbeSettings, "label" | "domain"> {
  if (typeof label !== "string" || label.length > 128 || !LAUNCHD_LABEL_RE.test(label)) {
    throw new Error(`${field}.label must match ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ (1-128 chars)`);
  }
  if (domain !== undefined && (typeof domain !== "string" || !LAUNCHD_DOMAIN_RE.test(domain))) {
    throw new Error(`${field}.domain must match gui/<uid>, user/<uid>, or system`);
  }
  return { label, ...(domain === undefined ? {} : { domain }) };
}

function validateLeafProbe(probe: unknown, where: string): LeafProbeSettings {
  if (!isRecord(probe)) {
    throw new Error(`${where}.probe must be an object`);
  }

  const rawKind = probe.kind;
  const kind: LeafProbeKind =
    rawKind === undefined
      ? "http"
      : isLeafProbeKind(rawKind)
        ? rawKind
        : (() => {
            throw new Error(
              `${where}.probe.kind must be one of http, tcp, launchd, interface, dns, command`,
            );
          })();

  if (probe.jsonEquals !== undefined && kind !== "http") {
    throw new Error(`${where}.probe.jsonEquals requires an HTTP GET probe`);
  }
  rejectUnknownFields(probe, `${where}.probe`, ["kind", "timeoutMs", "intervalMs", ...LEAF_PROBE_FIELDS[kind]]);
  const timeoutMs = probe.timeoutMs === undefined ? 3000 : validateProbeTimeout(probe.timeoutMs, `${where}.probe.timeoutMs`);
  const intervalMs =
    probe.intervalMs === undefined
      ? 30_000
      : boundedInt(probe.intervalMs, `${where}.probe.intervalMs`, 100, 3_600_000);

  switch (kind) {
    case "http": {
      const field = `${where}.probe`;
      const { url, method } = validateHttpReadRequest({ url: probe.url, method: probe.method, timeoutMs }, field);
      const conditions = validateHttpTestConditions({ expectedStatus: probe.expectedStatus, jsonEquals: probe.jsonEquals }, field);
      if (conditions.jsonEquals !== undefined && method === "HEAD") {
        throw new Error(`${where}.probe.jsonEquals requires an HTTP GET probe`);
      }
      return {
        kind: "http", url, method, timeoutMs, ...conditions, intervalMs,
      };
    }

    case "tcp": {
      return {
        kind: "tcp",
        ...validateTcpEndpoint(probe.host, probe.port, `${where}.probe`),
        timeoutMs,
        intervalMs,
      };
    }

    case "launchd": {
      const service = validateLaunchdService(probe.label, probe.domain, `${where}.probe`);
      if (probe.requireRunning !== undefined && typeof probe.requireRunning !== "boolean") {
        throw new Error(`${where}.probe.requireRunning must be a boolean`);
      }
      return {
        kind: "launchd",
        ...service,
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
      const argv = probe.argv;
      if (!isAllowedCommandProbe(argv)) {
        throw new Error(`${where}.probe.argv must match the read-only command ${JSON.stringify(ALLOWED_COMMAND_PROBE)}`);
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
        argv: [...argv],
        expectedExitCode,
        ...(matchStdout !== undefined ? { matchStdout } : {}),
        timeoutMs,
        intervalMs,
      };
    }
  }
}

function validateUnscheduledLeafProbe(probe: unknown, where: string): LeafProbeSettings {
  if (isRecord(probe) && (probe.kind === "composite" || probe.intervalMs !== undefined)) {
    throw new Error(`${where}.probe must be a leaf probe without intervalMs`);
  }
  const { intervalMs: _unused, ...leaf } = validateLeafProbe(probe, where);
  return leaf;
}

function validateCompositeProbe(probe: Record<string, unknown>, where: string): CompositeProbeSettings {
  const field = `${where}.probe`;
  const { mode, checks, intervalMs } = probe;
  rejectUnknownFields(probe, field, ["kind", "mode", "intervalMs", "checks"]);
  if (mode !== "all" && mode !== "any") throw new Error(`${field}.mode must be all or any`);
  if (!Array.isArray(checks) || checks.length < 2 || checks.length > MAX_COMPOSITE_CHECKS) {
    throw new Error(`${field}.checks must contain 2 to ${MAX_COMPOSITE_CHECKS} checks`);
  }
  const ids = new Set<string>();
  return {
    kind: "composite",
    mode,
    intervalMs: intervalMs === undefined ? 30_000 : boundedInt(intervalMs, `${field}.intervalMs`, 100, 3_600_000),
    checks: checks.map((check: unknown, index) => {
      const entry = `${field}.checks[${index}]`;
      if (!isRecord(check)) {
        throw new Error(`${entry} requires a valid id and a probe`);
      }
      rejectUnknownFields(check, entry, ["id", "probe"]);
      if (!isCompositeCheckId(check.id)) throw new Error(`${entry}.id must be a valid check ID`);
      if (ids.has(check.id)) throw new Error(`${entry} has duplicate check id: ${check.id}`);
      ids.add(check.id);
      return { id: check.id, probe: validateUnscheduledLeafProbe(check.probe, entry) };
    }),
  };
}

function validateProbe(probe: unknown, where: string): ProbeSettings {
  return isRecord(probe) && probe.kind === "composite"
    ? validateCompositeProbe(probe, where)
    : validateLeafProbe(probe, where);
}

function validateTarget(value: unknown, index: number): TargetConfig {
  const where = `targets[${index}]`;
  if (!isRecord(value)) {
    throw new Error(`${where} must be an object`);
  }
  rejectUnknownFields(value, where, ["name", "probe", "dependsOn", "recovery", "verification", "guardrails", "policy"]);

  const name = value.name;
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error(`${where}.name must be a non-empty string`);
  }

  const target: TargetConfig = {
    name,
    probe: validateProbe(value.probe, where),
  };
  const composite = target.probe.kind === "composite";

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
    const field = `${where}.recovery`;
    rejectUnknownFields(recovery, field, ["kind", "allowed", "executable", "args", "timeoutMs", "command"]);
    if (recovery.kind !== "restart") {
      throw new Error(`${where}.recovery.kind must be "restart"`);
    }
    if (typeof recovery.allowed !== "boolean") {
      throw new Error(`${where}.recovery.allowed must be a boolean`);
    }
    if (composite && recovery.allowed) {
      throw new Error(`${where}.recovery cannot enable actions for a read-only composite probe`);
    }
    if (!recovery.allowed && recovery.command !== undefined && typeof recovery.command !== "string") {
      throw new Error(`${field}.command must be a string in a disabled legacy recovery`);
    }
    // Old disabled entries can load safely because their shell commands are discarded.
    if (!recovery.allowed && (
      typeof recovery.command === "string" ||
      (recovery.executable === undefined && recovery.args === undefined)
    )) {
      target.recovery = {
        kind: "restart",
        allowed: false,
        timeoutMs: optionalInt(recovery.timeoutMs, `${field}.timeoutMs`, MAX_TIMEOUT_MS, DEFAULT_RECOVERY_TIMEOUT_MS),
      };
    } else {
      target.recovery = {
        kind: "restart",
        allowed: recovery.allowed,
        ...validateRestartCommand(recovery, field),
      };
    }
  }

  if (value.verification !== undefined) {
    const verification = value.verification;
    if (!isRecord(verification)) {
      throw new Error(`${where}.verification must be an object`);
    }
    const field = `${where}.verification`;
    rejectUnknownFields(verification, field, ["attempts", "delayMs", "probe"]);
    if (composite && verification.probe !== undefined) {
      throw new Error(`${field}.probe is unavailable for a read-only composite target`);
    }
    target.verification = {
      attempts: optionalInt(verification.attempts, `${field}.attempts`, 20, 5),
      delayMs: optionalInt(verification.delayMs, `${field}.delayMs`, 10_000, 1000),
      ...(verification.probe === undefined ? {} : { probe: validateUnscheduledLeafProbe(verification.probe, field) }),
    };
  }

  if (value.guardrails !== undefined) {
    const guardrails = value.guardrails;
    if (!isRecord(guardrails)) {
      throw new Error(`${where}.guardrails must be an object`);
    }
    rejectUnknownFields(guardrails, `${where}.guardrails`, ["confirmFailures", "cooldownMs", "maxAttempts", "windowMs"]);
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

  if (value.policy !== undefined || composite) {
    const policy = value.policy === undefined ? {} : value.policy;
    if (!isRecord(policy)) {
      throw new Error(`${where}.policy must be an object`);
    }
    rejectUnknownFields(policy, `${where}.policy`, ["severity", "priority", "handler", "escalateOn"]);
    const severity = policy.severity === undefined ? "medium" : policy.severity;
    if (typeof severity !== "string" || !SEVERITIES.has(severity as Severity)) {
      throw new Error(`${where}.policy.severity must be one of critical, high, medium, low, info`);
    }
    const priority = policy.priority === undefined ? "P2" : policy.priority;
    if (typeof priority !== "string" || !PRIORITIES.has(priority as Priority)) {
      throw new Error(`${where}.policy.priority must be one of P0, P1, P2, P3, P4`);
    }
    const handler = policy.handler === undefined ? (composite ? "observe" : "deterministic") : policy.handler;
    if (composite && handler !== "observe" && handler !== "escalate") {
      throw new Error(`${where}.policy.handler must be observe or escalate for a read-only composite probe`);
    }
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

function isBusinessTest(value: unknown): value is BusinessTest {
  return typeof value === "string" && Object.hasOwn(BUSINESS_TEST_KIND, value);
}

export function validateBusinessProbeScope(probe: ProbeSettings, field: string): void {
  const host = probe.kind === "tcp" ? probe.host
    : probe.kind === "http" || probe.kind === undefined ? new URL(probe.url).hostname : undefined;
  if (host !== undefined && !isLoopbackIp(host === "[::1]" && probe.kind !== "tcp" ? "::1" : host)) {
    throw new Error(`${field} must use a literal loopback IP`);
  }
}

export function validateBusinessWriteProbes(
  target: TargetConfig, targets: readonly TargetConfig[], field = "business Write",
): ProbeSettings[] {
  const probes = [target.probe, ...(target.verification?.probe ? [target.verification.probe] : [])];
  for (const name of target.dependsOn ?? []) {
    const parent = targets.find((candidate) => candidate.name === name);
    if (parent === undefined) throw new Error("business Write dependency is not registered");
    probes.push(parent.probe);
  }
  for (const probe of probes) {
    if (probe.kind !== undefined && probe.kind !== "http" && probe.kind !== "tcp" && probe.kind !== "launchd") {
      throw new Error(`${field} requires local HTTP, TCP or launchd probes`);
    }
    validateBusinessProbeScope(probe, field);
  }
  return probes;
}

function validateBusinesses(value: unknown, targets: ReadonlyMap<string, TargetConfig>): BusinessConfig[] {
  if (!Array.isArray(value)) throw new Error("config.businesses must be an array");
  const names = new Set<string>();
  return value.map((business: unknown, index) => {
    const field = `businesses[${index}]`;
    if (!isRecord(business)) throw new Error(`${field} must be an object`);
    rejectUnknownFields(business, field, ["name", "mode", "checks", "write"]);
    const { name, mode, checks, write } = business;
    if (!isCompositeCheckId(name) || names.has(name)) throw new Error(`${field}.name must be a unique business ID`);
    names.add(name);
    if (mode !== "all" && mode !== "any") throw new Error(`${field}.mode must be all or any`);
    if (!Array.isArray(checks) || checks.length < 1 || checks.length > MAX_COMPOSITE_CHECKS) {
      throw new Error(`${field}.checks must contain 1 to ${MAX_COMPOSITE_CHECKS} checks`);
    }
    const ids = new Set<string>();
    const bindings = checks.map((check: unknown, checkIndex) => {
      const entry = `${field}.checks[${checkIndex}]`;
      if (!isRecord(check)) throw new Error(`${entry} must be an object`);
      rejectUnknownFields(check, entry, ["id", "target", "test"]);
      const { id, target, test } = check;
      if (!isCompositeCheckId(id) || ids.has(id)) throw new Error(`${entry}.id must be a unique check ID`);
      ids.add(id);
      if (!isBusinessTest(test)) throw new Error(`${entry}.test must name a supported business Test`);
      if (typeof target !== "string") throw new Error(`${entry}.target must name a registered target`);
      const probe = targets.get(target)?.probe;
      if (probe === undefined) throw new Error(`${entry}.target must name a registered target`);
      if ((probe.kind ?? "http") !== BUSINESS_TEST_KIND[test]) {
        throw new Error(`${entry}.test does not match the target probe kind`);
      }
      validateBusinessProbeScope(probe, `${entry}.target`);
      return { id, target, test };
    });
    if (write === undefined) return { name, mode, checks: bindings };
    const writeField = `${field}.write`;
    if (!isRecord(write)) throw new Error(`${writeField} must be an object`);
    rejectUnknownFields(write, writeField, ["target", "when"]);
    const { target, when } = write;
    const registered = typeof target === "string" ? targets.get(target) : undefined;
    if (registered === undefined) throw new Error(`${writeField}.target must name a registered target`);
    if (typeof when !== "string" || !bindings.some((binding) => binding.id === when && binding.target === target)) {
      throw new Error(`${writeField}.when must name a Test on the Write target`);
    }
    validateBusinessWriteProbes(registered, [...targets.values()], writeField);
    return { name, mode, checks: bindings, write: { target: registered.name, when } };
  });
}

export function validateConfig(value: unknown): Config {
  if (!isRecord(value) || !Array.isArray(value.targets)) {
    throw new Error("config.targets must be an array");
  }
  rejectUnknownFields(value, "config", ["targets", "businesses"]);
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

  // Only re-entering a node on the current path is a cycle. Parents may be shared.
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

  return { targets, ...(value.businesses === undefined ? {} : { businesses: validateBusinesses(value.businesses, byName) }) };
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
