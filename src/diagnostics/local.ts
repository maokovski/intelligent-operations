import { isIPv4, isIPv6 } from "node:net";
import { validateProbeTimeout } from "../config.ts";
import { readHttpEvidence, readTcpEvidence, testHttpEvidence, testTcpEvidence } from "../monitor/probe.ts";
import type { HttpEvidence, HttpTestConditions, ProbeAssessment, ProbeVerdict, TargetConfig, TcpEvidence } from "../types.ts";

type ReadId = "http-read" | "tcp-read";
type TestId = "http-health" | "http-response" | "tcp-connect";
type CapabilityId = ReadId | TestId;
type Fact = HttpEvidence | TcpEvidence;
type Result =
  | { fact: Fact }
  | { assessment: ProbeAssessment };
type Capability = { question: string; target: string } & (
  | { kind: "read"; timeoutMs: number; run: (signal: AbortSignal, timeoutMs: number) => Promise<Result> }
  | { kind: "test"; requires: ReadId; run: (fact: Fact) => Result }
);
type Selection = { id: CapabilityId; reason: string };
type StopReason = "goal-satisfied" | "http-response-observed" | "tcp-assessed" | "no-capability"
  | "no-progress" | "proxy-enabled" | "step-limit" | "timeout" | "cancelled";

type Step = Selection & {
  question: string;
  target: string;
  outcome: "completed" | "interrupted" | "failed";
  evidenceId?: string;
  observer?: "local";
  at?: string;
  latencyMs?: number;
  verdict?: ProbeVerdict;
  status?: number;
};

const MAX_STEPS = 5;
const DEFAULT_DEADLINE_MS = 15_000;

function isLoopback(host: string): boolean {
  return host === "::1" || (isIPv4(host) && host.startsWith("127."));
}

function canonicalIp(host: string): string | undefined {
  if (isIPv4(host)) return host;
  if (isIPv6(host)) return URL.parse(`http://[${host}]/`)?.hostname.slice(1, -1);
}

function envProxyEnabled(): boolean {
  // Node's opt-in proxy can route even a literal loopback URL off the machine.
  return process.env.NODE_USE_ENV_PROXY === "1"
    || process.execArgv.some((arg) => /^--use[-_]env[-_]proxy$/.test(arg))
    || /(?:^|[\s"])--use[-_]env[-_]proxy(?=$|[\s"])/.test(process.env.NODE_OPTIONS ?? "");
}

function bindCapabilities(target: TargetConfig, targets: readonly TargetConfig[]) {
  const http = target.probe;
  if (http.kind !== undefined && http.kind !== "http") return undefined;
  const url = new URL(http.url);
  const host = url.hostname === "[::1]" ? "::1" : url.hostname;
  if (!isLoopback(host)) return undefined;
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  const matching = targets.filter(({ probe }) =>
    probe.kind === "tcp" && probe.port === port && canonicalIp(probe.host) === host,
  );
  const tcpTarget = matching.length === 1 ? matching[0] : undefined;
  const tcp = tcpTarget?.probe;
  const { method, expectedStatus, jsonEquals } = http;

  const httpTest = (question: string, conditions: HttpTestConditions | "response-received"): Capability => ({
    kind: "test", requires: "http-read", target: target.name, question,
    run(fact) {
      if (fact.kind !== "http") throw new Error("HTTP evidence required");
      return { assessment: testHttpEvidence(fact, conditions) };
    },
  });
  const catalog: Partial<Record<CapabilityId, Capability>> = {
    "http-read": {
      kind: "read", target: target.name, question: "What did the configured HTTP request observe?",
      timeoutMs: http.timeoutMs ?? 3000,
      async run(signal, timeoutMs) {
        const fact = await readHttpEvidence({
          url: url.href, method, timeoutMs,
          ...(jsonEquals === undefined ? {} : { readBodyForStatus: expectedStatus ?? 200 }),
        }, { signal });
        return { fact };
      },
    },
    "http-health": httpTest("Did HTTP meet the configured health condition?", { expectedStatus, jsonEquals }),
    "http-response": httpTest("Did the endpoint return an HTTP response?", "response-received"),
  };
  if (tcpTarget !== undefined && tcp?.kind === "tcp") {
    catalog["tcp-read"] = {
      kind: "read", target: tcpTarget.name, question: "What did the local TCP connection observe?",
      timeoutMs: tcp.timeoutMs ?? 3000,
      async run(signal, timeoutMs) {
        return { fact: await readTcpEvidence(tcp, timeoutMs, signal) };
      },
    };
    catalog["tcp-connect"] = {
      kind: "test", requires: "tcp-read", target: tcpTarget.name, question: "Did the local TCP handshake succeed?",
      run(fact) {
        if (fact.kind !== "tcp") throw new Error("TCP evidence required");
        return { assessment: testTcpEvidence(fact) };
      },
    };
  }
  return catalog;
}

