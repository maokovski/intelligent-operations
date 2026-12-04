import { appendFileSync, existsSync } from "node:fs";
import { setTimeout } from "node:timers/promises";

const [journal, effect, exitCode, gate] = process.argv.slice(2);
appendFileSync(journal, JSON.stringify({ effect, pid: process.pid, at: Date.now() }) + "\n");
if (gate) {
  const deadline = Date.now() + 30_000;
  while (!existsSync(gate) && Date.now() < deadline) await setTimeout(20);
  if (!existsSync(gate)) process.exit(3);
  appendFileSync(journal, JSON.stringify({ effect: "released", pid: process.pid, at: Date.now() }) + "\n");
}
process.exitCode = Number(exitCode);
