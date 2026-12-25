import type { AppRef, AppStatus, JobSpec } from "../protocol.ts";
import { nextRun } from "../schedule.ts";
import { assertDatabasesReady } from "./database-docker.ts";
import { databasesOf } from "./database-state.ts";
import { activeOp, db, digest, getOp, setPhase, SETTLED, type Op } from "./db.ts";
import { removeContainer } from "./docker.ts";
import { checkKinds } from "./domains.ts";
import { step } from "./failpoints.ts";
import { available, discardImage, saveImage, sweepImages } from "./job-images.ts";
import { schedule } from "./job-runner.ts";
import {
  boot,
  busy,
  clock,
  consider,
  enqueue,
  job,
  plan,
  receipt,
  recent,
  runOf,
  settings,
  viewRun,
  wall,
  type Job,
} from "./job-state.ts";
import { underLease } from "./leases.ts";
import { materialize, recheck } from "./release-grants.ts";
import { limitsOf } from "./limits.ts";
import { assertNamesFree, dropNetwork, forgetNetworks, prepareNetworks } from "./networks.ts";
import {
  assertContainer,
  canonical,
  checkAccepting,
  CONTAINER_SETTINGS,
  exclusive,
  idOf,
  kept,
  root,
  track,
  view,
} from "./releases.ts";
import { assertFields, type Asked, type Handler } from "./requests.ts";
import { checkNames, checkOwner, freeIfEmpty } from "./stack-names.ts";
import { insist, log, Refused } from "./util.ts";
import { createVolumes, dropNewVolumes } from "./volumes.ts";

const current = (j: Job | null) => (j?.current ? getOp(j.current) : null);

/** Never hold a release open for garbage collection. A later pass can repeat any unfinished work. */
async function collect(app: string) {
  const pending = db.query("SELECT run,op FROM job_containers JOIN ops ON ops.id=op WHERE app=?").all(app) as {
    run: number;
    op: number;
  }[];
  for (const { run, op } of pending) {
    await removeContainer({ ...getOp(op), run });
    db.query("DELETE FROM job_containers WHERE run=?").run(run);
  }
  const live = current(job(app));
  const keep = new Set([live?.id, live && root(live), busy(app)?.op, ...kept(app, live).map((o) => o.id)]);
  const old = db
    .query(`SELECT ops.* FROM ops JOIN job_images ON job_images.op=ops.id WHERE app=? AND phase IN ${SETTLED}`)
    .all(app) as Op[];
  for (const op of old) {
    if (keep.has(op.id)) continue;
    await step("job-clean", async () => {
      await discardImage(op);
      if (!live && !activeOp(app)) await dropNetwork(op);
      await forgetNetworks(op, () =>
        db
          .transaction(() => {
            db.query("UPDATE ops SET secrets=NULL WHERE id=?").run(op.id);
            db.query("DELETE FROM job_images WHERE op=?").run(op.id);
          })
          .immediate(),
      );
    });
  }
  await sweepImages();
}

function clean(app: string) {
  void exclusive(app, () => collect(app)).catch(() => {
    log(`Could not clean up old versions of ${app}. Trying again.`);
    setTimeout(() => clean(app), 30_000);
  });
}

async function undo(op: Op, error: string) {
  await step("job-undo", async () => {
    await dropNewVolumes(op).catch(() => log(`Keeping volumes of interrupted job deployment ${op.id}.`));
    db.transaction(() => {
      db.query("DELETE FROM jobs WHERE app=? AND current IS NULL").run(op.app);
      setPhase(op, "failed", { error, secrets: null });
    }).immediate();
  });
}

async function deploy(op: Op) {
  try {
    await step("job-check", async () => {
      await limitsOf(settings(op));
      await assertDatabasesReady(op);
      await prepareNetworks(op);
    });
    await step("job-image", () => saveImage(op));
    await step("job-volumes", () => createVolumes(op));
    await step("job-commit", () =>
      db
        .transaction(() => {
          recheck(op, settings(op));
          const now = wall();
          consider(job(op.app)!, now); // a time that has just come still belongs to the old version
          db.query("UPDATE jobs SET current=?,stop_at=NULL,stop_boot=NULL WHERE app=?").run(op.id, op.app);
          plan(job(op.app)!, now);
          setPhase(op, "succeeded");
        })
        .immediate(),
    );
  } catch (e) {
    return (e as Error).message;
  }
}

