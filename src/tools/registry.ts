import type { RecoverySettings } from "../types.ts";
import type { ReadDefinition, TestDefinition, WriteDefinition } from "./contracts.ts";
import { httpRead, httpTests } from "./http.ts";
import { interfaceRead, interfaceTests } from "./interface.ts";
import { launchdRead, launchdTests } from "./launchd.ts";
import { supervisedRestart } from "./supervised-write.ts";
import { tcpRead, tcpTests } from "./tcp.ts";

function addUnique<T>(index: Map<string, T>, key: string, item: T, label: string): void {
  if (index.has(key)) throw new Error(`duplicate ${label}: ${key}`);
  index.set(key, item);
}

export function buildRegistry(
  reads: readonly ReadDefinition[], testGroups: readonly Readonly<Record<string, TestDefinition>>[],
  writes: readonly WriteDefinition[],
) {
  const readsById = new Map<string, ReadDefinition>();
  const readsByProbe = new Map<string, ReadDefinition>();
  for (const read of reads) {
    addUnique(readsById, read.id, read, "Read ID");
    addUnique(readsByProbe, read.probeKind, read, "Read probe kind");
  }
  const testsById = new Map<string, TestDefinition>();
  for (const group of testGroups) {
    for (const [id, test] of Object.entries(group)) {
      if (readsById.get(test.read.id) !== test.read) {
        throw new Error(`Test ${id} requires an unregistered Read: ${test.read.id}`);
      }
      addUnique(testsById, id, test, "Test ID");
    }
  }
  const writesById = new Map<string, WriteDefinition>();
  for (const write of writes) addUnique(writesById, write.id, write, "Write ID");
  return { readsByProbe, testsById, writesById };
}

const testGroups = [httpTests, tcpTests, launchdTests, interfaceTests] as const;
const registry = buildRegistry([httpRead, tcpRead, launchdRead, interfaceRead], testGroups, [supervisedRestart]);

/** Public metadata only. Listing tools never binds or runs them. */
export function describeRegisteredTools() {
  return {
    read: [...registry.readsByProbe.values()].map(({ id, description, probeKind, evidenceKind }) => ({
      id, description, probeKind, evidenceKind,
    })),
    test: [...registry.testsById].map(([id, { description, read, readRequirement }]) => ({
      id, description, probeKind: read.probeKind, requires: read.id,
      ...(readRequirement === undefined ? {} : { readRequirement }),
    })),
    write: [...registry.writesById.values()].map(({ id, description, probeKinds }) => ({
      id, description, authorization: "required" as const,
      ...(probeKinds === undefined ? {} : { probeKinds: [...probeKinds] }),
    })),
  };
}

type Keys<T> = T extends object ? keyof T : never;
export type BusinessTest = Keys<(typeof testGroups)[number]>;

export function isBusinessTest(value: unknown): value is BusinessTest {
  return typeof value === "string" && registry.testsById.has(value);
}

export function findRead(kind: ReadDefinition["probeKind"]): ReadDefinition | undefined {
  return registry.readsByProbe.get(kind);
}

export function getTest(test: BusinessTest): TestDefinition {
  const definition = registry.testsById.get(test);
  if (definition === undefined) throw new Error(`unregistered Test: ${test}`);
  return definition;
}

export function getWrite(kind: RecoverySettings["kind"]): WriteDefinition {
  const definition = registry.writesById.get(kind);
  if (definition === undefined) throw new Error(`unregistered Write: ${kind}`);
  return definition;
}
