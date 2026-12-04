/** Remove controls and invisible formatting from each displayed line. */
export function terminalText(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ");
}

export function localTime(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "unknown time";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : "unknown time";
}

export function writeHuman(lines: readonly string[]): void {
  process.stdout.write(lines.map(terminalText).join("\n") + "\n");
}
