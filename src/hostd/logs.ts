import { MAX_LOG_LINES, type LogLine, type LogRecord } from "../protocol.ts";
import { containerLogs } from "./container-logs.ts";
import { currentOf, db, type Op } from "./db.ts";
import { containerOf } from "./docker.ts";
import { sourceOf } from "./failed-logs.ts";
import { asClient, requireStage } from "./grants.ts";
import { job, latest, operation, runOf, type Run } from "./job-state.ts";
import { checkOwner } from "./stack-names.ts";
import { idOf } from "./releases.ts";
import type { Handler } from "./requests.ts";
import { Refused } from "./util.ts";

function options(query: URLSearchParams) {
  const keys = new Set(["stack", "stage", "app", "lines", "since", "release", "run", "follow"]);
  for (const key of query.keys()) if (!keys.delete(key)) throw new Refused(400, "Unknown or repeated log option.");

  const name = (key: string) => {
    const s = query.get(key);
    if (!s || s.length > 200 || /[\p{Cc}\p{Cf}]/u.test(s))
      throw new Refused(400, "Supply the stack, stage and app names.");
    return s;
  };

  const number = (key: string, min: number, max: number) => {
    const n = query.get(key)!;
    if (!/^(0|[1-9]\d*)$/.test(n) || Number(n) < min || Number(n) > max)
      throw new Refused(400, `${key} must be an integer from ${min} to ${max}.`);
    return Number(n);
  };

  if (query.has("follow") && query.get("follow") !== "true")
    throw new Refused(400, "Use follow=true to watch the log.");
  const ref = { stack: name("stack"), stage: name("stage"), app: name("app") };
  return {
    ref,
    app: idOf(ref),
    run: query.has("run") ? number("run", 1, Number.MAX_SAFE_INTEGER) : undefined,
    lines: query.has("lines") ? number("lines", 0, MAX_LOG_LINES) : 200,
    since: query.has("since") ? number("since", 0, 8.64e15) : 0,
    release: query.has("release") ? number("release", 1, Number.MAX_SAFE_INTEGER) : undefined,
    follow: query.has("follow"),
  };
}

type Options = ReturnType<typeof options>;

async function* watch(op: Op, opts: Options, signal: AbortSignal) {
  let lines: number | "all" = opts.lines;
  let since = opts.since;
  let last = "";
  let wait = 400;
  while (!signal.aborted) {
    const changed = new AbortController();
    // Docker ends the log when a container stops. A reader that is behind gets some time for the rest.
    let replaced = 0;
    const check =
      opts.follow &&
      setInterval(() => {
        const row = db.query("SELECT current FROM apps WHERE app=?").get(op.app) as { current: number } | null;
        if (row?.current !== op.id && (replaced += 1) > 20) changed.abort();
      }, 500);
    const started = Date.now();
    const skip = last;
    try {
      const read = containerLogs(containerOf(op), {
        ...sourceOf(op),
        lines,
        since,
        follow: opts.follow,
        signal: AbortSignal.any([signal, changed.signal]),
      });
      for await (const line of read) {
        if (line.timestamp <= skip) continue;
        last = line.timestamp;
        yield line;
      }
    } catch (e) {
      if (!opts.follow || currentOf(op.app)?.id === op.id) throw e;
    } finally {
      if (check) clearInterval(check);
      changed.abort();
    }
    if (!opts.follow || signal.aborted) return;
    // Docker also ends a follow when the old container stops, before we know which release wins. Ask less often while it is down.
    wait = last === skip ? Math.min(wait * 2, 5000) : 400;
    await Bun.sleep(wait);
    const next = currentOf(op.app);
    if (!next || (opts.release && next.id !== opts.release)) return;
    lines = "all";
    if (next.id !== op.id) {
      op = next;
      since = opts.since;
      last = "";
    } else {
      since = last ? Date.parse(last) : Math.max(since, started);
    }
  }
}

async function* saved(text: string, { lines, since }: Options) {
  if (!lines) return;
  for (const record of text.trimEnd().split("\n").slice(-lines)) {
    const line = JSON.parse(record) as LogLine;
    if (Date.parse(line.timestamp) >= since) yield line;
  }
}

