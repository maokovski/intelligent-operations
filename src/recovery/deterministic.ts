import type { RecoveryContext, RecoveryHandler, RecoveryResult } from "../types.ts";

/**
 * Deterministic recovery strategy: delegates the pre-authorized restart command
 * to the policy-enforcing ActionExecutor.
 */
export const deterministicRecoveryHandler: RecoveryHandler = {
  name: "deterministic",
  async recover(context: RecoveryContext): Promise<RecoveryResult> {
    const action = await context.executor.execute(context.target, { signal: context.signal });
    return { action };
  },
};