async function remove(op: Op) {
  await step("job-drain", async () => {
    // A stalled Docker must not prevent a later deploy or removal from repairing the job.
    const end = clock() + 45_000;
    while (busy(op.app) && clock() < end) await Bun.sleep(200);
  });
  await step("job-delete", () =>
    db
      .transaction(() => {
        if (busy(op.app)) {
          setPhase(op, "failed", {
            error: "The schedule is stopped but a run could not be removed. Check Docker and retry removal.",
          });
          return;
        }
        // A later job with this name must never inherit these releases, even when disk cleanup fails.
        db.query("UPDATE ops SET secrets=NULL WHERE app=? AND kind='job'").run(op.app);
        db.query("DELETE FROM job_runs WHERE app=?").run(op.app);
        db.query("DELETE FROM jobs WHERE app=?").run(op.app);
        setPhase(op, "deleted");
        freeIfEmpty(op.stack, op.stage);
      })
      .immediate(),
  );
}

function start(op: Op, recovering = false) {
  track(op, async () => {
    const error = op.kind === "job" && !recovering ? await deploy(op) : undefined;
    await insist(`settling job operation ${op.id}`, async () => {
      const { phase } = getOp(op.id);
      if (phase === "deleting") await remove(op);
      if (phase === "accepted") await undo(op, error ?? "interrupted by a restart");
    });
    clean(op.app);
  });
}

export function recover() {
  for (const op of db
    .query(`SELECT * FROM ops WHERE kind IN ('job','job-delete') AND phase NOT IN ${SETTLED}`)
    .all() as Op[])
    start(op, true);
  for (const { app } of db
    .query("SELECT DISTINCT app FROM ops WHERE id IN (SELECT op FROM job_images UNION SELECT op FROM job_containers)")
    .all() as Job[])
    clean(app);
  void insist("cleaning up saved job images", () => sweepImages(true));
  schedule(clean);
}

function fields(data: unknown, names: string[]) {
  assertFields(data, names, "Invalid or unknown job settings. Check the settings and the server version.");
}

function validate(ref: AppRef, spec: JobSpec, approved?: string) {
  fields(spec, [...CONTAINER_SETTINGS, "schedule", "timeZone", "timeoutMinutes"]);
  assertContainer(spec);
  const { timeoutMinutes } = spec;
  if (
    timeoutMinutes !== undefined &&
    (!Number.isSafeInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 10080)
  )
    throw new Refused(400, "timeoutMinutes must be a whole number from 1 to 10080.");
  try {
    nextRun(spec, wall());
  } catch (e) {
    throw new Refused(400, (e as Error).message);
  }
  const wanted = materialize(ref, spec, approved);
  return { spec: canonical(wanted.settings), secrets: canonical(wanted.secrets), envVersion: wanted.envVersion };
}

const same = (j: Job | null, op: Op | null, wanted?: ReturnType<typeof validate>) =>
  !!wanted && !!j?.next && !!op && op.spec === wanted.spec && op.secrets === wanted.secrets && available(op);

function manual(j: Job | null, ref: AppRef, key: string) {
  const app = idOf(ref);
  db.query(
    `DELETE FROM job_requests WHERE lease NOT IN (SELECT number FROM leases) AND result IS NOT NULL
    AND run NOT IN (SELECT run FROM job_requests ORDER BY run DESC LIMIT 50)`,
  ).run();
  const seen = db.query("SELECT * FROM job_requests WHERE key=?").get(key) as { app: string; run: number } | null;
  if (seen) {
    if (seen.app !== app) throw new Refused(409, "This request key was used for another job.");
    return { id: seen.run };
  }
  if (!j?.next) throw new Refused(404, "This job has no active schedule.");
  recheck(ref, settings(current(j)!));
  const id = enqueue(j, key);
  db.query("INSERT INTO job_requests(key,app,run,lease) SELECT ?,?,?,number FROM leases WHERE stack=? AND stage=?").run(
    key,
    app,
    id,
    ref.stack,
    ref.stage,
  );
  return { id };
}

