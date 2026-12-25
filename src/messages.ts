/** The last thing a command said. Caddy writes JSON lines when no person is watching; keep only their message. */
export function lastMessage(output: string): string {
  const lines = output.trim().split("\n");
  const line = lines.findLast((l) => /^error/i.test(l)) ?? lines.at(-1) ?? "";
  try {
    const { msg, error } = JSON.parse(line) as { msg?: string; error?: string };
    return [msg, error].filter(Boolean).join(": ") || line;
  } catch {
    return line;
  }
}
