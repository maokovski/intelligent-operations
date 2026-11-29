import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const port = Number(process.argv[2]);
const pidFile = process.argv[3];
if (!Number.isInteger(port) || !pidFile) {
  console.error("usage: node restart-service.mjs <port> <pidfile>");
  process.exit(2);
}

const url = `http://127.0.0.1:${port}/health`;

async function healthy() {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(400) });
    return response.ok;
  } catch {
    return false;
  }
}

if (await healthy()) {
  process.exit(0);
}

const servicePath = fileURLToPath(new URL("./service.mjs", import.meta.url));
const child = spawn(process.execPath, [servicePath, String(port)], {
  detached: true,
  stdio: "ignore",
});
child.unref();
writeFileSync(pidFile, String(child.pid));

for (let attempt = 0; attempt < 30; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 150));
  if (await healthy()) {
    process.exit(0);
  }
}

process.exit(1);
