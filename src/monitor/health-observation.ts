import { createHash } from "node:crypto";
import type { HealthObservation, ProbeEvent, ProbeSettings } from "../types.ts";

const PROBE_ERROR_CODES = new Set([
  "EAI_AGAIN", "ENOTFOUND", "ENODATA", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT", "ENETUNREACH", "EHOSTUNREACH",
]);

export function isProbeErrorCode(value: unknown): value is string {
  return typeof value === "string" && PROBE_ERROR_CODES.has(value);
}

function probeIdentity(settings: ProbeSettings): string {
  // Use the validated probe contract, independent of the enclosing deployment and recovery policy.
  const canonical = JSON.stringify({ ...settings, kind: settings.kind ?? "http" }, (_key, value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, (value as Record<string, unknown>)[key]]))
      : value);
  return createHash("sha256").update(canonical).digest("hex");
}

export function summarizeHealthObservation(
  settings: ProbeSettings, event: ProbeEvent, source: HealthObservation["source"],
): HealthObservation {
  // Copy only bounded fields. Probe errors and settings can contain endpoints or command arguments.
  const verdict = event.indeterminate ? "indeterminate" : event.ok ? "healthy" : "unhealthy";
  const errorCode = event.error?.split(": ").at(-1);
  return {
    verdict,
    at: event.at,
    kind: settings.kind ?? "http",
    source,
    probeId: probeIdentity(settings),
    ...(Number.isInteger(event.status) ? { statusCode: event.status } : {}),
    ...(isProbeErrorCode(errorCode) ? { errorCode } : {}),
    ...(verdict === "indeterminate" ? { errorSummary: "probe-indeterminate" as const }
      : verdict === "unhealthy" ? { errorSummary: "health-condition-failed" as const } : {}),
  };
}

export function observationStatus(
  observation: HealthObservation | undefined, settings: ProbeSettings, intervalMs: number, nowMs: number,
) {
  if (observation === undefined) return "not-observed";
  if (observation.probeId !== probeIdentity(settings)) return "config-mismatch";
  const ageMs = nowMs - Date.parse(observation.at);
  if (ageMs < 0 || !Number.isFinite(ageMs)) return "unknown";
  return ageMs > Math.max(1000, 2 * intervalMs) ? "stale" : "fresh";
}
