import { MAX_LOG_LINES } from "../protocol.ts";
import { containerLogs, logContainerId, type LogSource } from "./container-logs.ts";
import { db, type Op } from "./db.ts";
import { find } from "./database-state.ts";
import { containerOf, docker, inspect, labelsOf, specOf } from "./docker.ts";
import { log } from "./util.ts";

export const sourceOf = (op: Op): LogSource => ({
  labels: labelsOf(op),
  secrets: [
    ...Object.values<string>(JSON.parse(op.secrets ?? "{}")),
    ...Object.values(specOf(op).databases ?? {}).map(
      (name) => find({ stack: op.stack, stage: op.stage, name })?.password ?? "",
    ),
  ],
});

export const hasLog = (id: number) => !!db.query("SELECT 1 FROM failed_logs WHERE op=?").get(id);

/** In undo, before removing the failed container and erasing its secrets. Never hold up recovery for a broken log. */
export async function keepFailedLog(op: Op) {
  if (hasLog(op.id)) return;
  try {
    const c = await inspect(op);
    if (!c) return;
    const name = containerOf(op);
    const source = sourceOf(op);
    const id = logContainerId(c, name, source.labels);
    // A forced removal would lose the final unterminated line that Docker flushes on exit.
    if (c.State.Running) await docker("POST", `/containers/${id}/stop?t=0`, undefined, [304, 404]);
    const lines = await logTail(op);
    if (!lines) return;
    db.transaction(() => {
      db.query("INSERT INTO failed_logs VALUES (?,?,?)").run(op.id, op.app, lines);
      db.query(
        "DELETE FROM failed_logs WHERE app=? AND op NOT IN (SELECT op FROM failed_logs WHERE app=? ORDER BY op DESC LIMIT 3)",
      ).run(op.app, op.app);
      // The logs of an app that was never live stay until somebody destroys it, which may be never.
      db.query("DELETE FROM failed_logs WHERE op NOT IN (SELECT op FROM failed_logs ORDER BY op DESC LIMIT 50)").run();
    }).immediate();
  } catch {
    log(`Could not save the log of failed release ${op.id}. Continuing with recovery.`);
  }
}

export async function logTail(op: Op) {
  const name = containerOf(op);
  const source = sourceOf(op);
  const tail: string[] = [];
  let bytes = 0;
  for await (const line of containerLogs(name, {
    ...source,
    lines: MAX_LOG_LINES,
    signal: AbortSignal.timeout(3000),
  })) {
    const record = JSON.stringify(line) + "\n";
    tail.push(record);
    bytes += Buffer.byteLength(record);
    while (bytes > 256 * 1024) bytes -= Buffer.byteLength(tail.shift()!);
  }
  return tail.join("");
}
