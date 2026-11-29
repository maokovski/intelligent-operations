import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { ActionEvent, TargetConfig } from "../types.ts";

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
  signal?: NodeJS.Signals;
  stdout?: string;
  stderr?: string;
  killed?: boolean;
  message?: string;
};

/**
 * Deterministic restart. The command is owned by the target configuration and
 * only runs when the policy explicitly authorizes it.
 */
export async function restartTarget(target: TargetConfig): Promise<ActionEvent> {
  const recovery = target.recovery;
  if (recovery === undefined) {
    throw new ActionNotPermittedError(`target ${target.name} has no recovery policy`);
  }
  if (recovery.kind !== "restart") {
    throw new ActionNotPermittedError(`target ${target.name} has an unsupported recovery kind`);
  }
  if (!recovery.allowed) {
    throw new ActionNotPermittedError(`restart is not authorized for target ${target.name}`);
  }

  const timeoutMs = Math.min(recovery.timeoutMs ?? 15_000, MAX_ACTION_TIMEOUT_MS);
  const started = Date.now();
  const at = () => new Date().toISOString();

  try {
    const { stdout, stderr } = await execAsync(recovery.command, {
      timeout: timeoutMs,
      maxBuffer: 64 * 1024,
      killSignal: "SIGTERM",
    });
    return {
      ok: true,
      exitCode: 0,
      signal: null,
      stdout,
      stderr,
      durationMs: Date.now() - started,
      at: at(),
    };
  } catch (error) {
    const failure = error as ExecFailure;
    return {
      ok: false,
      exitCode: typeof failure.code === "number" ? failure.code : null,
      signal: failure.signal ?? null,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
      durationMs: Date.now() - started,
      at: at(),
      error: failure.killed === true ? `action timed out after ${timeoutMs}ms` : failure.message,
    };
  }
}
