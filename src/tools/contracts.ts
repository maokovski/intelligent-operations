import type { BoundRead, BoundTest, BoundWrite } from "../diagnostics/runtime.ts";
import type {
  LocalEvidence, LocalEvidenceKind, ProbeAssessment, ProbeOptions, TargetConfig, WriteConfirmation,
} from "../types.ts";

export type DiagnosticFact = LocalEvidence<LocalEvidenceKind>;

export type ReadDefinition<F extends DiagnosticFact = DiagnosticFact> = {
  id: string;
  description: string;
  probeKind: NonNullable<TargetConfig["probe"]["kind"]>;
  evidenceKind: F["kind"];
  validateTarget(target: TargetConfig, field: string): void;
  unavailable?: () => string | undefined;
  bind(
    target: TargetConfig, id: string, requirements: readonly string[] | undefined, options: ProbeOptions,
  ): BoundRead<F>;
};

export type TestDefinition = {
  read: ReadDefinition;
  description: string;
  readRequirement?: string;
  bind(target: TargetConfig, id: string, requires: string): BoundTest<DiagnosticFact>;
};

export type WriteDefinition = {
  id: string;
  description: string;
  probeKinds?: readonly ReadDefinition["probeKind"][];
  validateTarget(target: TargetConfig, targets: readonly TargetConfig[], field: string): void;
  /** Binding constructs a capability. Write authorization and effects belong to its execution path. */
  bind(
    target: TargetConfig, requires: string, targets: readonly TargetConfig[],
    confirm: (signal: AbortSignal) => Promise<WriteConfirmation>, stateDir?: string,
  ): BoundWrite;
};

export function defineTest<F extends DiagnosticFact>(
  read: ReadDefinition<F>,
  description: string,
  bindAssessment: (target: TargetConfig) => (fact: F) => ProbeAssessment,
  readRequirement?: string,
): TestDefinition {
  return {
    read, description, readRequirement,
    bind(target, id, requires) {
      const assess = bindAssessment(target);
      return {
        id, target: target.name, kind: "test", requires, evidenceKind: read.evidenceKind, question: description,
        run(fact) {
          if (fact.kind !== read.evidenceKind) throw new Error("diagnostic facts do not match the target");
          // The Read owns the evidence kind and its Test validates the domain payload.
          return assess(fact as F);
        },
      };
    },
  };
}
