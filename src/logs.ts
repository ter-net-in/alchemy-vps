import type { LogLine } from "alchemy/Provider";
import type { Connection, SshTarget } from "./connection.ts";
import type { AppRef, LogRecord, OpView } from "./protocol.ts";

interface Options {
  follow?: boolean;
  lines?: number;
  since?: Date;
  release?: number;
  run?: number;
}

export async function* readLogs(
  connection: Connection,
  ref: AppRef,
  options: Options,
  signal: AbortSignal,
): AsyncGenerator<LogLine> {
  const query = new URLSearchParams({ ...ref });
  if (options.follow) query.set("follow", "true");
  if (options.lines !== undefined) query.set("lines", String(options.lines));
  if (options.since) query.set("since", String(options.since.getTime()));
  if (options.run !== undefined) query.set("run", String(options.run));
  if (options.release !== undefined) query.set("release", String(options.release));

  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of connection.stream(`/logs?${query}`, signal)) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = lines.pop()!;
    if (pending.length > 512 * 1024) throw new Error("hostd sent an oversized log record.");
    for (const line of lines) {
      if (!line) continue;
      const record = JSON.parse(line) as LogRecord;
      if ("end" in record) return;
      if ("error" in record) throw new Error(record.error);
      yield { timestamp: new Date(record.timestamp), message: record.message };
    }
  }
  throw new Error("The connection to the log was lost.");
}

const quote = (s: string) => (/^[\w./:@-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'");

export const logHint = (target: SshTarget, op: OpView) =>
  op.hasLogs ? `\nRead its log with ${logCommand(target, op.app, "--release", op.id)}` : "";

/** Include the same SSH options, so the command also works with a non-standard port or identity. */
export function logCommand(target: SshTarget, { stack, stage, app }: AppRef, which: "--release" | "--run", id: number) {
  const args = [
    target.destination,
    ...(target.port ? ["-p", String(target.port)] : []),
    ...(target.identityFile ? ["-i", target.identityFile] : []),
    ...(target.knownHostsFile ? ["--known-hosts", target.knownHostsFile] : []),
    "--stack",
    stack,
    "--stage",
    stage,
    app,
    which,
    String(id),
  ];
  return `alchemy-vps logs ${args.map(quote).join(" ")}`;
}
