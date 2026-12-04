import type { BusinessConfig, ProbeOptions, TargetConfig } from "../types.ts";
import type { ReadDefinition, WriteDefinition } from "./contracts.ts";
import { findRead, getTest, getWrite } from "./registry.ts";
import type { BusinessTest } from "./registry.ts";

export function bindRead(target: TargetConfig, id?: string, options: ProbeOptions = {}) {
  const read = findRead(target.probe.kind ?? "http");
  if (read === undefined) throw new Error("unsupported diagnostic Read");
  read.validateTarget(target, "diagnostic target");
  return read.bind(target, id ?? read.id, undefined, options);
}

export function resolveTest(test: BusinessTest, target: TargetConfig, field: string) {
  const definition = getTest(test);
  if (definition.read !== findRead(target.probe.kind ?? "http")) {
    throw new Error(field + ".test does not match the target probe kind");
  }
  definition.read.validateTarget(target, field + ".target");
  return definition;
}

export function bindTest(target: TargetConfig, id: string, test: BusinessTest, requires: string) {
  return resolveTest(test, target, "diagnostic binding").bind(target, id, requires);
}

export function bindBusinessChecks(
  checks: BusinessConfig["checks"], targets: readonly TargetConfig[], options: ProbeOptions = {},
) {
  const groups = new Map<string, { target: TargetConfig; read: ReadDefinition; requirements: Set<string> }>();
  const tests = checks.map(({ id, target, test }) => {
    const registered = targets.find(({ name }) => name === target);
    if (registered === undefined) throw new Error("business target is not registered");
    const definition = resolveTest(test, registered, "business");
    const readId = "read:" + target;
    let group = groups.get(readId);
    if (group === undefined) {
      group = { target: registered, read: definition.read, requirements: new Set() };
      groups.set(readId, group);
    }
    if (definition.readRequirement !== undefined) group.requirements.add(definition.readRequirement);
    return definition.bind(registered, id, readId);
  });
  const reads = [...groups].map(([id, { target, read, requirements }]) => read.bind(target, id, [...requirements], options));
  const unavailable = [...groups.values()].map(({ read }) => read.unavailable?.()).find((reason) => reason !== undefined);
  return { capabilities: [...reads, ...tests], unavailable };
}

export const bindRegisteredWrite: WriteDefinition["bind"] = (target, requires, targets, confirm, stateDir) => {
  return resolveWrite(target).bind(target, requires, targets, confirm, stateDir);
};

export function resolveWrite(target: TargetConfig) {
  // Preserve supervised handling for a target with no recovery configured. The Supervisor decides authorization.
  return getWrite(target.recovery?.kind ?? "restart");
}
