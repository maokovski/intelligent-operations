import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { ActionEvent, ActionExecutionOptions, ActionExecutor, TargetConfig } from "../types.ts";

const MAX_ACTION_TIMEOUT_MS = 60_000;
const MAX_BUFFER_BYTES = 64 * 1024;
const FORCE_KILL_GRACE_MS = 300;
const POST_KILL_CAP_MS = 500;

export class ActionNotPermittedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionNotPermittedError";
  }
}

function isSignalAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function appendBounded(current: string, chunk: Buffer, limit: number): { text: string; truncated: boolean } {
  const incoming = chunk.toString("utf8");
  const combined = current + incoming;
  if (Buffer.byteLength(combined, "utf8") <= limit) {
    return { text: combined, truncated: false };
  }
  const buf = Buffer.from(combined, "utf8").subarray(0, limit);
  return { text: buf.toString("utf8"), truncated: true };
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

/**
 * Policy-enforcing restart executor. Validates authorization outside any caller
 * or model, waits for bounded subprocess cleanup (SIGTERM then SIGKILL) on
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

    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let terminating = false;
    let settled = false;
    let spawnError: Error | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let postKillTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (postKillTimer !== undefined) clearTimeout(postKillTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();

      const durationMs = Date.now() - started;
      const at = new Date().toISOString();
      if (!aborted && !timedOut && spawnError === undefined && exitCode === 0 && signal === null && !stdoutTruncated && !stderrTruncated) {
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
        stdoutTruncated ||
        stderrTruncated;

      let errorMessage: string | undefined;
      if (aborted) {
        errorMessage = "action cancelled";
      } else if (timedOut) {
        errorMessage = `action timed out after ${timeoutMs}ms`;
      } else if (spawnError !== undefined) {
        errorMessage = spawnError.message;
      } else if (stdoutTruncated || stderrTruncated) {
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

    const beginTermination = () => {
      if (terminating || settled) {
        return;
      }
      terminating = true;
      signalProcessTree(child, "SIGTERM");
      graceTimer = setTimeout(() => {
        if (settled) {
          return;
        }
        signalProcessTree(child, "SIGKILL");
        postKillTimer = setTimeout(() => {
          finish(null, "SIGKILL");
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
      if (!stdoutTruncated) {
        const next = appendBounded(stdout, chunk, MAX_BUFFER_BYTES);
        stdout = next.text;
        if (next.truncated) {
          stdoutTruncated = true;
          beginTermination();
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (!stderrTruncated) {
        const next = appendBounded(stderr, chunk, MAX_BUFFER_BYTES);
        stderr = next.text;
        if (next.truncated) {
          stderrTruncated = true;
          beginTermination();
        }
      }
    });

    child.once("error", (error) => {
      spawnError = error;
      finish(null, null);
    });

    child.once("close", (code, signal) => {
      finish(code, signal);
    });
  });
}

export const defaultActionExecutor: ActionExecutor = {
  execute: executeRestartAction,
};
