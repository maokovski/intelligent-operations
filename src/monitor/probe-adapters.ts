import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { CommandProbeRunResult } from "../types.ts";

const MAX_STREAM_BYTES = 64 * 1024;
const FORCE_KILL_GRACE_MS = 250;
const POST_KILL_CAP_MS = 500;
const PGID_POLL_MS = 25;

type OutputBuffer = {
  chunks: Buffer[];
  capturedBytes: number;
  totalBytes: number;
};

function appendBounded(buf: OutputBuffer, chunk: Buffer): boolean {
  buf.totalBytes += chunk.length;
  const remaining = MAX_STREAM_BYTES - buf.capturedBytes;
  if (remaining > 0) {
    const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
    buf.chunks.push(slice);
    buf.capturedBytes += slice.length;
  }
  // Exceeding the limit invalidates observations that depend on complete output.
  return buf.totalBytes > MAX_STREAM_BYTES;
}

function decodeOutput(buf: OutputBuffer): string {
  return Buffer.concat(buf.chunks, buf.capturedBytes).toString("utf8");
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
      // Process group already gone.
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
    return (error as { code?: unknown }).code === "EPERM";
  }
}

export function sanitizeSummary(raw: string, maxLen = 160): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxLen - 3))}...`;
}

/**
 * Runs a read-only probe command with `shell: false`, bounded stdout/stderr
 * capture, and deterministic process-group cleanup on timeout or abort.
 */
export async function runBoundedCommand(
  argv: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<CommandProbeRunResult> {
  if (argv.length === 0 || argv[0] === undefined || argv[0].trim() === "") {
    return {
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: false,
      spawnError: "empty command argv",
    };
  }

  if (options.signal?.aborted === true) {
    return {
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
    };
  }

  return new Promise<CommandProbeRunResult>((resolve) => {
    const child = spawn(argv[0] as string, argv.slice(1), {
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutBuf: OutputBuffer = { chunks: [], capturedBytes: 0, totalBytes: 0 };
    const stderrBuf: OutputBuffer = { chunks: [], capturedBytes: 0, totalBytes: 0 };
    let timedOut = false;
    let aborted = false;
    let outputOverflow = false;
    let terminating = false;
    let settled = false;
    let childClosed = false;
    let closedExitCode: number | null = null;
    let closedSignal: NodeJS.Signals | null = null;
    let spawnError: string | undefined;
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
      resolve({
        exitCode,
        signal,
        stdout: decodeOutput(stdoutBuf),
        stderr: decodeOutput(stderrBuf),
        timedOut,
        aborted,
        ...(spawnError !== undefined ? { spawnError } : {}),
        ...(outputOverflow ? { outputOverflow: true } : {}),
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
        postKillTimer = setTimeout(() => {
          // An inherited pipe can stay open after the process group is gone.
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(closedExitCode, closedSignal ?? "SIGKILL");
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
    }, options.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (appendBounded(stdoutBuf, chunk)) {
        outputOverflow = true;
        beginTermination();
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (appendBounded(stderrBuf, chunk)) {
        outputOverflow = true;
        beginTermination();
      }
    });

    child.once("error", (error) => {
      spawnError = error.message;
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

export function parseLaunchctlPrint(
  stdout: string,
  requireRunning: boolean,
): { ok: boolean; indeterminate?: true; summary: string; error?: string } {
  const stateMatch = stdout.match(/^\s*state\s*=\s*([^\r\n]+)/m);
  const pidMatch = stdout.match(/^\s*pid\s*=\s*(\d+)/m);
  const state = stateMatch?.[1]?.trim();
  const pid = pidMatch?.[1] !== undefined ? Number(pidMatch[1]) : undefined;

  if (state === undefined && pid === undefined) {
    return {
      ok: false,
      indeterminate: true,
      summary: "launchd state unavailable",
      error: "launchctl output did not contain service state",
    };
  }

  // Some launchctl output only supplies a PID. An explicit state takes precedence.
  const running =
    (state !== undefined && state.toLowerCase() === "running") ||
    (state === undefined && pid !== undefined && pid > 0);

  const summary = sanitizeSummary(
    `state=${state ?? "unknown"}${pid !== undefined ? ` pid=${pid}` : ""}`,
  );

  if (requireRunning && !running) {
    return {
      ok: false,
      summary,
      error: `launchd service state is ${state ?? "not running"}`,
    };
  }

  return { ok: true, summary };
}

export function parseIfconfigOutput(
  stdout: string,
  requireIpv4: boolean,
): { ok: boolean; indeterminate?: true; summary: string; error?: string } {
  const flagsMatch = stdout.match(/^\S+:\s+flags=\d+<([^>]*)>/m);
  if (flagsMatch === null) {
    return {
      ok: false,
      indeterminate: true,
      summary: "interface output invalid",
      error: "ifconfig output did not contain interface flags",
    };
  }
  const flags = new Set(
    (flagsMatch[1] ?? "")
      .split(",")
      .map((item) => item.trim().toUpperCase())
      .filter(Boolean),
  );
  const isUp = flags.has("UP");
  const isRunning = flags.has("RUNNING");

  const statusMatch = stdout.match(/^\s*status:\s*([^\r\n]+)/m);
  const linkStatus = statusMatch?.[1]?.trim().toLowerCase();
  const statusOk = linkStatus === undefined || linkStatus === "active";
  const hasIpv4 = /^\s+inet\s+\d+\.\d+\.\d+\.\d+/m.test(stdout);

  const summaryParts = [
    isUp ? "up" : "down",
    isRunning ? "running" : "not-running",
    ...(linkStatus !== undefined ? [`status=${sanitizeSummary(linkStatus, 32)}`] : []),
    `ipv4=${hasIpv4 ? "present" : "absent"}`,
  ];
  const summary = summaryParts.join(",");

  if (!isUp || !isRunning || !statusOk) {
    return {
      ok: false,
      summary,
      error: `interface link not ready (${summary})`,
    };
  }
  if (requireIpv4 && !hasIpv4) {
    return {
      ok: false,
      summary,
      error: "interface has no IPv4 address",
    };
  }

  return { ok: true, summary };
}
