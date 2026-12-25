import type { JobRun, JobSpec } from "../protocol.ts";
import { nextRun } from "../schedule.ts";
import { TESTING } from "./config.ts";
import { db, getOp, type Op } from "./db.ts";
import { bootId, Refused, uptime } from "./util.ts";

export interface Job {
  app: string;
  current: number | null;
  next: number | null;
  planned: number | null;
  stop_at: number | null;
  stop_boot: string | null;
}

export interface Run {
  id: number;
  app: string;
  op: number;
  key: string | null;
  start: number;
  since: number | null;
  boot: string | null;
  daemon: string | null;
  container: string | null;
  phase: "queued" | "preparing" | "running" | "finishing" | "done";
  result: string | null;
  duration: number | null;
  code: number | null;
  lines: string | null;
}

export const boot = bootId();

export const job = (app: string) => db.query("SELECT * FROM jobs WHERE app=?").get(app) as Job | null;

export const settings = (op: Op) => JSON.parse(op.spec) as Omit<JobSpec, "secrets">;

export const busy = (app: string) =>
  db.query("SELECT * FROM job_runs WHERE app=? AND phase!='done'").get(app) as Run | null;

export const runOf = (app: string, id: number) =>
  db.query("SELECT * FROM job_runs WHERE app=? AND id=?").get(app, id) as Run | null;

export const operation = (run: Run): Op => ({ ...getOp(run.op), run: run.id });

// Freeze only the scheduling clock in tests, including across hostd restarts. Deadlines have a separate offset.
const testTime = () =>
  TESTING && (db.query("SELECT value FROM meta WHERE name='job-test-time'").get() as { value: string } | null);

export const wall = () => {
  const mock = testTime();
  return mock ? Number(mock.value) : Date.now();
};

let advance = 0;

export const clock = () => uptime() + advance;

export function moveClock(time: number | undefined, ms: number | undefined) {
  if (!TESTING) throw new Refused(404, "testing is off");
  if (time !== undefined) db.query("INSERT OR REPLACE INTO meta VALUES ('job-test-time',?)").run(String(time));
  advance += ms ?? 0;
}

export const expired = (j: Job) => j.stop_at !== null && (j.stop_boot !== boot || clock() >= j.stop_at);

export const duration = (r: Run) =>
  r.duration ?? (r.boot === boot && r.since !== null ? Math.max(0, clock() - r.since) : 0);

export function viewRun(r: Run): JobRun {
  return {
    id: r.id,
    release: r.op,
    manual: !!r.key,
    start: new Date(r.start).toISOString(),
    durationMs: duration(r),
    result: r.phase === "done" ? r.result! : r.phase,
    exitCode: r.phase === "done" ? r.code : null,
  };
}

const SKIPPED = "skipped (busy)";
const actual = `result IS NOT '${SKIPPED}'`;

export const latest = (app: string, after = 0) =>
  db
    .query(`SELECT * FROM job_runs WHERE app=? AND id>? AND ${actual} ORDER BY id ${after ? "" : "DESC"} LIMIT 1`)
    .get(app, after) as Run | null;

/** Ten real runs and the last skip. During one long run, a job that is due every minute has many more skips than that. */
const RECENT = `(SELECT id FROM (SELECT id FROM job_runs WHERE app=?1 AND ${actual} ORDER BY id DESC LIMIT 10)
  UNION SELECT max(id) FROM job_runs WHERE app=?1 AND NOT (${actual}))`;

export const recent = (app: string) =>
  db.query(`SELECT * FROM job_runs WHERE app=?1 AND id IN ${RECENT} ORDER BY phase='done', id DESC`).all(app) as Run[];

export function pruneRuns(app: string) {
  db.query(
    `UPDATE job_runs SET lines=NULL WHERE app=?1 AND lines IS NOT NULL AND id NOT IN
    (SELECT id FROM job_runs WHERE app=?1 AND lines IS NOT NULL ORDER BY id DESC LIMIT 3)`,
  ).run(app);
  db.query(
    `UPDATE job_runs SET lines=NULL WHERE lines IS NOT NULL AND id NOT IN
    (SELECT id FROM job_runs WHERE lines IS NOT NULL ORDER BY id DESC LIMIT 50)`,
  ).run();
  db.query(`DELETE FROM job_runs WHERE app=?1 AND phase='done' AND lines IS NULL AND id NOT IN ${RECENT}`).run(app);
}

export function enqueue(j: Job, key?: string) {
  const skipped = !!busy(j.app);
  if (skipped && key) throw new Refused(409, "This job already has a run in progress.");
  const { lastInsertRowid } = db
    .query(
      `INSERT INTO job_runs(app,op,key,start,phase,result,boot)
    VALUES (?,?,?,?,?,?,?)`,
    )
    .run(j.app, j.current, key ?? null, wall(), skipped ? "done" : "queued", skipped ? SKIPPED : null, boot);
  if (skipped) pruneRuns(j.app);
  return Number(lastInsertRowid);
}

/** The CLI can still be reading a manual run's exit code when a concurrent deletion clears the job history. */
export function receipt(run: Run) {
  if (run.key) db.query("UPDATE job_requests SET result=? WHERE run=?").run(JSON.stringify(viewRun(run)), run.id);
}

/** Runs that this hostd saw at work. After a restart, a run in the database may have ended long ago. */
export const watched = new Set<number>();

export function plan(j: Job, now: number) {
  db.query("UPDATE jobs SET next=?,planned=? WHERE app=?").run(nextRun(settings(getOp(j.current!)), now), now, j.app);
}

/** Advance straight past now. A due time and its one run (or skip) are inseparable. */
export function consider(j: Job, now: number) {
  if (j.next === null || j.next > now) return;
  // A time may only be skipped for a run that really was busy. Look at that run first: this time can wait for it.
  const r = busy(j.app);
  if (r && (r.phase === "running" || r.phase === "finishing") && !watched.has(r.id)) return;
  plan(j, now);
  enqueue(j);
}

/** After a small correction of the clock a job waits, or it would run twice. After a large one it could wait for years. */
const HOUR = 3600_000;

export const anyDue = () => {
  const now = wall();
  return !!db.query("SELECT 1 FROM jobs WHERE next<=? OR next IS NOT NULL AND planned>?").get(now, now + HOUR);
};

export function due() {
  const now = wall();
  for (const j of db.query("SELECT * FROM jobs WHERE next IS NOT NULL AND planned>?").all(now + HOUR) as Job[])
    plan(j, now);
  for (const j of db.query("SELECT * FROM jobs WHERE next<=? ORDER BY next,app LIMIT 100").all(now) as Job[])
    db.transaction(() => consider(j, now)).immediate();
}
