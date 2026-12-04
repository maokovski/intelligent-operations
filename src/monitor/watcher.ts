import { handleTarget } from "../supervisor/handle.ts";
import type { HandleOptions } from "../supervisor/handle.ts";
import type { Config, IncidentRecord, TargetConfig } from "../types.ts";

export type WatchOptions = {
  stateDir?: string;
  signal?: AbortSignal;
  allTargets?: readonly TargetConfig[];
  handleImpl?: (target: TargetConfig, options: HandleOptions) => Promise<IncidentRecord>;
  onRecord?: (record: IncidentRecord) => void;
  onIncident?: HandleOptions["onIncident"];
  onError?: (target: TargetConfig, error: unknown) => void;
  maxCycles?: number;
};

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || isAborted(signal)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Multi-target periodic watch loop. Each target runs sequentially so probes and
 * recoveries for a single target never overlap, errors are isolated per target,
 * and AbortSignal tears down timers cleanly. Zero AI inference occurs here.
 */
export async function watchTargets(config: Config, options: WatchOptions = {}): Promise<void> {
  if (
    config.targets.length === 0 ||
    isAborted(options.signal) ||
    (options.maxCycles !== undefined && options.maxCycles <= 0)
  ) {
    return;
  }

  const handleFn = options.handleImpl ?? handleTarget;

  const runTargetLoop = async (target: TargetConfig): Promise<void> => {
    const intervalMs = target.probe.intervalMs ?? 30_000;
    let cycle = 0;

    while (!isAborted(options.signal)) {
      if (options.maxCycles !== undefined && cycle >= options.maxCycles) {
        break;
      }
      cycle += 1;

      try {
        const record = await handleFn(target, {
          stateDir: options.stateDir,
          signal: options.signal,
          allTargets: options.allTargets ?? config.targets,
          observationSource: "watch",
          recordHealthyHeartbeat: false,
          recordLockContention: false,
          onIncident: options.onIncident,
        });
        // Per-cycle consumers still receive samples omitted from the incident ledger.
        options.onRecord?.(record);
      } catch (error) {
        options.onError?.(target, error);
      }

      if (isAborted(options.signal)) {
        break;
      }
      if (options.maxCycles !== undefined && cycle >= options.maxCycles) {
        break;
      }

      await abortableSleep(intervalMs, options.signal);
    }
  };

  await Promise.all(config.targets.map(runTargetLoop));
}
