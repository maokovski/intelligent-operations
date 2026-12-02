import { execFile } from "node:child_process";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";

export async function leaveOrphanedTargetLock(target: string, stateDir: string): Promise<void> {
  const stateModule = new URL("../src/supervisor/state.ts", import.meta.url).href;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { acquireTargetLock } from ${JSON.stringify(stateModule)};
    if (!await acquireTargetLock(process.argv[1], process.argv[2])) process.exitCode = 1;
  `, target, stateDir], { timeout: 5000 });
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function waitFor(
  condition: () => Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

export async function httpHealthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(300) });
    return response.ok;
  } catch {
    return false;
  }
}
