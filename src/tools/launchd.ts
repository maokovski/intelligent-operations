import { readLaunchdEvidence, testLaunchdEvidence } from "../monitor/probe.ts";
import type { LaunchdEvidence, TargetConfig } from "../types.ts";
import { defineTest } from "./contracts.ts";
import type { ReadDefinition } from "./contracts.ts";

function launchdProbe({ probe }: TargetConfig) {
  if (probe.kind === "launchd") return probe;
  throw new Error("diagnostic Read does not match the launchd target");
}

export const launchdRead: ReadDefinition<LaunchdEvidence> = {
  id: "launchd-read",
  description: "What state did launchd report for the configured service?",
  probeKind: "launchd",
  evidenceKind: "launchd",
  validateTarget: launchdProbe,
  bind(target, id, _requirements, { platform, commandRunner }) {
    const probe = launchdProbe(target);
    return {
      id, target: target.name, kind: "read", evidenceKind: "launchd", question: launchdRead.description,
      timeoutMs: probe.timeoutMs ?? 3000,
      run: (signal, timeoutMs) => readLaunchdEvidence(probe, timeoutMs, { platform, commandRunner, signal }),
    };
  },
};

export const launchdTests = {
  "launchd-loaded": defineTest(launchdRead, "Is the service loaded?", () =>
    (fact) => testLaunchdEvidence(fact, false)),
  "launchd-running": defineTest(launchdRead, "Is the service running?", () =>
    (fact) => testLaunchdEvidence(fact, true)),
};
