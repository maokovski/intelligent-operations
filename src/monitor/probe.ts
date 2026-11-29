import type { ProbeEvent, TargetConfig } from "../types.ts";

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause;
    if (cause instanceof Error) {
      const code = (cause as { code?: unknown }).code;
      if (typeof code === "string") {
        return `${error.name}: ${code}`;
      }
    }
    return `${error.name}: ${error.message}`;
  }
  return String(error);
}

/**
 * Read-only health probe. A target is healthy only when the response status
 * matches the configured expectation inside the timeout budget.
 */
export async function probe(target: TargetConfig, fetchImpl: typeof fetch = fetch): Promise<ProbeEvent> {
  const started = Date.now();
  const timeoutMs = target.probe.timeoutMs ?? 3000;
  const expectedStatus = target.probe.expectedStatus ?? 200;

  try {
    const response = await fetchImpl(target.probe.url, {
      method: target.probe.method ?? "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - started;
    const body = response.body;
    if (body !== null) {
      await body.cancel().catch(() => undefined);
    }
    return {
      ok: response.status === expectedStatus,
      status: response.status,
      latencyMs,
      at: new Date().toISOString(),
    };
  } catch (error) {
    return {
      ok: false,
      error: describeError(error),
      latencyMs: Date.now() - started,
      at: new Date().toISOString(),
    };
  }
}
