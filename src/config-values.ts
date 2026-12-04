import { isIPv4, isIPv6 } from "node:net";
import { isAbsolute } from "node:path";
import type { HttpReadRequest, HttpTestConditions, JsonFieldCheck, LaunchdProbeSettings, LeafProbeKind, TcpProbeSettings } from "./types.ts";

export const MAX_TIMEOUT_MS = 60_000;
export const DEFAULT_RECOVERY_TIMEOUT_MS = 15_000;
export const LEAF_PROBE_FIELDS = {
  http: ["url", "method", "expectedStatus", "jsonEquals"],
  tcp: ["host", "port"],
  launchd: ["label", "domain", "requireRunning"],
  interface: ["interface", "requireIpv4"],
  dns: ["hostname", "family"],
  command: ["argv", "expectedExitCode", "matchStdout"],
} satisfies Record<LeafProbeKind, readonly string[]>;
export const MAX_COMPOSITE_CHECKS = 8;
const COMPOSITE_CHECK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const ALLOWED_COMMAND_PROBE = ["/usr/sbin/scutil", "--dns"] as const;
const LAUNCHD_LABEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const LAUNCHD_DOMAIN_RE = /^(gui\/\d+|user\/\d+|system)$/;
const INTERFACE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

// Check the full argv in both config loading and probe execution.
export function isAllowedCommandProbe(argv: unknown): argv is [string, string] {
  return (
    Array.isArray(argv) &&
    argv.length === ALLOWED_COMMAND_PROBE.length &&
    argv[0] === ALLOWED_COMMAND_PROBE[0] &&
    argv[1] === ALLOWED_COMMAND_PROBE[1]
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function rejectUnknownFields(value: Record<string, unknown>, field: string, allowed: readonly string[]): void {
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

export function positiveInt(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > max) {
    throw new Error(`${field} must be an integer between 1 and ${max}`);
  }
  return value;
}

export function optionalInt(value: unknown, field: string, max: number, fallback: number): number {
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

export function nonNegativeInt(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(`${field} must be an integer between 0 and ${max}`);
  }
  return value;
}

export function boundedInt(value: unknown, field: string, min: number, max: number): number {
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

export function validateInterfaceName(value: unknown, field = "interface"): string {
  if (typeof value !== "string" || value.length > 32 || !INTERFACE_NAME_RE.test(value)) {
    throw new Error(`${field} must match ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ (1-32 chars)`);
  }
  return value;
}