function accept({ body, held, client, path }: Asked, ref: AppRef) {
  checkAccepting();
  const { key, to } = body;
  if (typeof key !== "string" || !/^[\w.-]{1,128}$/.test(key)) throw new Refused(400, "A job request needs a key.");
  if (to !== undefined && (!Number.isSafeInteger(to) || to < 1)) throw new Refused(400, "Expected a release number.");
  const app = idOf(ref);
  if (path === "/jobs/run") return underLease(held, ref.stack, ref.stage, () => manual(job(app), ref, key));
  const asked = digest([path, body]);
  const { op, fresh } = underLease(held, ref.stack, ref.stage, () => {
    const seen = db.query("SELECT * FROM ops WHERE key=?").get(key) as Op | null;
    if (seen) {
      if (seen.digest !== asked) throw new Refused(409, "This request key was used for something else.");
      return { op: seen };
    }
    if (activeOp(app)) throw new Refused(423, "Another release is still in progress.");
    const j = job(app),
      live = current(j);
    let spec = "{}",
      secrets: string | null = null,
      target: Op | undefined;
    const deleting = path === "/jobs/delete";
    if (path === "/jobs/release") {
      const wanted = validate(ref, body.spec, body.envVersion);
      if (same(j, live, wanted)) return { op: live! };
      ({ spec, secrets } = wanted);
    } else {
      if (!live) throw new Refused(404, "This job does not exist.");
      if (!deleting) {
        target = kept(app, live).find((o) => (to === undefined ? o.id < root(live) : o.id === to));
        if (!target) throw new Refused(404, "No such earlier release of this job is kept.");
        ({ spec, secrets } = target);
        assertContainer({ ...settings(target), secrets: JSON.parse(secrets!) });
        recheck(ref, settings(target));
      }
    }
    if (deleting) {
      db.query("UPDATE jobs SET next=NULL,stop_at=?,stop_boot=? WHERE app=?").run(clock() + 30_000, boot, app);
      const waiting = busy(app);
      if (waiting?.phase === "queued") {
        receipt({ ...waiting, phase: "done", result: "cancelled", code: 125 });
        db.query("DELETE FROM job_runs WHERE id=?").run(waiting.id);
      }
    } else {
      checkKinds({ kind: "job", id: app });
      assertNamesFree(ref, JSON.parse(spec));
      databasesOf(ref, JSON.parse(spec));
      db.query("INSERT OR IGNORE INTO jobs(app) VALUES (?)").run(app);
    }
    const { lastInsertRowid } = db
      .query(
        `INSERT INTO ops(kind,key,digest,stack,stage,name,app,spec,secrets,rollback_of,previous,phase,port,client,at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
      )
      .run(
        deleting ? "job-delete" : "job",
        key,
        asked,
        ref.stack,
        ref.stage,
        ref.app,
        app,
        spec,
        secrets,
        target?.id ?? null,
        live?.id ?? null,
        deleting ? "deleting" : "accepted",
        client,
        new Date().toISOString(),
      );
    const op = getOp(Number(lastInsertRowid));
    if (!deleting) db.query("INSERT INTO job_images(op) VALUES (?)").run(op.id);
    return { op, fresh: true };
  });
  if (fresh) start(op);
  return view(op);
}

const paths: Record<string, string[]> = {
  "/jobs/compare": ["spec"],
  "/jobs/release": ["key", "spec", "envVersion"],
  "/jobs/rollback": ["key", "to"],
  "/jobs/delete": ["key"],
  "/jobs/run": ["key"],
  "/jobs/result": ["run"],
};

export const handle: Handler = async (request) => {
  const { method, path, body, project } = request;
  if (method !== "POST" || !paths[path]) throw new Refused(404, "Unknown job request.");
  fields(body, ["ref", ...paths[path]]);
  const ref = body.ref as AppRef;
  fields(ref, ["stack", "stage", "app"]);
  checkNames(ref.stack, ref.stage);
  if (typeof ref.app !== "string" || !ref.app || ref.app.length > 200 || /[\p{C}\p{Zl}\p{Zp}]/u.test(ref.app))
    throw new Refused(400, "Use an ordinary name for the job.");
  const app = idOf(ref);
  if (path === "/jobs/result" || path === "/jobs/compare") {
    checkOwner(ref.stack, ref.stage, project);
    if (path === "/jobs/result") {
      if (!Number.isSafeInteger(body.run) || body.run < 1) throw new Refused(400, "Expected a run number.");
      const r = runOf(app, body.run);
      if (r) return Response.json(viewRun(r));
      const saved = db.query("SELECT result FROM job_requests WHERE app=? AND run=?").get(app, body.run) as {
        result: string;
      } | null;
      if (!saved?.result) throw new Refused(404, "No such run of this job is kept.");
      return Response.json(JSON.parse(saved.result));
    }
    checkKinds({ kind: "job", id: app });
    const j = job(app),
      live = current(j);
    const wanted = body.spec === undefined ? undefined : validate(ref, body.spec);
    return Response.json({ live: live && view(live), same: same(j, live, wanted), envVersion: wanted?.envVersion });
  }
  return Response.json(await step(path === "/jobs/run" ? "job-manual" : "job-accept", () => accept(request, ref)));
};

export function status(only?: AppRef): AppStatus[] {
  const rows = only ? [job(idOf(only))] : (db.query("SELECT * FROM jobs ORDER BY app").all() as Job[]);
  return rows.flatMap((j) => {
    const live = current(j);
    if (!j || !live) return [];
    const { schedule, timeZone = "UTC" } = settings(live);
    return [
      {
        live: view(live),
        kept: kept(j.app, live).map(view),
        running: !!busy(j.app),
        job: {
          schedule,
          timeZone,
          next: j.next === null ? null : new Date(j.next).toISOString(),
          runs: recent(j.app).map(viewRun),
        },
      },
    ];
  });
}
