import { isLoopbackIp } from "../config-values.ts";
import { readHttpEvidence, testHttpEvidence } from "../monitor/probe.ts";
import type { HttpEvidence, TargetConfig } from "../types.ts";
import { defineTest } from "./contracts.ts";
import type { ReadDefinition } from "./contracts.ts";

const HTTP_BODY = "http-body";

function httpProbe({ probe }: TargetConfig) {
  if (probe.kind === undefined || probe.kind === "http") return probe;
  throw new Error("diagnostic Read does not match the HTTP target");
}

function envProxyEnabled(): boolean {
  // An environment proxy can route even a literal loopback URL off the machine.
  return process.env.NODE_USE_ENV_PROXY === "1"
    || process.execArgv.some((arg) => /^--use[-_]env[-_]proxy$/.test(arg))
    || /(?:^|[\s"])--use[-_]env[-_]proxy(?=$|[\s"])/.test(process.env.NODE_OPTIONS ?? "");
}

export const httpRead: ReadDefinition<HttpEvidence> = {
  id: "http-read",
  description: "What did the configured HTTP request observe?",
  probeKind: "http",
  evidenceKind: "http",
  validateTarget(target, field) {
    const host = new URL(httpProbe(target).url).hostname;
    if (!isLoopbackIp(host === "[::1]" ? "::1" : host)) {
      throw new Error(field + " must use a literal loopback IP");
    }
  },
  unavailable: () => envProxyEnabled() ? "proxy-enabled" : undefined,
  bind(target, id, requirements) {
    const { url, method, expectedStatus, jsonEquals, timeoutMs } = httpProbe(target);
    const endpoint = new URL(url).href;
    const readBodyForStatus = jsonEquals !== undefined && (requirements?.includes(HTTP_BODY) ?? true)
      ? expectedStatus ?? 200 : undefined;
    return {
      id, target: target.name, kind: "read", evidenceKind: "http", question: httpRead.description,
      timeoutMs: timeoutMs ?? 3000,
      run: (signal, timeoutMs) => readHttpEvidence({
        url: endpoint, method, timeoutMs, readBodyForStatus,
      }, { signal }),
    };
  },
};

export const httpTests = {
  "http-health": defineTest(httpRead, "Did HTTP meet the configured health condition?", (target) => {
    const { expectedStatus, jsonEquals } = httpProbe(target);
    return (fact) => testHttpEvidence(fact, { expectedStatus, jsonEquals });
  }, HTTP_BODY),
  "http-response": defineTest(httpRead, "Did the endpoint return an HTTP response?", () =>
    (fact) => testHttpEvidence(fact, "response-received")),
};
