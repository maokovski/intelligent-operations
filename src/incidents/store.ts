import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { IncidentRecord } from "../types.ts";

/** Runtime state lives outside the repository, per the architecture baseline. */
export function defaultStateDir(): string {
  const override = process.env.IOA_STATE_DIR?.trim();
  return override !== undefined && override !== ""
    ? override
    : join(homedir(), ".intelligent-operations");
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

function isBasicIncidentRecord(value: unknown): value is IncidentRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<IncidentRecord>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.target === "string" &&
    typeof candidate.startedAt === "string" &&
    typeof candidate.outcome === "string"
  );
}

export async function appendIncident(record: IncidentRecord, stateDir = defaultStateDir()): Promise<string> {
  const day = record.startedAt.slice(0, 10);
  const dir = join(stateDir, "incidents");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${day}.jsonl`);
  await appendFile(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  return file;
}

export type ReadIncidentsOptions = {
  target?: string;
  limit?: number;
  /** Mark a break in append order before the next returned record. */
  onGap?: (nextIndex: number) => void;
};

/**
 * Reads recent incident records newest-first across daily JSONL files,
 * tolerating missing directories or malformed trailing lines.
 */
export async function readRecentIncidents(
  stateDir = defaultStateDir(),
  options: ReadIncidentsOptions = {},
): Promise<IncidentRecord[]> {
  const rawLimit = options.limit;
  const limit =
    rawLimit !== undefined && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(Math.trunc(rawLimit), 500))
      : 20;
  const dir = join(stateDir, "incidents");
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (isEnoent(error)) {
      return [];
    }
    throw error;
  }

  const files = entries.filter((name) => name.endsWith(".jsonl")).sort((a, b) => b.localeCompare(a));
  const results: IncidentRecord[] = [];

  for (const file of files) {
    if (results.length >= limit) {
      break;
    }
    let raw: string;
    try {
      raw = await readFile(join(dir, file), "utf8");
    } catch {
      options.onGap?.(results.length);
      continue;
    }

    // Within a day, recency follows append order even if a wall-clock value moves backward.
    const lines = raw.split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const trimmed = lines[i]?.trim() ?? "";
      if (trimmed === "") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // Ignore malformed/truncated JSONL lines.
      }
      if (!isBasicIncidentRecord(parsed) || (options.target !== undefined && parsed.target !== options.target)) {
        options.onGap?.(results.length);
        continue;
      }
      results.push(parsed);
      if (results.length >= limit) break;
    }
  }

  return results;
}
