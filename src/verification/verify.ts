import { probe } from "../monitor/probe.ts";
import type { ProbeEvent, ProbeFn, TargetConfig, VerificationEvent } from "../types.ts";

export type { ProbeFn };

export type VerifyOptions = {
  signal?: AbortSignal;
  singleAttempt?: boolean;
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
 * Independent verification trusts only fresh probe evidence. Callers run it
 * after an action returns or to check whether an open incident can close.
 * Post-action cancellation also requests one final bounded observation.
 */
export async function verifyRecovery(
  target: TargetConfig,
  probeFn: ProbeFn = probe,
  options: VerifyOptions = {},
): Promise<VerificationEvent> {
  const configuredAttempts = target.verification?.attempts ?? 5;
  const attempts = options.singleAttempt || isAborted(options.signal) ? 1 : configuredAttempts;
  const delayMs = target.verification?.delayMs ?? 1000;
  const configuredProbe = target.verification?.probe;
  const verificationTarget = configuredProbe === undefined ? target : { ...target, probe: configuredProbe };
  const observed: ProbeEvent[] = [];

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const abortedBeforeProbe = isAborted(options.signal);
    const result = await probeFn(verificationTarget, { signal: options.signal });
    observed.push(result);
    if (result.ok) {
      return { ok: true, attempts: observed.length, at: new Date().toISOString(), observed };
    }
    if (abortedBeforeProbe || options.singleAttempt) {
      // An already-cancelled probe is bounded, and closing an incident has no retry loop.
      return { ok: false, attempts: observed.length, at: new Date().toISOString(), observed };
    }
    if (isAborted(options.signal)) {
      const finalResult = await probeFn(verificationTarget, { signal: options.signal });
      observed.push(finalResult);
      return { ok: finalResult.ok, attempts: observed.length, at: new Date().toISOString(), observed };
    }
    if (attempt < attempts) {
      await sleep(delayMs, options.signal);
      if (isAborted(options.signal)) {
        const finalResult = await probeFn(verificationTarget, { signal: options.signal });
        observed.push(finalResult);
        return { ok: finalResult.ok, attempts: observed.length, at: new Date().toISOString(), observed };
      }
    }
  }

  return { ok: false, attempts: observed.length, at: new Date().toISOString(), observed };
}