async function* watchJob(first: Run | null, opts: Options, signal: AbortSignal) {
  let r = first,
    last = "",
    lines = opts.lines,
    after = 0;
  while (!signal.aborted) {
    if (!r) {
      if (!opts.follow || opts.run || !job(opts.app)) return;
      await Bun.sleep(400);
      lines = MAX_LOG_LINES;
      r = latest(opts.app, after);
      continue;
    }
    if (r.phase === "done") {
      // A quick job may be gone before the CLI attaches. A follow can also lose Docker just as we remove it.
      if (r.lines) for await (const line of saved(r.lines, { ...opts, lines })) if (line.timestamp > last) yield line;
      after = r.id;
      r = null;
      last = "";
      continue;
    }
    if (r.phase === "running") {
      const op = operation(r);
      try {
        const skip = last;
        for await (const line of containerLogs(containerOf(op), {
          ...sourceOf(op),
          lines,
          since: opts.since,
          follow: opts.follow,
          signal,
        })) {
          if (line.timestamp <= skip) continue;
          last = line.timestamp;
          yield line;
        }
        if (!opts.follow) return;
      } catch {
        if (signal.aborted) return;
      }
    }
    if (!opts.follow && (r.phase === "queued" || r.phase === "preparing")) return;
    await Bun.sleep(200);
    const previous = r;
    r = runOf(opts.app, r.id);
    if (!r) return;
    if (!opts.follow && previous.phase === r.phase && !r.lines)
      throw new Refused(409, "The log is not ready yet. Try again.");
  }
}

let followers = 0;

export const logs: Handler = ({ method, path, query, request, project }) => {
  if (method !== "GET" || path !== "/logs") throw new Refused(404, "Use GET /logs.");
  const opts = options(query);
  requireStage(opts.ref);
  const live = currentOf(opts.app);
  let archive: { lines: string } | null = null;
  const isJob = !!job(opts.app);
  let run: Run | null = null;
  if (isJob || opts.run) {
    checkOwner(opts.ref.stack, opts.ref.stage, project);
    if (opts.release) throw new Refused(400, "Use --run N to choose a job run.");
    run = opts.run ? runOf(opts.app, opts.run) : latest(opts.app);
    if (!isJob || (opts.run && !run)) throw new Refused(404, "No such run of this job is kept.");
  } else if (opts.release && opts.release !== live?.id) {
    archive = db.query("SELECT lines FROM failed_logs WHERE app=? AND op=?").get(opts.app, opts.release) as {
      lines: string;
    } | null;
    if (!archive) throw new Refused(404, "No log is kept for that release of this app.");
  } else if (!live) throw new Refused(404, "This app has no live release. Use --release N for a failed release.");

  const follow = !archive && opts.follow;
  if (follow && followers >= 8)
    throw new Refused(429, "Eight clients are already following logs. Close one and try again.");
  if (follow) followers++;
  const stop = new AbortController();
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const close = () => {
    if (stop.signal.aborted) return;
    if (follow) followers--;
    clearInterval(heartbeat);
    stop.abort();
    request.signal.removeEventListener("abort", close);
  };

  request.signal.addEventListener("abort", close, { once: true });
  if (request.signal.aborted) close();
  const records = isJob
    ? watchJob(run, opts, stop.signal)
    : archive
      ? saved(archive.lines, opts)
      : watch(live!, opts, stop.signal);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // Both ends can time out a quiet socket. Empty records keep it open without queuing for a slow reader.
      controller.enqueue(Buffer.from("\n"));
      if (follow && !stop.signal.aborted)
        heartbeat = setInterval(() => {
          if (controller.desiredSize! > 0) controller.enqueue(Buffer.from("\n"));
        }, 4000);
    },

    // The read that is still waiting ends with an error now. Nobody else would catch it, and hostd would stop.
    cancel() {
      close();
      void records.return().catch(() => {});
    },

    async pull(controller) {
      let record: LogRecord;
      try {
        const next = await records.next();
        if (follow) asClient(request, () => requireStage(opts.ref));
        record = next.done ? { end: true } : next.value;
      } catch (e) {
        record = { error: e instanceof Refused ? e.message : "The Docker log was interrupted. Try again." };
      }
      if (stop.signal.aborted) return;
      controller.enqueue(Buffer.from(JSON.stringify(record) + "\n"));
      if (!("message" in record)) {
        close();
        controller.close();
      }
    },
  });
  return new Response(body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
};
