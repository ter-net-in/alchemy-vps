import { readFileSync } from "node:fs";
import { assertDatabasesReady } from "./database-docker.ts";
import { db, type Op } from "./db.ts";
import { createContainer, docker, inspect, removeContainer } from "./docker.ts";
import { step } from "./failpoints.ts";
import { logTail } from "./failed-logs.ts";
import { restoreImage } from "./job-images.ts";
import { recheck } from "./release-grants.ts";
import {
  anyDue,
  boot,
  clock,
  consider,
  due,
  duration,
  expired,
  job,
  operation,
  pruneRuns,
  receipt,
  runOf,
  settings,
  wall,
  watched,
  type Run,
} from "./job-state.ts";
import { outOfMemory } from "./limits.ts";
import { log, uptime } from "./util.ts";
import { assertVolumes, volumeOwner } from "./volumes.ts";

// The kernel's start time distinguishes reused PIDs. A hostd restart leaves this unchanged.
function daemon() {
  try {
    const pid = readFileSync("/run/docker.pid", "utf8").trim();
    if (!/^\d+$/.test(pid)) return;
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return `${pid}:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`;
  } catch {
    return;
  }
}

async function ready(op: Op) {
  if (!settings(op).databases) return;
  for (const until = clock() + 30_000; ; await Bun.sleep(500)) {
    try {
      return await assertDatabasesReady(op);
    } catch (e) {
      if (clock() >= until || job(op.app)?.stop_at != null) throw e;
    }
  }
}

const finish = (r: Run, result: string, code: number) =>
  step("job-result", () => {
    if (result === "interrupted") watched.delete(r.id); // nobody knows when it ended
    db.query(
      "UPDATE job_runs SET phase='finishing',result=?,duration=?,code=? WHERE id=? AND phase IN ('preparing','running')",
    ).run(result, duration(r), code, r.id);
  });

async function start(r: Run, op: Op) {
  if (job(r.app)?.stop_at != null) return finish(r, "cancelled", 125);
  let container: string;
  let why = "its database is not ready";
  try {
    await step("job-ready", async () => {
      await ready(op);
      why = "its image is missing or changed. Deploy it again";
      await restoreImage(op.id);
      why = "the data of a volume is missing";
      await assertVolumes(volumeOwner(op));
    });
    why = "Docker refused its container. Check its networks and limits";
    container = await step("job-create", async () => {
      await createContainer(op);
      await assertDatabasesReady(op);
      return (await inspect(op)).Id as string;
    });
  } catch {
    // Not the error itself: Docker may include the command or the environment.
    return finish(r, `could not start: ${why}`, 125);
  }
  if (job(r.app)?.stop_at != null) return finish(r, "cancelled", 125);
  const instance = daemon();
  if (r.key)
    try {
      recheck(op, settings(op));
    } catch {
      return finish(r, "could not start: check the owner's grants", 125);
    }
  if (!instance) return finish(r, "Docker is not ready", 125);
  // From here on nobody may repeat the start, even after losing its reply. Docker can start an exited container again.
  await step("job-intent", () =>
    db
      .query("UPDATE job_runs SET phase='running',start=?,since=?,boot=?,daemon=?,container=? WHERE id=?")
      .run(wall(), clock(), boot, instance, container, r.id),
  );
  await step("job-start", () => docker("POST", `/containers/${container}/start`, undefined, [], true).catch(() => {}));
}

async function watch(r: Run, op: Op) {
  const limit = (settings(op).timeoutMinutes ?? 60) * 60_000;
  for (;;) {
    const c = await inspect(op);
    if (!c || c.Id !== r.container || r.boot !== boot || r.daemon !== daemon()) return finish(r, "interrupted", 125);
    if (!c.State.Running) {
      if (c.State.Error) return finish(r, "could not start", 125);
      if (c.State.Status === "created") return finish(r, "interrupted", 125);
      const code = c.State.ExitCode;
      const oom = c.State.OOMKilled || ((code !== 0 || settings(op).memory) && (await outOfMemory(op)));
      return finish(r, oom ? "ran out of memory" : code === 0 ? "succeeded" : `exit ${code}`, code);
    }
    watched.add(r.id);
    if (duration(r) >= limit) return finish(r, "took too long", 124);
    if (expired(job(r.app)!)) return finish(r, "stopped on removal", 125);
    await Bun.sleep(400);
  }
}

async function settle(r: Run, op: Op) {
  const exited = await step("job-stop", async () => {
    const c = await inspect(op);
    if (c?.State.Running) await docker("POST", `/containers/${c.Id}/stop?t=3`, undefined, [304, 404]);
    return !c || c.State.Status === "exited";
  });
  await step("job-log", async () => {
    if (r.lines) return;
    const lines = await logTail(op).catch(() => "");
    if (lines) db.query("UPDATE job_runs SET lines=? WHERE id=?").run(lines, r.id);
  }).catch(() => log(`Could not keep the log of job run ${r.id}.`));
  // Fence out an uncertain start before another run can reserve this job. An exited container
  // has no restart policy and no outstanding start. Its disposal can wait without blocking a job.
  const removed = await step("job-remove", () => removeContainer(op)).then(
    () => true,
    (e) => {
      if (!exited) throw e;
      return false;
    },
  );
  await step("job-done", () =>
    db
      .transaction(() => {
        // If the timer is late, a time that fell during this run is still a skip.
        if (watched.has(r.id)) consider(job(r.app)!, wall());
        if (!removed) db.query("INSERT OR IGNORE INTO job_containers VALUES (?,?)").run(r.id, op.id);
        db.query("UPDATE job_runs SET phase='done' WHERE id=? AND phase='finishing'").run(r.id);
        receipt({ ...r, phase: "done" });
        pruneRuns(r.app);
      })
      .immediate(),
  );
}

const workers = new Set<number>();

async function work(row: Run) {
  const op = operation(row);
  for (;;) {
    const r = runOf(row.app, row.id);
    if (!r || r.phase === "done") return;
    if (r.phase === "preparing") await start(r, op);
    else if (r.phase === "running") await watch(r, op);
    else await settle(r, op);
  }
}

/** One durable queue for both cron and manual runs. Recover active containers before admitting any more. */
export function schedule(clean: (app: string) => void) {
  const tick = async () => {
    try {
      if (anyDue()) await step("job-due", due);
      const rows = db
        .query(`SELECT * FROM job_runs WHERE phase!='done' ORDER BY phase='queued',id LIMIT 3`)
        .all() as Run[];
      for (const row of rows) {
        if (workers.has(row.id) || workers.size >= 3 || (row.phase === "queued" && uptime() < 10_000)) continue;
        if (row.phase === "queued") db.query("UPDATE job_runs SET phase='preparing' WHERE id=?").run(row.id);
        workers.add(row.id);
        void work(row)
          .then(
            () => clean(row.app),
            async () => {
              log(`Could not finish job run ${row.id}. Trying again.`);
              await Bun.sleep(2000);
            },
          )
          .finally(() => {
            workers.delete(row.id);
            watched.delete(row.id);
          });
      }
    } catch {
      log("Could not check the job schedule. Trying again.");
    }
    setTimeout(tick, 500);
  };

  void tick();
}
