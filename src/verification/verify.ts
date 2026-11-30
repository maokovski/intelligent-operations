import { probe } from "../monitor/probe.ts";
import type { ProbeEvent, ProbeFn, TargetConfig, VerificationEvent } from "../types.ts";

export type { ProbeFn };

export type VerifyOptions = {
  signal?: AbortSignal;
};

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || isAborted(signal)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Independent verification. It never reads the action result; it only trusts
 * fresh probe evidence gathered after the action returned. When cancelled, it
 * performs at most one final observation without waiting through retry delays.
 */
export async function verifyRecovery(
  target: TargetConfig,
  probeFn: ProbeFn = probe,
  options: VerifyOptions = {},
): Promise<VerificationEvent> {
  const configuredAttempts = target.verification?.attempts ?? 5;
  const attempts = isAborted(options.signal) ? 1 : configuredAttempts;
  const delayMs = target.verification?.delayMs ?? 1000;
  const observed: ProbeEvent[] = [];

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = await probeFn(target, { signal: options.signal });
    observed.push(result);
    if (result.ok) {
      return { ok: true, attempts: attempt, at: new Date().toISOString(), observed };
    }
    if (isAborted(options.signal)) {
      return { ok: false, attempts: attempt, at: new Date().toISOString(), observed };
    }
    if (attempt < attempts) {
      await sleep(delayMs, options.signal);
      if (isAborted(options.signal)) {
        return { ok: false, attempts: attempt, at: new Date().toISOString(), observed };
      }
    }
  }

  return { ok: false, attempts, at: new Date().toISOString(), observed };
}
