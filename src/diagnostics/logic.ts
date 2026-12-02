import type { ProbeVerdict } from "../types.ts";

export type DiagnosisVerdict = ProbeVerdict;

// The adapter verifies source identity and freshness before returning metadata.
export type DiagnosisSource = {
  requestId: string;
  observerId: string;
  checkId: string;
  targetId: string;
  observedAt: number;
};

type TestResult = DiagnosisVerdict | { verdict: DiagnosisVerdict; source?: DiagnosisSource };

type DiagnosisCheck = {
  id: string;
  // The reader owns any resources and must release them when the signal aborts.
  read: (signal: AbortSignal) => Promise<unknown>;
  test: (value: unknown) => TestResult;
};

type DiagnosisRule = {
  when: Readonly<Record<string, DiagnosisVerdict>>;
  next: string;
};

export type DiagnosisChooser = (
  input: {
    observations: readonly { id: string; verdict: DiagnosisVerdict }[];
    candidates: readonly string[];
  },
  signal: AbortSignal,
) => Promise<string | null>;

type DiagnosisOptions = {
  checks: readonly DiagnosisCheck[];
  start: string;
  goal: string;
  rules?: readonly DiagnosisRule[];
  choose?: DiagnosisChooser;
  maxSteps?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
};

type Selection =
  | { id: string; selectedBy: "start" | "model" }
  | { id: string; selectedBy: "rule"; ruleIndex: number };

type DiagnosisObservation = Selection & {
  verdict: DiagnosisVerdict;
  // Local completion time, independent of any source timestamp in the raw evidence.
  observedAt: string;
  source?: DiagnosisSource;
  issue?: "read-failed" | "test-failed";
};

type StopReason =
  | "goal-healthy"
  | "no-next-check"
  | "chooser-stopped"
  | "invalid-choice"
  | "chooser-failed"
  | "step-limit"
  | "timeout"
  | "cancelled";

type DiagnosisReport = {
  verdict: DiagnosisVerdict;
  stopReason: StopReason;
  observations: DiagnosisObservation[];
};

const MAX_CHECKS = 32;
const MAX_TIMEOUT_MS = 60_000;
const CHECK_ID = /^[a-z][a-z0-9-]{0,63}$/;
const SOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isVerdict(value: unknown): value is DiagnosisVerdict {
  return value === "healthy" || value === "unhealthy" || value === "indeterminate";
}

function isSourceId(value: unknown): value is string {
  return typeof value === "string" && SOURCE_ID.test(value);
}

function snapshotSource(source: unknown, check: string): DiagnosisSource | undefined {
  if (typeof source !== "object" || source === null) return undefined;
  const { requestId, observerId, checkId, targetId, observedAt } = source as Partial<DiagnosisSource>;
  if (!isSourceId(requestId) || !isSourceId(observerId) || checkId !== check || !isSourceId(targetId) ||
      typeof observedAt !== "number" || !Number.isSafeInteger(observedAt) || observedAt < 0 ||
      observedAt > Date.now()) {
    return undefined;
  }
  return { requestId, observerId, checkId, targetId, observedAt };
}

function prepareChecks(options: DiagnosisOptions) {
  if (options.checks.length < 1 || options.checks.length > MAX_CHECKS) {
    throw new RangeError("Invalid number of diagnosis checks");
  }

  const checks = new Map<string, DiagnosisCheck>();
  for (const check of options.checks) {
    if (typeof check.id !== "string" || !CHECK_ID.test(check.id) || checks.has(check.id) ||
        typeof check.read !== "function" || typeof check.test !== "function") {
      throw new TypeError("Invalid or duplicate diagnosis check");
    }
    checks.set(check.id, { id: check.id, read: check.read, test: check.test });
  }

  if (!checks.has(options.start) || !checks.has(options.goal)) {
    throw new TypeError("Unknown start or goal diagnosis check");
  }

  const rules = (options.rules ?? []).map(({ when, next }) => {
    const conditions = Object.entries(when);
    if (!checks.has(next) || conditions.some(([id, verdict]) => !checks.has(id) || !isVerdict(verdict))) {
      throw new TypeError("Invalid diagnosis rule");
    }
    return { conditions, next };
  });

  return { checks, rules };
}

