import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { ActionEvent, ActionExecutionOptions, ActionExecutor, TargetConfig } from "../types.ts";

const MAX_ACTION_TIMEOUT_MS = 60_000;
const MAX_BUFFER_BYTES = 64 * 1024;
const FORCE_KILL_GRACE_MS = 300;
const POST_KILL_CAP_MS = 500;
const PGID_POLL_MS = 25;

export class ActionNotPermittedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionNotPermittedError";
  }
}

type OutputAccumulator = {
  chunks: Buffer[];
  totalBytes: number;
  truncated: boolean;
};

function isSignalAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function appendChunk(acc: OutputAccumulator, chunk: Buffer, limit: number): boolean {
  if (acc.truncated) {
    return true;
  }
  const remaining = limit - acc.totalBytes;
  if (chunk.length <= remaining) {
    acc.chunks.push(chunk);
    acc.totalBytes += chunk.length;
    return false;
  }
  if (remaining > 0) {
    acc.chunks.push(chunk.subarray(0, remaining));
    acc.totalBytes += remaining;
  }
  acc.truncated = true;
  return true;
}

function decodeChunks(acc: OutputAccumulator): string {
  return Buffer.concat(acc.chunks, acc.totalBytes).toString("utf8");
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child signal if process group is already gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Child already exited.
  }
}

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (pid === undefined || process.platform === "win32") {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code === "EPERM";
  }
}

/**
 * Policy-enforcing restart executor. Validates authorization outside any caller
 * or model, waits for bounded process-group cleanup (SIGTERM then SIGKILL) on
 * timeout or cancellation, and marks uncertain outcomes explicitly.
 */
export async function executeRestartAction(
  target: TargetConfig,
  options: ActionExecutionOptions = {},
): Promise<ActionEvent> {
  const recovery = target.recovery;
  if (recovery === undefined) {
    throw new ActionNotPermittedError(`target ${target.name} has no recovery policy`);
  }
  if (recovery.kind !== "restart") {
    throw new ActionNotPermittedError(`target ${target.name} has an unsupported recovery kind`);
  }
  if (recovery.allowed !== true) {
    throw new ActionNotPermittedError(`restart is not authorized for target ${target.name}`);
  }
  if (recovery.command.trim() === "") {
    throw new ActionNotPermittedError(`restart command is empty for target ${target.name}`);
  }

  if (isSignalAborted(options.signal)) {
    return {
      ok: false,
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      at: new Date().toISOString(),
      error: "action cancelled before start",
      uncertain: false,
      skipped: true,
    };
  }

  const timeoutMs = Math.min(recovery.timeoutMs ?? 15_000, MAX_ACTION_TIMEOUT_MS);
  const started = Date.now();

  return new Promise<ActionEvent>((resolve) => {
    const child = spawn(recovery.command, {
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutAcc: OutputAccumulator = { chunks: [], totalBytes: 0, truncated: false };
    const stderrAcc: OutputAccumulator = { chunks: [], totalBytes: 0, truncated: false };
    let timedOut = false;
    let aborted = false;
    let terminating = false;
    let settled = false;
    let childClosed = false;
    let closedExitCode: number | null = null;
    let closedSignal: NodeJS.Signals | null = null;
    let spawnError: Error | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let postKillTimer: NodeJS.Timeout | undefined;
    let pollTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (postKillTimer !== undefined) clearTimeout(postKillTimer);
      if (pollTimer !== undefined) clearInterval(pollTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();

      const stdout = decodeChunks(stdoutAcc);
      const stderr = decodeChunks(stderrAcc);
      const durationMs = Date.now() - started;
      const at = new Date().toISOString();

      if (
        !aborted &&
        !timedOut &&
        spawnError === undefined &&
        exitCode === 0 &&
        signal === null &&
        !stdoutAcc.truncated &&
        !stderrAcc.truncated
      ) {
        resolve({
          ok: true,
          exitCode: 0,
          signal: null,
          stdout,
          stderr,
          durationMs,
          at,
          uncertain: false,
        });
        return;
      }

      const uncertain =
        aborted ||
        timedOut ||
        signal !== null ||
        exitCode === null ||
        stdoutAcc.truncated ||
        stderrAcc.truncated;

      let errorMessage: string | undefined;
      if (aborted) {
        errorMessage = "action cancelled";
      } else if (timedOut) {
        errorMessage = `action timed out after ${timeoutMs}ms`;
      } else if (spawnError !== undefined) {
        errorMessage = spawnError.message;
      } else if (stdoutAcc.truncated || stderrAcc.truncated) {
        errorMessage = "action output exceeded maxBuffer";
      } else if (signal !== null) {
        errorMessage = `action terminated by signal ${signal}`;
      } else if (exitCode !== 0) {
        errorMessage = `action exited with code ${exitCode}`;
      }

      resolve({
        ok: false,
        exitCode,
        signal,
        stdout,
        stderr,
        durationMs,
        at,
        error: errorMessage,
        uncertain,
      });
    };

    const tryFinishTermination = () => {
      if (settled || !childClosed) {
        return;
      }
      if (!isProcessGroupAlive(child.pid)) {
        finish(closedExitCode, closedSignal);
      }
    };

    const beginTermination = () => {
      if (terminating || settled) {
        return;
      }
      terminating = true;
      signalProcessTree(child, "SIGTERM");

      pollTimer = setInterval(() => {
        tryFinishTermination();
      }, PGID_POLL_MS);

      graceTimer = setTimeout(() => {
        if (settled) {
          return;
        }
        signalProcessTree(child, "SIGKILL");
        tryFinishTermination();
        postKillTimer = setTimeout(() => {
          finish(closedExitCode, closedSignal ?? "SIGKILL");
        }, POST_KILL_CAP_MS);
      }, FORCE_KILL_GRACE_MS);
    };

    const onAbort = () => {
      aborted = true;
      beginTermination();
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      beginTermination();
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (appendChunk(stdoutAcc, chunk, MAX_BUFFER_BYTES)) {
        beginTermination();
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (appendChunk(stderrAcc, chunk, MAX_BUFFER_BYTES)) {
        beginTermination();
      }
    });

    child.once("error", (error) => {
      spawnError = error;
      finish(null, null);
    });

    child.once("close", (code, signal) => {
      childClosed = true;
      closedExitCode = code;
      closedSignal = signal;
      if (!terminating) {
        finish(code, signal);
        return;
      }
      tryFinishTermination();
    });
  });
}

export const defaultActionExecutor: ActionExecutor = {
  execute: executeRestartAction,
};
