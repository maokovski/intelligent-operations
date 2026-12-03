import { isIPv4, isIPv6 } from "node:net";
import {
  readHttpEvidence, readLaunchdEvidence, readTcpEvidence, testHttpEvidence, testLaunchdEvidence, testTcpEvidence,
} from "../monitor/probe.ts";
import type {
  HttpEvidence, HttpTestConditions, LaunchdEvidence, LaunchdProbeSettings, ProbeOptions, TargetConfig, TcpEvidence,
} from "../types.ts";
import { diagnosisLimits, runDiagnosis } from "./runtime.ts";
import type { BoundCapability, Decide, DiagnosisOptions, DiagnosisReport } from "./runtime.ts";

type Fact = HttpEvidence | TcpEvidence | LaunchdEvidence;
type LaunchdOptions = Pick<ProbeOptions, "platform" | "commandRunner">;
type LocalReport = Omit<DiagnosisReport, "stopReason"> & {
  stopReason: DiagnosisReport["stopReason"] | "proxy-enabled" | "http-response-observed" | "tcp-assessed" | "launchd-assessed";
};

function localReport(result: DiagnosisReport): LocalReport {
  if (result.stopReason !== "policy-stopped") return result;
  const { policyReason, ...report } = result;
  // Preserve the existing CLI reasons for the built-in local policies.
  switch (policyReason) {
    case "http-response-observed":
    case "tcp-assessed":
    case "launchd-assessed": return { ...report, stopReason: policyReason };
    case "tcp-capability-unavailable": return { ...report, stopReason: "no-capability" };
    default: return result;
  }
}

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

function bindHttp(target: TargetConfig, targets: readonly TargetConfig[]) {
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

  const httpTest = (
    id: string, question: string, conditions: HttpTestConditions | "response-received",
  ): BoundCapability<Fact> => ({
    id, kind: "test", evidenceKind: "http", requires: "http-read", target: target.name, question,
    run(fact) {
      if (fact.kind !== "http") throw new Error("HTTP evidence required");
      return testHttpEvidence(fact, conditions);
    },
  });
  const catalog: BoundCapability<Fact>[] = [
    {
      id: "http-read", kind: "read", evidenceKind: "http", target: target.name, question: "What did the configured HTTP request observe?",
      timeoutMs: http.timeoutMs ?? 3000,
      async run(signal, timeoutMs) {
        return readHttpEvidence({
          url: url.href, method, timeoutMs,
          ...(jsonEquals === undefined ? {} : { readBodyForStatus: expectedStatus ?? 200 }),
        }, { signal });
      },
    },
    httpTest("http-health", "Did HTTP meet the configured health condition?", { expectedStatus, jsonEquals }),
    httpTest("http-response", "Did the endpoint return an HTTP response?", "response-received"),
  ];
  if (tcpTarget !== undefined && tcp?.kind === "tcp") {
    catalog.push({
      id: "tcp-read", kind: "read", evidenceKind: "tcp", target: tcpTarget.name, question: "What did the local TCP connection observe?",
      timeoutMs: tcp.timeoutMs ?? 3000,
      async run(signal, timeoutMs) {
        return readTcpEvidence(tcp, timeoutMs, signal);
      },
    }, {
      id: "tcp-connect", kind: "test", evidenceKind: "tcp", requires: "tcp-read", target: tcpTarget.name, question: "Did the local TCP handshake succeed?",
      run(fact) {
        if (fact.kind !== "tcp") throw new Error("TCP evidence required");
        return testTcpEvidence(fact);
      },
    });
  }
  return catalog;
}

const decideHttp: Decide = ({ evidence, capabilities }) => {
  const last = evidence.at(-1);
  switch (last?.id) {
    case undefined: return { id: "http-read", reason: "diagnosis-requested" };
    case "http-read": return { id: "http-health", reason: "http-evidence-available" };
    case "http-health": return last.verdict === "healthy" ? { stop: true }
      : { id: "http-response", reason: "http-health-not-established" };
    case "http-response": return last.verdict === "healthy" ? { stop: true, reason: "http-response-observed" }
      : capabilities.some(({ id }) => id === "tcp-read")
        ? { id: "tcp-read", reason: "no-http-response-observed" }
        : { stop: true, reason: "tcp-capability-unavailable" };
    case "tcp-read": return { id: "tcp-connect", reason: "tcp-evidence-available" };
    case "tcp-connect": return { stop: true, reason: "tcp-assessed" };
    default: return { stop: true };
  }
};

function bindLaunchd(target: string, probe: LaunchdProbeSettings, options?: LaunchdOptions): BoundCapability<Fact>[] {
  const test = (id: string, question: string, requireRunning: boolean): BoundCapability<Fact> => ({
    id, target, question, kind: "test", evidenceKind: "launchd", requires: "launchd-read",
    run(fact) {
      if (fact.kind !== "launchd") throw new Error("launchd evidence required");
      return testLaunchdEvidence(fact, requireRunning);
    },
  });
  return [
    {
      id: "launchd-read", target, question: "What state did launchd report for the configured service?",
      kind: "read", evidenceKind: "launchd", timeoutMs: probe.timeoutMs ?? 3000,
      run: (signal, timeoutMs) => readLaunchdEvidence(probe, timeoutMs, { ...options, signal }),
    },
    test("launchd-loaded", "Is the service loaded?", false),
    test("launchd-running", "Is the service running?", true),
  ];
}

const decideLaunchd: Decide = ({ goal, evidence }) => {
  const last = evidence.at(-1);
  if (last === undefined) return { id: "launchd-read", reason: "diagnosis-requested" };
  if (last.id === "launchd-read") return { id: goal.testId, reason: "launchd-evidence-available" };
  if (last.id === goal.testId && last.verdict === "healthy") return { stop: true };
  if (last.id === "launchd-running") return { id: "launchd-loaded", reason: "running-not-established" };
  return { stop: true, reason: "launchd-assessed" };
};

/** Uses validated target configuration and facts collected by this invocation. */
export async function diagnoseLocalTarget(
  target: TargetConfig, targets: readonly TargetConfig[], options: DiagnosisOptions & { launchd?: LaunchdOptions } = {},
): Promise<LocalReport> {
  diagnosisLimits(options);
  const stopped = (stopReason: LocalReport["stopReason"]): LocalReport =>
    ({ target: target.name, verdict: "indeterminate", stopReason, steps: [] });
  if (options.signal?.aborted) return stopped("cancelled");
  if (target.probe.kind === "launchd") {
    const testId = target.probe.requireRunning === false ? "launchd-loaded" : "launchd-running";
    const catalog = bindLaunchd(target.name, target.probe, options.launchd);
    return localReport(await runDiagnosis({ target: target.name, testId }, catalog, decideLaunchd, options));
  }
  const catalog = bindHttp(target, targets);
  if (catalog === undefined) return stopped("no-capability");
  if (envProxyEnabled()) return stopped("proxy-enabled");
  return localReport(await runDiagnosis({ target: target.name, testId: "http-health" }, catalog, decideHttp, options));
}
