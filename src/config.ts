import { readFile } from "node:fs/promises";
import type {
  Config,
  EscalateOutcome,
  HandlerPolicy,
  Priority,
  Severity,
  TargetConfig,
} from "./types.ts";

const MAX_TIMEOUT_MS = 60_000;
const SEVERITIES = new Set<Severity>(["critical", "high", "medium", "low", "info"]);
const PRIORITIES = new Set<Priority>(["P0", "P1", "P2", "P3", "P4"]);
const HANDLERS = new Set<HandlerPolicy>(["observe", "deterministic", "local-agent", "escalate"]);
const ESCALATE_OUTCOMES = new Set<EscalateOutcome>(["escalated", "unknown"]);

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

function validateTarget(value: unknown, index: number): TargetConfig {
  const where = `targets[${index}]`;
  if (!isRecord(value)) {
    throw new Error(`${where} must be an object`);
  }

  const name = value.name;
  if (typeof name !== "string" || name.trim() === "") {
    throw new Error(`${where}.name must be a non-empty string`);
  }

  const probe = value.probe;
  if (!isRecord(probe)) {
    throw new Error(`${where}.probe must be an object`);
  }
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
  const probeTimeoutMs = optionalInt(probe.timeoutMs, `${where}.probe.timeoutMs`, MAX_TIMEOUT_MS, 3000);
  const probeIntervalMs =
    probe.intervalMs === undefined
      ? 30_000
      : boundedInt(probe.intervalMs, `${where}.probe.intervalMs`, 100, 3_600_000);

  const target: TargetConfig = {
    name,
    probe: {
      url: probe.url,
      method: probe.method,
      timeoutMs: probeTimeoutMs,
      expectedStatus,
      intervalMs: probeIntervalMs,
    },
  };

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
  const names = new Set<string>();
  for (const target of targets) {
    if (names.has(target.name)) {
      throw new Error(`duplicate target name: ${target.name}`);
    }
    names.add(target.name);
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
