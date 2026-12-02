import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { probe } from "../monitor/probe.ts";
import type { ProbeVerdict, TargetConfig } from "../types.ts";

const CHECKS = {
  "peer-ssh-tcp": { observer: "peer", kind: "tcp", reason: "refresh-peer-observation" },
  "local-ssh-tcp": { observer: "target", kind: "tcp", reason: "compare-local-ssh-listener" },
  "local-tailnet-service": { observer: "target", kind: "launchd", reason: "check-local-tailnet-service" },
} as const;

export type SshCheckId = keyof typeof CHECKS;
type Check = typeof CHECKS[SshCheckId];
type Freshness = "fresh" | "missing" | "stale" | "future";
type Evidence = {
  schemaVersion: 1;
  caseId: string;
  id: SshCheckId;
  observer: Check["observer"];
  kind: Check["kind"];
  observedAt: string;
  verdict: ProbeVerdict;
};

const MAX_AGE_MS = 5 * 60_000;
const MAX_EVIDENCE_BYTES = 4_096;
const IDS = Object.keys(CHECKS) as SshCheckId[];
const CASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVIDENCE_FIELDS = ["schemaVersion", "caseId", "id", "observer", "kind", "observedAt", "verdict"];

export function isSshCheckId(value: unknown): value is SshCheckId {
  return typeof value === "string" && Object.hasOwn(CHECKS, value);
}

export function isSshCaseId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && CASE_ID.test(value);
}

function parseEvidence(value: unknown): Evidence {
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
      Object.keys(value).length !== EVIDENCE_FIELDS.length ||
      EVIDENCE_FIELDS.some((field) => !Object.hasOwn(value, field))) {
    throw new Error("invalid SSH evidence fields");
  }
  const { schemaVersion, caseId, id, observer, kind, observedAt, verdict } = value as Record<string, unknown>;
  if (schemaVersion !== 1 || !isSshCaseId(caseId) || !isSshCheckId(id) ||
      observer !== CHECKS[id].observer || kind !== CHECKS[id].kind ||
      typeof observedAt !== "string" || observedAt.length !== 24 ||
      !Number.isFinite(Date.parse(observedAt)) || new Date(observedAt).toISOString() !== observedAt ||
      (verdict !== "healthy" && verdict !== "unhealthy" && verdict !== "indeterminate")) {
    throw new Error("invalid SSH evidence values");
  }
  return {
    schemaVersion, caseId, id, observer: CHECKS[id].observer, kind: CHECKS[id].kind, observedAt, verdict,
  };
}

async function readEvidence(path: string): Promise<Evidence> {
  let raw: string;
  try {
    // A bounded read also handles a file that grows after it is opened.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_EVIDENCE_BYTES) throw new Error("invalid evidence file");
      const buffer = Buffer.alloc(MAX_EVIDENCE_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > MAX_EVIDENCE_BYTES) throw new Error("oversized evidence file");
      raw = buffer.toString("utf8", 0, length);
    } finally {
      await file.close();
    }
  } catch {
    throw new Error("SSH evidence must be a readable regular file of at most 4096 bytes");
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("invalid SSH evidence JSON");
  }
  return parseEvidence(value);
}

function isLocalPeerHost(host: string): boolean {
  // Canonicalize numeric aliases such as 127.1 and IPv4-mapped IPv6 before checking them.
  const literal = host.replace(/^\[|\]$/g, "").split("%", 1)[0];
  const authority = literal?.includes(":") ? `[${literal}]` : host;
  const normalized = URL.parse(`http://${authority}/`)?.hostname.replace(/\.$/, "");
  return normalized === "localhost" || normalized === "localhost.localdomain" ||
    normalized?.endsWith(".localhost") === true ||
    normalized === "0.0.0.0" || /^127(?:\.\d{1,3}){3}$/.test(normalized ?? "") ||
    normalized === "[::]" || normalized === "[::1]" || normalized === "[::ffff:0:0]" ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(normalized ?? "");
}

export async function collectSshEvidence(id: SshCheckId, caseId: string, target: TargetConfig): Promise<Evidence> {
  const { observer, kind } = CHECKS[id];
  if (target.probe.kind !== kind) throw new Error("target probe kind does not match the SSH check");
  if (id === "peer-ssh-tcp" && target.probe.kind === "tcp" && isLocalPeerHost(target.probe.host)) {
    throw new Error("peer SSH check requires a non-loopback, specified TCP host");
  }
  if (id === "local-ssh-tcp" && target.probe.kind === "tcp" &&
      target.probe.host !== "127.0.0.1" && target.probe.host !== "::1") {
    throw new Error("local SSH check requires a loopback TCP target");
  }
  if (target.probe.kind === "launchd" && target.probe.requireRunning === false) {
    throw new Error("local Tailnet check requires a running-service probe");
  }
  const result = await probe(target);
  const verdict = result.indeterminate === true ? "indeterminate" : result.ok ? "healthy" : "unhealthy";
  return { schemaVersion: 1, caseId, id, observer, kind, observedAt: result.at, verdict };
}

function assessFreshness(evidence: Evidence | undefined, now: number): Freshness {
  if (evidence === undefined) return "missing";
  const age = now - Date.parse(evidence.observedAt);
  if (age < 0) return "future";
  return age > MAX_AGE_MS ? "stale" : "fresh";
}

export async function diagnoseSsh(paths: readonly string[]) {
  if (paths.length > IDS.length) throw new Error("at most three SSH evidence files are accepted");
  const evidence = await Promise.all(paths.map(readEvidence));
  if (new Set(evidence.map((sample) => sample.caseId)).size > 1) {
    throw new Error("SSH evidence must have the same case ID");
  }
  const byId = new Map(evidence.map((sample) => [sample.id, sample]));
  if (byId.size !== evidence.length) throw new Error("duplicate SSH check evidence");

  const now = Date.now();
  const observations = IDS.map((id) => {
    const sample = byId.get(id);
    const { observer, kind } = CHECKS[id];
    const freshness = assessFreshness(sample, now);
    const verdict = sample !== undefined && freshness === "fresh" ? sample.verdict : "indeterminate";
    return { id, observer, kind, observedAt: sample?.observedAt ?? null, verdict, freshness };
  });

  const verdict = observations.find(({ id }) => id === "peer-ssh-tcp")?.verdict ?? "indeterminate";
  const pending = observations.filter(({ observer, verdict: observation }) =>
    observation === "indeterminate" && (verdict === "unhealthy" ? observer === "target" : observer === "peer"));
  // Local checks supply context for a failed remote observation. Only the peer can establish reachability.
  const diagnosis = verdict === "healthy" ? "peer-tcp-reachable"
    : verdict === "indeterminate" ? "peer-evidence-needed"
    : "peer-tcp-unreachable";
  return {
    schemaVersion: 1,
    goal: "ssh-reachability",
    generatedAt: new Date(now).toISOString(),
    diagnosis,
    verdict,
    observations,
    nextChecks: pending.map(({ id }) => ({ id, ...CHECKS[id] })),
  };
}