async function untilAbort<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let rejectOnAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    rejectOnAbort = () => reject(signal.reason);
    signal.addEventListener("abort", rejectOnAbort, { once: true });
  });
  try {
    // Register both outcomes before invoking an adapter, including synchronous throws.
    return await Promise.race([aborted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return run();
    })]);
  } finally {
    signal.removeEventListener("abort", rejectOnAbort);
  }
}

async function observe(check: DiagnosisCheck, signal: AbortSignal) {
  let value: unknown;
  try {
    value = await untilAbort(signal, () => check.read(signal));
  } catch {
    signal.throwIfAborted();
    return { verdict: "indeterminate", issue: "read-failed" } as const;
  }

  signal.throwIfAborted();
  try {
    const result = check.test(value);
    if (isVerdict(result)) return { verdict: result };
    if (typeof result === "object" && result !== null && isVerdict(result.verdict)) {
      if (result.source === undefined) return { verdict: result.verdict };
      const source = snapshotSource(result.source, check.id);
      if (source !== undefined) return { verdict: result.verdict, source };
    }
  } catch {
    // Errors from adapters can contain operational data.
  }
  return { verdict: "indeterminate", issue: "test-failed" } as const;
}

/** Execute a bounded sequence of registered read-only checks for one goal. */
export async function runDiagnosis(options: DiagnosisOptions): Promise<DiagnosisReport> {
  const { start, goal, choose, signal: parentSignal, maxSteps = 8, timeoutMs = 15_000 } = options;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_CHECKS ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError("Invalid diagnosis budget");
  }
  const { checks, rules } = prepareChecks(options);

  const deadline = new AbortController();
  const deadlineReason = new Error("Diagnosis timed out");
  const timeout = setTimeout(() => deadline.abort(deadlineReason), timeoutMs);
  const expiresAt = performance.now() + timeoutMs;
  const signal = parentSignal ? AbortSignal.any([parentSignal, deadline.signal]) : deadline.signal;
  const observations: DiagnosisObservation[] = [];
  const verdicts = new Map<string, DiagnosisVerdict>();
  const finish = (stopReason: StopReason): DiagnosisReport => ({
    verdict: verdicts.get(goal) ?? "indeterminate",
    stopReason,
    observations,
  });
  const checkBudget = () => {
    if (performance.now() >= expiresAt) deadline.abort(deadlineReason);
    signal.throwIfAborted();
  };

  let selection: Selection = { id: start, selectedBy: "start" };
  try {
    for (let step = 0; step < maxSteps; step++) {
      checkBudget();
      const check = checks.get(selection.id)!;
      const result = await observe(check, signal);
      checkBudget();
      verdicts.set(selection.id, result.verdict);
      observations.push({ ...selection, ...result, observedAt: new Date().toISOString() });

      if (verdicts.get(goal) === "healthy") return finish("goal-healthy");

      const candidates = [...checks.keys()].filter((id) => !verdicts.has(id));
      if (candidates.length === 0) return finish("no-next-check");
      if (step + 1 >= maxSteps) return finish("step-limit");

      const ruleIndex = rules.findIndex(({ conditions, next }) =>
        !verdicts.has(next) && conditions.every(([id, verdict]) => verdicts.get(id) === verdict));
      if (ruleIndex !== -1) {
        selection = { id: rules[ruleIndex]!.next, selectedBy: "rule", ruleIndex };
        continue;
      }

      if (choose === undefined) return finish("no-next-check");

      let choice: string | null;
      try {
        // Hand the chooser a fresh projection so it cannot mutate the allowlist or trace.
        choice = await untilAbort(signal, () => choose({
          observations: observations.map(({ id, verdict }) => ({ id, verdict })),
          candidates: [...candidates],
        }, signal));
      } catch {
        checkBudget();
        return finish("chooser-failed");
      }

      checkBudget();
      if (choice === null) return finish("chooser-stopped");
      if (!candidates.includes(choice)) return finish("invalid-choice");
      selection = { id: choice, selectedBy: "model" };
    }
    return finish("step-limit");
  } catch (error) {
    if (!signal.aborted) throw error;
    return finish(signal.reason === deadlineReason ? "timeout" : "cancelled");
  } finally {
    clearTimeout(timeout);
  }
}