function nextStep(steps: readonly Step[]): Selection | StopReason {
  const last = steps.at(-1);
  switch (last?.id) {
    case undefined: return { id: "http-read", reason: "diagnosis-requested" };
    case "http-read": return { id: "http-health", reason: "http-evidence-available" };
    case "http-health": return last.verdict === "healthy" ? "goal-satisfied"
      : { id: "http-response", reason: "http-health-not-established" };
    case "http-response": return last.verdict === "healthy" ? "http-response-observed"
      : { id: "tcp-read", reason: "no-http-response-observed" };
    case "tcp-read": return { id: "tcp-connect", reason: "tcp-evidence-available" };
    case "tcp-connect": return "tcp-assessed";
  }
}

/** Uses validated target configuration and facts collected by this invocation. */
export async function diagnoseLocalTarget(
  target: TargetConfig,
  targets: readonly TargetConfig[],
  options: { signal?: AbortSignal; maxSteps?: number; timeoutMs?: number } = {},
) {
  const { maxSteps = MAX_STEPS, timeoutMs = DEFAULT_DEADLINE_MS } = options;
  if (!Number.isInteger(maxSteps) || maxSteps < 0 || maxSteps > MAX_STEPS) throw new RangeError("invalid step budget");
  validateProbeTimeout(timeoutMs, "diagnosis timeout");
  const catalog = bindCapabilities(target, targets);
  const steps: Step[] = [];
  let verdict: ProbeVerdict = "indeterminate";
  const report = (stopReason: StopReason) => ({ target: target.name, verdict, stopReason, steps });
  if (options.signal?.aborted) return report("cancelled");
  if (catalog === undefined) return report("no-capability");
  if (envProxyEnabled()) return report("proxy-enabled");

  const facts = new Map<ReadId, { target: string; fact: Fact }>();
  const deadline = new AbortController();
  const expiresAt = performance.now() + timeoutMs;
  const deadlineReason = new Error("diagnosis timed out");
  const timer = setTimeout(() => deadline.abort(deadlineReason), timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  function interruption(): "timeout" | "cancelled" | undefined {
    if (performance.now() >= expiresAt) deadline.abort(deadlineReason);
    if (signal.aborted) return signal.reason === deadlineReason ? "timeout" : "cancelled";
  }

  try {
    while (true) {
      const stopped = interruption();
      if (stopped !== undefined) return report(stopped);
      const selection = nextStep(steps);
      if (typeof selection === "string") return report(selection);
      const capability = catalog[selection.id];
      if (capability === undefined) return report("no-capability");
      if (steps.length >= maxSteps) return report("step-limit");
      if (steps.some(({ id }) => id === selection.id)) return report("no-progress");

      const step = { ...selection, question: capability.question, target: capability.target };
      try {
        let result: Result;
        if (capability.kind === "read") {
          result = await capability.run(signal, capability.timeoutMs);
        } else {
          const input = facts.get(capability.requires);
          if (input?.target !== capability.target) return report("no-progress");
          result = capability.run(input.fact);
        }
        const interrupted = interruption();
        if (interrupted !== undefined) {
          steps.push({ ...step, outcome: "interrupted" });
          return report(interrupted);
        }
        if ("fact" in result) {
          const { fact } = result;
          const readId = fact.kind === "http" ? "http-read" : "tcp-read";
          if (fact.observer !== "local" || selection.id !== readId) {
            steps.push({ ...step, outcome: "failed" });
            return report("no-progress");
          }
          facts.set(readId, { target: capability.target, fact });
          const { id: evidenceId, observer, at, latencyMs } = fact;
          steps.push({ ...step, outcome: "completed", evidenceId, observer, at, latencyMs });
        } else {
          const { evidenceId, verdict: assessment, status } = result.assessment;
          steps.push({ ...step, outcome: "completed", evidenceId, verdict: assessment, status });
          if (selection.id === "http-health") verdict = assessment;
        }
      } catch {
        const interrupted = interruption();
        // Adapter exceptions may include endpoint details. Report only the step outcome.
        steps.push({ ...step, outcome: interrupted ? "interrupted" : "failed" });
        return report(interrupted ?? "no-progress");
      }
    }
  } finally {
    clearTimeout(timer);
  }
}
