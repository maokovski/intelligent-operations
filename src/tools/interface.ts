import { validateInterfaceName } from "../config-values.ts";
import { readInterfaceEvidence, testInterfaceEvidence } from "../monitor/probe.ts";
import type { InterfaceEvidence, TargetConfig } from "../types.ts";
import { defineTest } from "./contracts.ts";
import type { ReadDefinition } from "./contracts.ts";

function interfaceProbe({ probe }: TargetConfig) {
  if (probe.kind === "interface") return probe;
  throw new Error("diagnostic Read does not match the interface target");
}

export const interfaceRead: ReadDefinition<InterfaceEvidence> = {
  id: "interface-read",
  description: "What did the local network interface observation show?",
  probeKind: "interface",
  evidenceKind: "interface",
  validateTarget(target, field) {
    validateInterfaceName(interfaceProbe(target).interface, field + ".interface");
  },
  bind(target, id, _requirements, { platform, commandRunner, networkInterfacesImpl }) {
    const probe = interfaceProbe(target);
    return {
      id, target: target.name, kind: "read", evidenceKind: "interface", question: interfaceRead.description,
      timeoutMs: probe.timeoutMs ?? 3000,
      run: (signal, timeoutMs) => readInterfaceEvidence(probe.interface, timeoutMs, {
        signal, platform, commandRunner, networkInterfacesImpl,
      }),
    };
  },
};

export const interfaceTests = {
  "interface-ready": defineTest(interfaceRead, "Did the interface meet its configured readiness condition?", (target) => {
    const { requireIpv4 } = interfaceProbe(target);
    return (fact) => testInterfaceEvidence(fact, requireIpv4);
  }),
};
