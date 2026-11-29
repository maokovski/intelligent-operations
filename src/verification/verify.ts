import { probe } from "../monitor/probe.ts";
import type { ProbeEvent, TargetConfig, VerificationEvent } from "../types.ts";

export type ProbeFn = (target: TargetConfig) => Promise<ProbeEvent>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Independent verification. It never reads the action result; it only trusts
 * fresh probe evidence gathered after the action returned.
 */
export async function verifyRecovery(target: TargetConfig, probeFn: ProbeFn = probe): Promise<VerificationEvent> {
  const attempts = target.verification?.attempts ?? 5;
  const delayMs = target.verification?.delayMs ?? 1000;
  const observed: ProbeEvent[] = [];

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = await probeFn(target);
    observed.push(result);
    if (result.ok) {
      return { ok: true, attempts: attempt, at: new Date().toISOString(), observed };
    }
    if (attempt < attempts) {
      await sleep(delayMs);
    }
  }

  return { ok: false, attempts, at: new Date().toISOString(), observed };
}
