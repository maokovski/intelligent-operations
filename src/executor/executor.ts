import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { validateRestartCommand } from "../config-values.ts";
import type { ActionEvent, ActionExecutionOptions, ActionExecutor, RestartActionTarget } from "../types.ts";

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

function appendChunk(acc: OutputAccumulator, chunk: Buffer): void {
  if (acc.truncated) {
    return;
  }
  const remaining = MAX_BUFFER_BYTES - acc.totalBytes;
  if (chunk.length <= remaining) {
    acc.chunks.push(chunk);
    acc.totalBytes += chunk.length;
    return;
  }
  if (remaining > 0) {
    acc.chunks.push(chunk.subarray(0, remaining));
    acc.totalBytes += remaining;
  }
  acc.truncated = true;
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

export function requireAuthorizedRestart(target: RestartActionTarget) {
  if (typeof target?.name !== "string" || target.name.trim() === "") {
    throw new ActionNotPermittedError("restart requires a valid target name");
  }
  const recovery = target.recovery;
  if (recovery === undefined) {
    throw new ActionNotPermittedError(`target ${target.name} has no recovery policy`);
  }
  if (typeof recovery !== "object" || recovery?.kind !== "restart") {
    throw new ActionNotPermittedError(`target ${target.name} has an unsupported recovery kind`);
  }
  if (recovery.allowed !== true) {
    throw new ActionNotPermittedError(`restart is not authorized for target ${target.name}`);
  }
  try {
    return validateRestartCommand(recovery, `target ${target.name}.recovery`);
  } catch (error) {
    throw new ActionNotPermittedError(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Validates authorization before spawn and waits for bounded process-group
 * cleanup (SIGTERM then SIGKILL) on timeout or cancellation.
 */
export async function executeRestartAction(
  target: RestartActionTarget,
  options: ActionExecutionOptions = {},
): Promise<ActionEvent> {
  const { executable, args, timeoutMs } = requireAuthorizedRestart(target);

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

  const started = Date.now();

  return new Promise<ActionEvent>((resolve) => {
    const child = spawn(executable, args, {
      shell: false,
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

      const ok =
        !aborted &&
        !timedOut &&
        spawnError === undefined &&
        exitCode === 0 &&
        signal === null;
      // A spawn error with no child PID is evidence that the recovery did not run.
      const notStarted = spawnError !== undefined && child.pid === undefined;
      const uncertain = !notStarted && (aborted || timedOut || signal !== null || exitCode === null);

      let errorMessage: string | undefined;
      if (notStarted && spawnError !== undefined) {
        errorMessage = spawnError.message;
      } else if (aborted) {
        errorMessage = "action cancelled";
      } else if (timedOut) {
        errorMessage = `action timed out after ${timeoutMs}ms`;
      } else if (spawnError !== undefined) {
        errorMessage = spawnError.message;
      } else if (signal !== null) {
        errorMessage = `action terminated by signal ${signal}`;
      } else if (exitCode !== 0) {
        errorMessage = `action exited with code ${exitCode}`;
      }

      resolve({
        ok,
        exitCode,
        signal,
        stdout,
        stderr,
        durationMs,
        at,
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
        uncertain,
        ...(notStarted ? { notStarted: true } : {}),
        ...(stdoutAcc.truncated || stderrAcc.truncated ? { outputTruncated: true } : {}),
      });
    };

    const tryFinishTermination = () => {
      if (settled || !childClosed) {
        return;
      }
      if (!isProcessGroupAlive(child.pid)) {
        finish(child.exitCode, child.signalCode);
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
        postKillTimer = setTimeout(() => {
          // Descendants can keep inherited pipes open after the group is gone.
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(child.exitCode, child.signalCode);
        }, POST_KILL_CAP_MS);
        tryFinishTermination();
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

    // Drain both pipes after the capture limit so output cannot block normal exit.
    child.stdout?.on("data", (chunk: Buffer) => {
      appendChunk(stdoutAcc, chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      appendChunk(stderrAcc, chunk);
    });

    child.once("error", (error) => {
      spawnError = error;
      if (!terminating) finish(null, null);
    });

    child.once("close", (code, signal) => {
      childClosed = true;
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
