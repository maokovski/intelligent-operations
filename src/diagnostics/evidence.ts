import { sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { ProbeEvent, ProbeVerdict } from "../types.ts";

export type ObservationScope = {
  requestId: string;
  observerId: string;
  checkId: string;
  targetId: string;
};

export type DiagnosticObservation = {
  scope: ObservationScope;
  observedAt: number;
  verdict: ProbeVerdict;
};

export type SignedObservation = {
  observation: DiagnosticObservation;
  signature: string;
};

export type ObservationVerification =
  | { status: "accepted"; observation: DiagnosticObservation }
  | {
    status: "unknown";
    reason: "missing" | "invalid" | "scope-mismatch" | "invalid-signature" | "future" | "stale";
  };

function hasFields(input: unknown, fields: string[]): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input) &&
    Reflect.ownKeys(input).length === fields.length && fields.every((field) => Object.hasOwn(input, field));
}

function isId(input: unknown): input is string {
  return typeof input === "string" && input.length >= 1 && input.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input);
}

function isScope(input: unknown): input is ObservationScope {
  return hasFields(input, ["requestId", "observerId", "checkId", "targetId"]) &&
    isId(input.requestId) && isId(input.observerId) && isId(input.checkId) && isId(input.targetId);
}

function isTime(input: unknown): input is number {
  return typeof input === "number" && Number.isSafeInteger(input) && input >= 0;
}

function isObservation(input: unknown): input is DiagnosticObservation {
  return hasFields(input, ["scope", "observedAt", "verdict"]) && isScope(input.scope) && isTime(input.observedAt) &&
    (input.verdict === "healthy" || input.verdict === "unhealthy" || input.verdict === "indeterminate");
}

function snapshotScope({ requestId, observerId, checkId, targetId }: ObservationScope): ObservationScope {
  return { requestId, observerId, checkId, targetId };
}

function snapshot(observation: DiagnosticObservation): DiagnosticObservation {
  return { scope: snapshotScope(observation.scope), observedAt: observation.observedAt, verdict: observation.verdict };
}

function payload({ scope, observedAt, verdict }: DiagnosticObservation): Buffer {
  // The fixed tuple binds the schema and field order independently of transport serialization.
  return Buffer.from(JSON.stringify([
    "ioa.diagnostic-observation.v1", scope.requestId, scope.observerId, scope.checkId, scope.targetId,
    observedAt, verdict,
  ]));
}

// This adapter is for a probe invoked locally by a trusted caller.
export function observeLocally(
  scope: ObservationScope,
  probe: Pick<ProbeEvent, "ok" | "indeterminate" | "at">,
): DiagnosticObservation {
  const observedAt = Date.parse(probe.at);
  if (!isScope(scope) || !isTime(observedAt) || typeof probe.ok !== "boolean" ||
      (probe.indeterminate !== undefined && probe.indeterminate !== true)) {
    throw new Error("Invalid local diagnostic observation");
  }
  const verdict = probe.indeterminate === true ? "indeterminate" : probe.ok ? "healthy" : "unhealthy";
  return { scope: snapshotScope(scope), observedAt, verdict };
}

export function signObservation(observation: DiagnosticObservation, privateKey: KeyObject): SignedObservation {
  if (!isObservation(observation) || privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Invalid diagnostic observation or signing key");
  }
  const captured = snapshot(observation);
  return { observation: captured, signature: sign(null, payload(captured), privateKey).toString("base64url") };
}

// The caller selects the expected scope and pins the public key independently of the received envelope.
export function verifyObservation(input: unknown, options: {
  scope: ObservationScope;
  publicKey: KeyObject;
  maxAgeMs: number;
  now?: number;
}): ObservationVerification {
  if (input === undefined || input === null) return { status: "unknown", reason: "missing" };
  const { scope, publicKey, maxAgeMs, now = Date.now() } = options;
  if (!isScope(scope) || !isTime(maxAgeMs) || maxAgeMs === 0 || !isTime(now) ||
      publicKey.type !== "public" || publicKey.asymmetricKeyType !== "ed25519" ||
      !hasFields(input, ["observation", "signature"]) || !isObservation(input.observation) ||
      typeof input.signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(input.signature)) {
    return { status: "unknown", reason: "invalid" };
  }
  const observation = snapshot(input.observation);
  if (observation.scope.requestId !== scope.requestId || observation.scope.observerId !== scope.observerId ||
      observation.scope.checkId !== scope.checkId || observation.scope.targetId !== scope.targetId) {
    return { status: "unknown", reason: "scope-mismatch" };
  }
  const signature = Buffer.from(input.signature, "base64url");
  if (signature.toString("base64url") !== input.signature || !verify(null, payload(observation), publicKey, signature)) {
    return { status: "unknown", reason: "invalid-signature" };
  }
  const age = now - observation.observedAt;
  if (age < 0) return { status: "unknown", reason: "future" };
  if (age > maxAgeMs) return { status: "unknown", reason: "stale" };
  return { status: "accepted", observation };
}
