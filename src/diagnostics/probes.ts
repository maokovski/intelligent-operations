import {
  readHttpEvidence, readLaunchdEvidence, readTcpEvidence, testHttpEvidence, testLaunchdEvidence, testTcpEvidence,
} from "../monitor/probe.ts";
import { BUSINESS_TEST_KIND } from "../types.ts";
import type { BusinessTest, HttpEvidence, LaunchdEvidence, ProbeOptions, TargetConfig, TcpEvidence } from "../types.ts";
import type { BoundCapability } from "./runtime.ts";

export type DiagnosticFact = HttpEvidence | TcpEvidence | LaunchdEvidence;
export type LaunchdOptions = Pick<ProbeOptions, "platform" | "commandRunner">;

const QUESTIONS = {
  "http-health": "Did HTTP meet the configured health condition?",
  "http-response": "Did the endpoint return an HTTP response?",
  "tcp-connect": "Did the local TCP handshake succeed?",
  "launchd-loaded": "Is the service loaded?",
  "launchd-running": "Is the service running?",
} satisfies Record<BusinessTest, string>;

export function envProxyEnabled(): boolean {
  // Node's opt-in proxy can route even a literal loopback URL off the machine.
  return process.env.NODE_USE_ENV_PROXY === "1"
    || process.execArgv.some((arg) => /^--use[-_]env[-_]proxy$/.test(arg))
    || /(?:^|[\s"])--use[-_]env[-_]proxy(?=$|[\s"])/.test(process.env.NODE_OPTIONS ?? "");
}

export function bindRead(
  { name: target, probe }: TargetConfig, id: string,
  { readHttpBody = true, launchd }: { readHttpBody?: boolean; launchd?: LaunchdOptions } = {},
): BoundCapability<DiagnosticFact> {
  switch (probe.kind) {
    case undefined:
    case "http": {
      const { url, method, expectedStatus, jsonEquals } = probe;
      const endpoint = new URL(url).href;
      const readBodyForStatus = readHttpBody && jsonEquals !== undefined ? expectedStatus ?? 200 : undefined;
      return {
        id, target, kind: "read", evidenceKind: "http", question: "What did the configured HTTP request observe?",
        timeoutMs: probe.timeoutMs ?? 3000,
        run: (signal, timeoutMs) => readHttpEvidence({
          url: endpoint, method, timeoutMs, readBodyForStatus,
        }, { signal }),
      };
    }
    case "tcp":
      return {
        id, target, kind: "read", evidenceKind: "tcp", question: "What did the local TCP connection observe?",
        timeoutMs: probe.timeoutMs ?? 3000,
        run: (signal, timeoutMs) => readTcpEvidence(probe, timeoutMs, signal),
      };
    case "launchd":
      return {
        id, target, kind: "read", evidenceKind: "launchd", question: "What state did launchd report for the configured service?",
        timeoutMs: probe.timeoutMs ?? 3000,
        run: (signal, timeoutMs) => readLaunchdEvidence(probe, timeoutMs, { ...launchd, signal }),
      };
    default: throw new Error("unsupported diagnostic Read");
  }
}

export function bindTest(
  { name: target, probe }: TargetConfig, id: string, test: BusinessTest, requires: string,
): BoundCapability<DiagnosticFact> {
  const evidenceKind = BUSINESS_TEST_KIND[test];
  if (evidenceKind !== (probe.kind ?? "http")) throw new Error("diagnostic Test does not match the target");
  return {
    id, target, kind: "test", evidenceKind, requires, question: QUESTIONS[test],
    run(fact) {
      switch (fact.kind) {
        case "http":
          if (probe.kind === "http" || probe.kind === undefined) {
            const { expectedStatus, jsonEquals } = probe;
            return testHttpEvidence(fact, test === "http-response" ? "response-received" : { expectedStatus, jsonEquals });
          }
          break;
        case "tcp":
          if (probe.kind === "tcp") return testTcpEvidence(fact);
          break;
        case "launchd":
          if (probe.kind === "launchd") return testLaunchdEvidence(fact, test === "launchd-running");
          break;
      }
      throw new Error("diagnostic facts do not match the target");
    },
  };
}
