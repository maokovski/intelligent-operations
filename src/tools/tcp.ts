import { isLoopbackIp } from "../config-values.ts";
import { readTcpEvidence, testTcpEvidence } from "../monitor/probe.ts";
import type { TargetConfig, TcpEvidence } from "../types.ts";
import { defineTest } from "./contracts.ts";
import type { ReadDefinition } from "./contracts.ts";

function tcpProbe({ probe }: TargetConfig) {
  if (probe.kind === "tcp") return probe;
  throw new Error("diagnostic Read does not match the TCP target");
}

export const tcpRead: ReadDefinition<TcpEvidence> = {
  id: "tcp-read",
  description: "What did the local TCP connection observe?",
  probeKind: "tcp",
  evidenceKind: "tcp",
  validateTarget(target, field) {
    if (!isLoopbackIp(tcpProbe(target).host)) throw new Error(field + " must use a literal loopback IP");
  },
  bind(target, id) {
    const probe = tcpProbe(target);
    return {
      id, target: target.name, kind: "read", evidenceKind: "tcp", question: tcpRead.description,
      timeoutMs: probe.timeoutMs ?? 3000,
      run: (signal, timeoutMs) => readTcpEvidence(probe, timeoutMs, signal),
    };
  },
};

export const tcpTests = {
  "tcp-connect": defineTest(tcpRead, "Did the TCP handshake succeed?", () => testTcpEvidence),
};
