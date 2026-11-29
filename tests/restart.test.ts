import assert from "node:assert/strict";
import test from "node:test";
import { ActionNotPermittedError, restartTarget } from "../src/recovery/restart.ts";
import type { TargetConfig } from "../src/types.ts";

function target(overrides: Partial<TargetConfig> = {}): TargetConfig {
  return {
    name: "refusal-test",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    ...overrides,
  };
}

test("refuses a target without a recovery policy", async () => {
  await assert.rejects(
    restartTarget(target()),
    (error: unknown) => error instanceof ActionNotPermittedError,
  );
});

test("refuses an unauthorized restart command", async () => {
  await assert.rejects(
    restartTarget(
      target({
        recovery: { kind: "restart", allowed: false, command: "true" },
      }),
    ),
    (error: unknown) => error instanceof ActionNotPermittedError,
  );
});
