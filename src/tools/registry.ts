import type { RecoverySettings } from "../types.ts";
import type { ReadDefinition, TestDefinition, WriteDefinition } from "./contracts.ts";
import { httpRead, httpTests } from "./http.ts";
import { launchdRead, launchdTests } from "./launchd.ts";
import { supervisedRestart } from "./supervised-write.ts";
import { tcpRead, tcpTests } from "./tcp.ts";

const reads: readonly ReadDefinition[] = [httpRead, tcpRead, launchdRead];
const tests = { ...httpTests, ...tcpTests, ...launchdTests };
const writes = { [supervisedRestart.id]: supervisedRestart } satisfies Record<RecoverySettings["kind"], WriteDefinition>;

export type BusinessTest = keyof typeof tests;

export function isBusinessTest(value: unknown): value is BusinessTest {
  return typeof value === "string" && Object.hasOwn(tests, value);
}

export function findRead(kind: ReadDefinition["probeKind"]): ReadDefinition | undefined {
  return reads.find(({ probeKind }) => probeKind === kind);
}

export function getTest(test: BusinessTest): TestDefinition {
  return tests[test];
}

export function getWrite(kind: RecoverySettings["kind"]): WriteDefinition {
  return writes[kind];
}
