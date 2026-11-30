import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { ActionEvent, ActionExecutionOptions, ActionExecutor, TargetConfig } from "../types.ts";

const execAsync = promisify(exec);
const MAX_ACTION_TIMEOUT_MS = 60_000;

export class ActionNotPermittedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionNotPermittedError";
  }
}

type ExecFailure = {
  code?: number | string;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  killed?: boolean;
  message?: string;
};

function isSignalAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/**
 * Policy-enforcing restart executor. Validates authorization outside any caller
 * or model and marks timeouts, cancellations, or signal terminations as uncertain.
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
  const at = () => new Date().toISOString();

  try {
    const { stdout, stderr } = await execAsync(recovery.command, {
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
      killSignal: "SIGTERM",
      signal: options.signal,
    });
    return {
      ok: true,
      exitCode: 0,
      signal: null,
      stdout,
      stderr,
      durationMs: Date.now() - started,
      at: at(),
      uncertain: false,
    };
  } catch (error) {
    const failure = error as ExecFailure;
    const aborted =
      isSignalAborted(options.signal) ||
      failure.code === "ABORT_ERR" ||
      (error instanceof Error && error.name === "AbortError");
    const timedOut = failure.killed === true && !aborted;
    const exitCode = typeof failure.code === "number" ? failure.code : null;
    const signal = failure.signal ?? null;
    const uncertain = aborted || timedOut || signal !== null || exitCode === null;
    const errorMessage = aborted
      ? "action cancelled"
      : timedOut
        ? `action timed out after ${timeoutMs}ms`
        : (failure.message ?? (error instanceof Error ? error.message : String(error)));

    return {
      ok: false,
      exitCode,
      signal,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
      durationMs: Date.now() - started,
      at: at(),
      error: errorMessage,
      uncertain,
    };
  }
}

export const defaultActionExecutor: ActionExecutor = {
  execute: executeRestartAction,
};
