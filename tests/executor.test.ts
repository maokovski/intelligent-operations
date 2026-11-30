import assert from "node:assert/strict";
import { access, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ActionNotPermittedError, executeRestartAction } from "../src/executor/executor.ts";
import type { TargetConfig } from "../src/types.ts";

function target(overrides: Partial<TargetConfig> = {}): TargetConfig {
  return {
    name: "executor-test",
    probe: { url: "http://127.0.0.1:9/health", timeoutMs: 200 },
    ...overrides,
  };
}

test("refuses a target without a recovery policy", async () => {
  await assert.rejects(
    executeRestartAction(target()),
    (error: unknown) => error instanceof ActionNotPermittedError,
  );
});

test("refuses an unauthorized restart command", async () => {
  await assert.rejects(
    executeRestartAction(
      target({
        recovery: { kind: "restart", allowed: false, command: "true" },
      }),
    ),
    (error: unknown) => error instanceof ActionNotPermittedError,
  );
});

test("refuses a whitespace-only restart command", async () => {
  await assert.rejects(
    executeRestartAction(
      target({
        recovery: { kind: "restart", allowed: true, command: "   " },
      }),
    ),
    (error: unknown) => error instanceof ActionNotPermittedError,
  );
});

test("records deterministic non-zero exit without marking outcome uncertain", async () => {
  const action = await executeRestartAction(
    target({
      recovery: {
        kind: "restart",
        allowed: true,
        command: `"${process.execPath}" -e "process.exit(3)"`,
      },
    }),
  );

  assert.equal(action.ok, false);
  assert.equal(action.exitCode, 3);
  assert.equal(action.signal, null);
  assert.equal(action.uncertain, false);
});

test("marks a timed-out command as uncertain", async () => {
  const action = await executeRestartAction(
    target({
      recovery: {
        kind: "restart",
        allowed: true,
        command: `"${process.execPath}" -e "setTimeout(() => {}, 5000)"`,
        timeoutMs: 100,
      },
    }),
  );

  assert.equal(action.ok, false);
  assert.equal(action.uncertain, true);
  assert.match(action.error ?? "", /timed out after 100ms/);
});

test("does not run command when signal is already aborted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-exec-abort-"));
  const marker = join(dir, "ran");
  const controller = new AbortController();
  controller.abort();

  const action = await executeRestartAction(
    target({
      recovery: {
        kind: "restart",
        allowed: true,
        command: `"${process.execPath}" -e "require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1')"`,
      },
    }),
    { signal: controller.signal },
  );

  assert.equal(action.ok, false);
  assert.equal(action.uncertain, false);
  assert.equal(action.error, "action cancelled before start");
  await assert.rejects(access(marker));
});

test("marks an in-flight aborted command as uncertain", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 60);

  const action = await executeRestartAction(
    target({
      recovery: {
        kind: "restart",
        allowed: true,
        command: `"${process.execPath}" -e "setTimeout(() => {}, 5000)"`,
        timeoutMs: 5000,
      },
    }),
    { signal: controller.signal },
  );

  assert.equal(action.ok, false);
  assert.equal(action.uncertain, true);
  assert.equal(action.error, "action cancelled");
});

test("waits for bounded cleanup and force-kills SIGTERM-ignoring process on abort", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-exec-sigkill-"));
  const marker = join(dir, "late-effect");
  const code = `process.on("SIGTERM", () => {}); setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "late"); }, 700);`;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 80);

  const action = await executeRestartAction(
    target({
      recovery: {
        kind: "restart",
        allowed: true,
        command: `exec "${process.execPath}" -e ${JSON.stringify(code)}`,
        timeoutMs: 3000,
      },
    }),
    { signal: controller.signal },
  );

  assert.equal(action.ok, false);
  assert.equal(action.uncertain, true);
  assert.equal(action.error, "action cancelled");
  await new Promise((resolve) => setTimeout(resolve, 900));
  await assert.rejects(access(marker));
});

test("cleans up redirected SIGTERM-ignoring descendant after shell exits on abort", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-exec-descendant-"));
  const marker = join(dir, "descendant-effect");
  const code = `process.on("SIGTERM", () => {}); setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(marker)}, "late"); }, 700);`;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 80);

  const action = await executeRestartAction(
    target({
      recovery: {
        kind: "restart",
        allowed: true,
        command: `"${process.execPath}" -e ${JSON.stringify(code)} >/dev/null 2>&1 & wait`,
        timeoutMs: 3000,
      },
    }),
    { signal: controller.signal },
  );

  assert.equal(action.ok, false);
  assert.equal(action.uncertain, true);
  assert.equal(action.error, "action cancelled");
  await new Promise((resolve) => setTimeout(resolve, 900));
  await assert.rejects(access(marker));
});

test("preserves multi-byte UTF-8 characters split across stdout chunks", async () => {
  const code =
    'const b = Buffer.from("健康", "utf8"); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 20);';
  const action = await executeRestartAction(
    target({
      recovery: {
        kind: "restart",
        allowed: true,
        command: `"${process.execPath}" -e ${JSON.stringify(code)}`,
      },
    }),
  );

  assert.equal(action.ok, true);
  assert.equal(action.stdout, "健康");
});
