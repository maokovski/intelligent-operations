import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { ActionNotPermittedError, executeRestartAction } from "../src/executor/executor.ts";
import type { TargetConfig } from "../src/types.ts";
import { waitFor } from "./helpers.ts";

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
        recovery: { kind: "restart", allowed: false, executable: process.execPath, args: [] },
      }),
    ),
    (error: unknown) => error instanceof ActionNotPermittedError,
  );
});

test("restart validates its target identity before running an authorized command", async () => {
  await assert.rejects(executeRestartAction({
    name: " ",
    recovery: { kind: "restart", allowed: true, executable: process.execPath, args: ["--version"] },
  }), /valid target name/);
});

test("refuses a relative restart executable when called directly", async () => {
  await assert.rejects(
    executeRestartAction(
      target({
        recovery: { kind: "restart", allowed: true, executable: "node", args: ["--version"] },
      }),
    ),
    (error: unknown) => error instanceof ActionNotPermittedError,
  );
});

test("rejects an enabled legacy command when called directly", async () => {
  const recovery = { kind: "restart", allowed: true, command: "/usr/bin/true" };
  await assert.rejects(
    executeRestartAction(target({ recovery: recovery as TargetConfig["recovery"] })),
    ActionNotPermittedError,
  );
});

test("passes recovery arguments literally without shell expansion", async () => {
  const args = ["", "two words", "$HOME", "a;b", "*", "'quoted'"];
  const action = await executeRestartAction({
    name: "fixture",
    recovery: {
      kind: "restart", allowed: true, executable: process.execPath,
      args: ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...args],
    },
  });

  assert.equal(action.ok, true);
  assert.deepEqual(JSON.parse(action.stdout), args);
});

for (const exitCode of [0, 3]) {
  test(`drains both large output streams and keeps natural exit code ${exitCode}`, async () => {
    const code = `process.stdout.write("a".repeat(1024 * 1024));
      process.stderr.write("b".repeat(1024 * 1024));
      process.exitCode = ${exitCode};`;
    const recovery = {
      kind: "restart" as const, allowed: true as const, executable: process.execPath,
      args: ["-e", code],
    };
    const action = await executeRestartAction(target({ recovery }));

    assert.equal(action.outputTruncated, true);
    assert.equal(action.ok, exitCode === 0);
    assert.equal(action.exitCode, exitCode);
    assert.equal(action.signal, null);
    assert.equal(action.uncertain, false);
    assert.equal(action.stdout, "a".repeat(64 * 1024));
    assert.equal(action.stderr, "b".repeat(64 * 1024));
  });
}

test("releases inherited output pipes after bounded cleanup", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-exec-inherited-pipes-"));
  const pidFile = join(dir, "descendant.pid");
  const code = `
    const {spawn} = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
      detached: true, stdio: ["ignore", 1, 2],
    });
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    child.unref();
  `;
  const run = `
    import {executeRestartAction} from ${JSON.stringify(new URL("../src/executor/executor.ts", import.meta.url).href)};
    const action = await executeRestartAction({
      name: "pipes",
      probe: {url: "http://127.0.0.1:9"},
      recovery: {
        kind: "restart", allowed: true, executable: process.execPath,
        args: ["-e", ${JSON.stringify(code)}], timeoutMs: 400,
      },
    });
    console.log(JSON.stringify(action));
  `;
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", run], {
      timeout: 2500,
    });
    const action = JSON.parse(stdout);
    assert.equal(action.uncertain, true);
    assert.equal(action.exitCode, 0);
    assert.equal(action.signal, null);
    assert.match(action.error, /timed out/);
  } finally {
    const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
    if (pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  }
});

test("records deterministic non-zero exit without marking outcome uncertain", async () => {
  const action = await executeRestartAction(
    target({
      recovery: {
        kind: "restart",
        allowed: true,
        executable: process.execPath,
        args: ["-e", "process.exit(3)"],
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
        executable: process.execPath,
        args: ["-e", "setTimeout(() => {}, 5000)"],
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
        executable: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1], '1')", marker],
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
        executable: process.execPath,
        args: ["-e", "setTimeout(() => {}, 5000)"],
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
        executable: process.execPath,
        args: ["-e", code],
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

test("cleans up a redirected SIGTERM-ignoring descendant after its parent exits on abort", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ioa-exec-descendant-"));
  const ready = join(dir, "descendant-ready");
  const marker = join(dir, "descendant-effect");
  const descendant = `
    const { writeFileSync } = require("node:fs");
    process.on("SIGTERM", () => {});
    writeFileSync(${JSON.stringify(ready)}, "ready");
    setTimeout(() => writeFileSync(${JSON.stringify(marker)}, "late"), 700);
  `;
  const code = `
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], { stdio: "ignore" });
  `;
  const controller = new AbortController();
  const running = executeRestartAction(
    target({
      recovery: {
        kind: "restart",
        allowed: true,
        executable: process.execPath,
        args: ["-e", code],
        timeoutMs: 3000,
      },
    }),
    { signal: controller.signal },
  );
  await waitFor(async () => access(ready).then(() => true, () => false), 2000, 25);
  controller.abort();
  const action = await running;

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
        executable: process.execPath,
        args: ["-e", code],
      },
    }),
  );

  assert.equal(action.ok, true);
  assert.equal(action.stdout, "健康");
});

test("refuses unsupported recovery.kind with ActionNotPermittedError", async () => {
  await assert.rejects(
    executeRestartAction(
      target({
        recovery: { kind: "shell", allowed: true } as unknown as TargetConfig["recovery"],
      }),
    ),
    ActionNotPermittedError,
  );
});

test("marks missing executable ENOENT as notStarted without uncertain", async () => {
  const action = await executeRestartAction(
    target({
      recovery: {
        kind: "restart",
        allowed: true,
        executable: "/nonexistent/ioa-missing-restart-bin",
        args: [],
      },
    }),
  );
  assert.equal(action.ok, false);
  assert.equal(action.notStarted, true);
  assert.equal(action.uncertain, false);
  assert.equal(action.exitCode, null);
  assert.match(action.error ?? "", /ENOENT/);
});

test("truncates partial chunk cleanly at 64 KiB boundary and marks external SIGKILL as uncertain", async () => {
  const partialCode =
    'process.stdout.write("a".repeat(50 * 1024)); setTimeout(() => process.stdout.write("b".repeat(30 * 1024)), 20);';
  const truncated = await executeRestartAction(
    target({
      recovery: { kind: "restart", allowed: true, executable: process.execPath, args: ["-e", partialCode] },
    }),
  );
  assert.equal(truncated.ok, true);
  assert.equal(truncated.outputTruncated, true);
  assert.equal(truncated.stdout.length, 64 * 1024);
  assert.equal(truncated.stdout, "a".repeat(50 * 1024) + "b".repeat(14 * 1024));

  const killed = await executeRestartAction(
    target({
      recovery: {
        kind: "restart",
        allowed: true,
        executable: process.execPath,
        args: ["-e", "process.kill(process.pid, 'SIGKILL')"],
      },
    }),
  );
  assert.equal(killed.ok, false);
  assert.equal(killed.uncertain, true);
  assert.equal(killed.signal, "SIGKILL");
  assert.equal(killed.error, "action terminated by signal SIGKILL");
});
