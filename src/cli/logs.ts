import { once } from "node:events";
import { Connection, type SshTarget } from "../connection.ts";
import { logCommand, readLogs } from "../logs.ts";
import { MAX_LOG_LINES, type AppRef, type JobRun } from "../protocol.ts";
import { locked, stackOwners } from "./apps.ts";
import { Stop } from "./terminal.ts";

interface Options {
  follow?: boolean;
  lines?: string;
  release?: string;
  run?: string;
  since?: string;
}

function since(value: string) {
  const match = /^(\d+)([smhd])$/.exec(value);
  const unit: Record<string, number> = { s: 1000, m: 60_000, h: 3600_000, d: 86400_000 };
  const ms = match && Number(match[1]) * unit[match[2]!]!;
  if (ms === null || ms > Date.now()) throw new Stop("Use a duration such as --since 30s, 15m, 1h or 2d.");
  return new Date(Date.now() - ms);
}

export async function logs(target: SshTarget, ref: AppRef, options: Options) {
  const { lines, release, follow } = options;
  if (lines !== undefined && (!/^\d+$/.test(lines) || Number(lines) > MAX_LOG_LINES))
    throw new Stop(`--lines needs a number from 0 to ${MAX_LOG_LINES}.`);
  if (release !== undefined && (!/^[1-9]\d*$/.test(release) || !Number.isSafeInteger(Number(release))))
    throw new Stop("--release needs the number of a release.");
  if (
    options.run !== undefined &&
    (!/^[1-9]\d*$/.test(options.run) || !Number.isSafeInteger(Number(options.run)) || release !== undefined)
  )
    throw new Stop("Use --run with a run number and without --release.");
  const query = {
    run: options.run === undefined ? undefined : Number(options.run),
    lines: lines === undefined ? undefined : Number(lines),
    follow,
    release: release === undefined ? undefined : Number(release),
    since: options.since === undefined ? undefined : since(options.since),
  };
  const connection = new Connection(target);
  try {
    connection.project = (await stackOwners(connection))?.find(
      (o) => o.stack === ref.stack && o.stage === ref.stage,
    )?.project;
    await print(connection, ref, query);
  } finally {
    connection.close();
  }
}

/** What ssh itself uses for a lost connection. Not 1: that would look like the answer of the job. */
const LOST = 255;
const GIVE_UP_MS = 120_000;

export async function run(target: SshTarget, ref: AppRef) {
  const connection = new Connection(target);
  try {
    // Release the lease immediately. A long run must not block a deploy.
    const { id } = await locked(connection, ref, () =>
      connection.call<{ id: number }>("POST", "/jobs/run", { ref, key: crypto.randomUUID() }),
    );
    console.error(`Started run ${id}. Press Ctrl-C to stop watching.`);
    // From here on the job runs, whatever happens to us. Never suggest to start it again.
    const seen: Seen = { time: 0, lines: 0 };
    let answered = performance.now(),
      problem = "";
    for (;;) {
      try {
        if (!(await print(connection, ref, { run: id, lines: MAX_LOG_LINES, follow: true }, seen))) return 130;
      } catch (e) {
        const { message } = e as Error;
        if (message !== problem)
          console.error(
            `Cannot follow the log now (${message.replace(/\.$/, "")}). The run goes on, and this keeps waiting for it.`,
          );
        problem = message;
      }
      try {
        const run = await connection.call<JobRun>("POST", "/jobs/result", { ref, run: id }, { retry: false });
        answered = performance.now();
        if (run.exitCode !== null) {
          console.error(`Run ${id} finished with ${run.result}.`);
          return run.exitCode;
        }
      } catch (e) {
        if (performance.now() - answered > GIVE_UP_MS) {
          console.error(
            `Lost the connection to the server: ${(e as Error).message}\nRun ${id} was started and may still be busy. Do not start it again before you have looked:\n${logCommand(target, ref, "--run", id)}`,
          );
          return LOST;
        }
      }
      await new Promise((ok) => setTimeout(ok, 1000));
    }
  } finally {
    connection.close();
  }
}

/** The time of the last printed line, and how many lines had that same time. */
interface Seen {
  time: number;
  lines: number;
}

async function print(connection: Connection, ref: AppRef, query: Parameters<typeof readLogs>[2], seen?: Seen) {
  const stop = new AbortController();
  const close = () => stop.abort();
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  process.stdout.once("error", close); // `| head` has seen enough
  const from = seen?.time;
  let again = seen?.lines ?? 0; // after a lost connection the server starts with these
  try {
    for await (const { timestamp, message } of readLogs(
      connection,
      ref,
      from ? { ...query, since: new Date(from) } : query,
      stop.signal,
    )) {
      const time = timestamp.getTime();
      if (from && time === from && again-- > 0) continue;
      if (seen) Object.assign(seen, { time, lines: time === seen.time ? seen.lines + 1 : 1 });
      if (!process.stdout.write(`${timestamp.toISOString()} ${message}\n`))
        await once(process.stdout, "drain", { signal: stop.signal });
    }
  } catch (e) {
    if (!stop.signal.aborted) throw e;
  } finally {
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
    process.stdout.off("error", close);
  }
  return !stop.signal.aborted;
}
