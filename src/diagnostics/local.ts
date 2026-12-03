import { isIPv4, isIPv6 } from "node:net";
import { isLoopbackIp } from "../config.ts";
import type { TargetConfig } from "../types.ts";
import { bindRead, bindTest, envProxyEnabled } from "./probes.ts";
import type { LaunchdOptions } from "./probes.ts";
import { diagnosisLimits, runDiagnosis } from "./runtime.ts";
import type { Decide, DiagnosisOptions, DiagnosisReport } from "./runtime.ts";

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

function canonicalIp(host: string): string | undefined {
  if (isIPv4(host)) return host;
  if (isIPv6(host)) return URL.parse(`http://[${host}]/`)?.hostname.slice(1, -1);
}

function bindHttp(target: TargetConfig, targets: readonly TargetConfig[]) {
  const http = target.probe;
  if (http.kind !== undefined && http.kind !== "http") return undefined;
  const url = new URL(http.url);
  const host = url.hostname === "[::1]" ? "::1" : url.hostname;
  if (!isLoopbackIp(host)) return undefined;
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  const matching = targets.filter(({ probe }) =>
    probe.kind === "tcp" && probe.port === port && canonicalIp(probe.host) === host,
  );
  const tcpTarget = matching.length === 1 ? matching[0] : undefined;
  const catalog = [
    bindRead(target, "http-read"),
    bindTest(target, "http-health", "http-health", "http-read"),
    bindTest(target, "http-response", "http-response", "http-read"),
  ];
  if (tcpTarget !== undefined) {
    catalog.push(bindRead(tcpTarget, "tcp-read"), bindTest(tcpTarget, "tcp-connect", "tcp-connect", "tcp-read"));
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

const decideLaunchd: Decide = ({ goal, evidence }) => {
  if (!("testId" in goal)) return { stop: true };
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
    const catalog = [
      bindRead(target, "launchd-read", options.launchd),
      bindTest(target, "launchd-loaded", "launchd-loaded", "launchd-read"),
      bindTest(target, "launchd-running", "launchd-running", "launchd-read"),
    ];
    return localReport(await runDiagnosis({ target: target.name, testId }, catalog, decideLaunchd, options));
  }
  const catalog = bindHttp(target, targets);
  if (catalog === undefined) return stopped("no-capability");
  if (envProxyEnabled()) return stopped("proxy-enabled");
  return localReport(await runDiagnosis({ target: target.name, testId: "http-health" }, catalog, decideHttp, options));
}
