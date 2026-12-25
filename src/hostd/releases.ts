// Releases and deletions. The rule everything follows: the database decides which version is live.
//   a crash before the commit transaction -> the old version comes back
//   a crash after it                       -> the new version is finished
import type { AppRef, AppSpec, AppStatus, Comparison, ContainerSpec, HeldLease, OpView } from "../protocol.ts";
import { activeOp, currentOf, db, digest, getOp, isSettled, setPhase, SETTLED, type Op } from "./db.ts";
import { assertDatabasesReady } from "./database-docker.ts";
import { assertOptions } from "./container-options.ts";
import { materialize, recheck } from "./release-grants.ts";
import { requireStage } from "./grants.ts";
import { assertRoute, proxy } from "./route-options.ts";
import { adapt } from "./caddy.ts";
import { assertDatabaseSettings, databasesOf } from "./database-state.ts";
import {
  createContainer,
  ensureRunning,
  inspect,
  isRunning,
  ourContainers,
  prepareImage,
  removeContainer,
  specOf,
  startContainer,
  stopForGood,
} from "./docker.ts";
import { assertDomains, checkKinds, domainsOf, keepDomains, reserveDomains } from "./domains.ts";
import { step } from "./failpoints.ts";
import { hasLog, keepFailedLog } from "./failed-logs.ts";
import { dropImage, holdImages, sweepImages } from "./kept-images.ts";
import { underLease } from "./leases.ts";
import { assertLimits, outOfMemory } from "./limits.ts";
import {
  assertNamesFree,
  assertNetworks,
  dropNetwork,
  externalNetworks,
  forgetNetworks,
  NoExternalNetwork,
  prepareNetworks,
  repairBridges,
} from "./networks.ts";
import { freeIfEmpty } from "./stack-names.ts";
import { assertDomainFree, drain, hasCertificate, publishRoutes, waitHealthy } from "./routes.ts";
import {
  checkHandOver,
  checkMove,
  checkReturn,
  copyData,
  copyDataBack,
  dropSaved,
  keepsOldData,
  movedTo,
  oldAnswers,
  oldSite,
  restoreOldData,
  saveOldData,
  startOld,
  stopOld,
  stopOldAgain,
  takenOverBy,
} from "./takeover.ts";
import { insist, lock, log, Refused } from "./util.ts";
import {
  assertSpace,
  createVolumes,
  dropNewVolumes,
  dropSnapshots,
  needsSnapshot,
  pruneSnapshots,
  restoreSnapshot,
  takeSnapshot,
} from "./volumes.ts";

const KEPT = 3;

export const idOf = (r: AppRef) => [r.stack, r.stage, r.app].map(encodeURIComponent).join("/");

const old = (op: Op) => (op.previous ? getOp(op.previous) : undefined);

const appOwner = (id: string) => ({ kind: "app" as const, id });

const keepLiveDomains = (app: string, live?: Op) => keepDomains(appOwner(app), live ? domainsOf(specOf(live)) : []);

const isPublic = (op?: Op) => !!op && !!specOf(op).domain;

const needsCaddy = (op: Op) => isPublic(op) || isPublic(old(op));

const healthy = async (op: Op) => {
  await waitHealthy(op);
  if (isPublic(op)) await waitHealthy(op, true);
};

/** Its container may have to be made again, so its image needs its name. */
const bringBack = async (op: Op) => {
  await holdImages([op]);
  await ensureRunning(op);
};

/** The site may be down at this point, so this must succeed, also when the disk is full for a moment. */
const giveUp = (op: Op, error: string) =>
  insist(`recording why ${op.id} failed`, async () => setPhase(op, "undoing", { error }));

// ---------------------------------------------------------------- the steps

async function release(id: number) {
  const op = getOp(id);
  const previous = old(op);
  // The first release of a site that was handed over: its previous version is a container that is not ours.
  const site = takenOverBy(op);
  try {
    // Everything that can fail without harm comes first.
    await step("check-domain", async () => {
      if (site) await checkMove(op, site);
      if (needsCaddy(op)) await assertDomainFree(domainsOf(specOf(op)), site ? "taking over" : undefined);
      const s = specOf(op);
      if (s.domain && (s.headers || s.compress || s.maxBody)) await adapt(`${s.domain} {\n${proxy(s, op.port)}}\n`);
    });
    await step("networks", () => prepareNetworks(op));
    await step("get-image", async () => {
      await assertDatabasesReady(op);
      if (op.rollback_of) await holdImages([getOp(op.rollback_of)]); // gives its image back a name that it may have lost
      await prepareImage(op);
    });
    await step("create", async () => {
      await createVolumes(op);
      await assertSpace(op);
      await createContainer(op);
      setPhase(op, "created");
    });
    await step("maintenance", async () => {
      if (site) checkHandOver(op, site.domain);
      recheck(op, specOf(op));
      await externalNetworks(op);
      setPhase(op, "maintenance", { old_touched: previous || site ? 1 : 0 });
      if (needsCaddy(op)) await publishRoutes();
      if (site) await drain(site.port);
      else if (previous && isPublic(previous)) await drain(previous.port);
    });
    if (previous || site)
      await step("stop-old", async () => {
        await (previous ? stopForGood(previous) : stopOld(takenOverBy(op)!));
        setPhase(op, "old-stopped");
      });
    if (needsSnapshot(op)) await step("snapshot", () => takeSnapshot(op));
    if (site) await step("copy-data", () => copyData(op, takenOverBy(op)!));
    await step("start-new", async () => {
      setPhase(op, "starting");
      await startContainer(op);
    });
    await step("check-new", () => healthy(op));
    await step("commit", () => commit(op));
  } catch (e) {
    if (getOp(id).phase === "committed") return forward(id);
    const error = (e as Error).message + (await outOfMemory(op));
    log(`release ${id} of ${op.app} failed: ${error}`);
    await giveUp(op, error);
    return undo(id);
  }
  return forward(id);
}

/** The one transaction that decides the winner. */
const commit = (op: Op) =>
  db
    .transaction(() => {
      db.query("UPDATE apps SET current=? WHERE app=?").run(op.id, op.app);
      keepLiveDomains(op.app, op);
      const { domain } = specOf(op);
      if (domain)
        db.query("UPDATE takeovers SET state='moved', app=? WHERE domain=? AND state='waiting'").run(op.app, domain);
      setPhase(op, "committed");
    })
    .immediate();

async function forward(id: number) {
  const op = getOp(id);
  await insist(`finishing release ${id}`, async () => {
    if (needsCaddy(op)) await step("open", () => publishRoutes());
    // The old version must be gone before the new one can be started again after a crash.
    const previous = old(op);
    if (previous) await step("retire-old", () => removeContainer(previous));
    await step("restart-policy", () =>
      bringBack(op).catch((e) => {
        if (!(e instanceof NoExternalNetwork)) throw e;
        log(`${op.app} is not running: ${e.message}`); // repairExternal keeps trying
      }),
    );
    await step("finish", async () => {
      pruneSnapshots(op);
      await forgetOldReleases(op.app, op);
      setPhase(op, "succeeded");
    });
  });
}

// Only the owner can restore this network. Let a corrected deploy through while repairExternal keeps trying.
async function restoreLive(op: Op, live: Op) {
  try {
    await bringBack(live);
  } catch (e) {
    if (!(e instanceof NoExternalNetwork)) throw e;
    if (!op.error?.includes(e.message)) setPhase(op, "undoing", { error: `${op.error}. ${e.message}` });
    return;
  }
  await waitHealthy(live).catch((e: Error) => log(`the old version of ${op.app} is back, but ${e.message}`));
}

async function undo(id: number) {
  await insist(`undoing release ${id}`, async () => {
    const op = getOp(id);
    const previous = old(op);
    const site = op.old_touched ? takenOverBy(op) : null;
    await step("undo-log", () => keepFailedLog(op));
    await step("undo-remove-new", () => removeContainer(op));
    if (op.snapshot && !op.restored)
      await step("undo-restore", async () => {
        // After a crash Docker may have restarted the old version. Nothing may use the volume while it is replaced.
        if (previous) await stopForGood(previous);
        await restoreSnapshot(op);
        setPhase(op, "undoing", { restored: 1 }); // never restore twice: the old version may write from here on
      });
    await step("undo-new-volumes", () => dropNewVolumes(op));
    if (previous) await step("undo-start-old", () => restoreLive(op, previous));
    if (site)
      await step("undo-start-old", async () => {
        await startOld(site);
        await oldAnswers(site).catch((e: Error) => log(`the old site ${site.domain} is back, but ${e.message}`));
      });
    await step("undo-settle", async () => {
      await forgetRelease(op);
      pruneSnapshots(op);
      if (!previous) await dropNetwork(op);
      db.transaction(() => {
        setPhase(op, "failed", { secrets: null });
        keepLiveDomains(op.app, previous);
        if (!previous) db.query("DELETE FROM apps WHERE app=?").run(op.app);
      }).immediate();
    });
  });
  // On its own: the next release may have been accepted by now. Settling again would take away what that one reserved.
  const op = getOp(id);
  if (needsCaddy(op))
    await insist(`opening after release ${id}`, () =>
      step("undo-open", async () => {
        const site = op.old_touched ? takenOverBy(op) : null;
        if (site) await startOld(site); // again: if Docker crashed since then, it left this container down
        await publishRoutes();
      }),
    );
}

async function remove(id: number) {
  const op = getOp(id);
  const live = old(op);
  await insist(`deleting ${op.app}`, async () => {
    if (live && isPublic(live))
      await step("delete-route", async () => {
        await publishRoutes();
        await drain(live.port);
      });
    if (live) await step("delete-container", () => removeContainer(live));
    await step("delete-free", async () => {
      await forgetOldReleases(op.app);
      await dropNetwork(op);
      dropSnapshots(op);
      db.transaction(() => {
        keepLiveDomains(op.app);
        db.query("DELETE FROM failed_logs WHERE app=?").run(op.app);
        db.query("DELETE FROM apps WHERE app=?").run(op.app);
        setPhase(op, "deleted");
      }).immediate();
    });
  });
}

// ---------------------------------------------------------------- back to the old container of a site that was moved

async function giveBack(id: number) {
  const op = getOp(id);
  const live = old(op);
  const site = movedTo(op.app)!;
  try {
    await step("return-check", async () => {
      await assertDomainFree(site.domain, "going back");
      await checkReturn(op, site);
    });
    await step("return-maintenance", async () => {
      setPhase(op, "maintenance", { old_touched: live ? 1 : 0 });
      await publishRoutes();
      if (live && isPublic(live)) await drain(live.port);
    });
    if (live)
      await step("return-stop", async () => {
        await stopForGood(live);
        setPhase(op, "old-stopped");
      });
    // Somebody may have started the old container again. It must not run while its data is replaced.
    await step("return-stop-old", () => stopOldAgain(site));
    if (!keepsOldData(op)) {
      await step("return-save", () => saveOldData(op, site));
      await step("return-copy", () => copyDataBack(op, site));
    }
    await step("return-start", async () => {
      setPhase(op, "starting");
      await startOld(site);
      await oldAnswers(site);
    });
    await step("return-commit", () =>
      db
        .transaction(() => {
          db.query("UPDATE apps SET current=NULL WHERE app=?").run(op.app);
          keepLiveDomains(op.app);
          db.query("UPDATE takeovers SET state='waiting', app=NULL WHERE domain=?").run(site.domain);
          setPhase(op, "committed");
        })
        .immediate(),
    );
  } catch (e) {
    if (getOp(id).phase === "committed") return finishReturn(id);
    const error = (e as Error).message;
    log(`${op.app} stays here: ${error}`);
    await giveUp(op, error);
    return keepOurs(id);
  }
  return finishReturn(id);
}

async function finishReturn(id: number) {
  const op = getOp(id);
  const live = old(op);
  await insist(`giving back ${op.app}`, async () => {
    await step("return-open", async () => {
      await startOld(oldSite(specOf(op).domain!)!); // it may be down again after a crash
      await publishRoutes();
    });
    if (live) await step("return-remove", () => removeContainer(live));
    await step("return-finish", async () => {
      await forgetOldReleases(op.app);
      await dropNetwork(op);
      dropSnapshots(op);
      db.transaction(() => {
        db.query("DELETE FROM failed_logs WHERE app=?").run(op.app);
        db.query("DELETE FROM apps WHERE app=?").run(op.app);
        setPhase(op, "deleted");
        freeIfEmpty(op.stack, op.stage);
      }).immediate();
    });
  });
}

async function keepOurs(id: number) {
  await insist(`keeping ${getOp(id).app}`, async () => {
    const op = getOp(id);
    const live = old(op);
    const site = movedTo(op.app)!;
    if (op.phase !== "undoing") return;
    await step("keep-stop-old", () => stopOldAgain(site));
    if (op.snapshot && !op.restored)
      await step("keep-restore", async () => {
        await restoreOldData(op, site);
        setPhase(op, "undoing", { restored: 1 });
      });
    if (live) await step("keep-start", () => restoreLive(op, live));
    await step("keep-settle", () => {
      dropSaved(op);
      db.transaction(() => {
        setPhase(op, "failed");
        keepLiveDomains(op.app, live);
        if (!live) db.query("DELETE FROM apps WHERE app=?").run(op.app);
      }).immediate();
    });
  });
  await insist("routes", () => step("keep-open", () => publishRoutes()));
}

// ---------------------------------------------------------------- which releases are kept

/** A rollback runs the settings of an older release again. This is that older release. */
export const root = (op: Op) => op.rollback_of ?? op.id;

/** Releases a rollback can return to: settings that differ from the live ones and from each other, newest first. */
export function kept(app: string, current = currentOf(app)): Op[] {
  if (!current) return [];
  // Those that were live last. By number, the good version that somebody went back to would be the first to go.
  const all = db
    .query(
      `SELECT * FROM ops WHERE app=?1 AND kind=?2 AND phase='succeeded' AND rollback_of IS NULL AND secrets IS NOT NULL
    ORDER BY (SELECT max(o.id) FROM ops o WHERE o.app=?1 AND o.phase='succeeded' AND coalesce(o.rollback_of,o.id)=ops.id) DESC`,
    )
    .all(app, current.kind) as Op[];
  const same = (a: Op, b: Op) => a.spec === b.spec && a.secrets === b.secrets;
  return all.filter((op, i) => !same(op, current) && !all.slice(0, i).some((newer) => same(newer, op))).slice(0, KEPT);
}

async function forgetRelease(op: Op) {
  await dropImage(op);
  await forgetNetworks(op, () => {
    db.query("UPDATE ops SET secrets=NULL WHERE id=?").run(op.id);
  });
}

const toKeep = (app: string, live = currentOf(app)) =>
  new Set<number>(live ? [live.id, root(live), ...kept(app).map((op) => op.id)] : []);

/** Older releases lose their image, networks and secrets. */
async function forgetOldReleases(app: string, live?: Op) {
  const keep = live ? toKeep(app, live) : new Set<number>();
  await holdImages([...keep].map(getOp));
  for (const op of db
    .query("SELECT * FROM ops WHERE app=? AND kind='release' AND secrets IS NOT NULL")
    .all(app) as Op[]) {
    if (keep.has(op.id)) continue;
    await forgetRelease(op);
  }
  await sweepImages();
}

// ---------------------------------------------------------------- requests

const locks = new Map<string, ReturnType<typeof lock>>();

/** One thing at a time per app: a release, a deletion or a repair. */
export const exclusive = <T>(app: string, run: () => Promise<T>) => {
  if (!locks.has(app)) locks.set(app, lock());
  return locks.get(app)!(run);
};

const running = new Map<number, Promise<void>>();
let stopping = false;

/** For an upgrade: finish what was accepted, take nothing new. */
export async function finishAll() {
  stopping = true;
  while (running.size) await Promise.all(running.values());
}

export function track(op: Op, run: (id: number) => Promise<void>) {
  running.set(
    op.id,
    exclusive(op.app, () => run(op.id))
      .catch((e) => log(`operation ${op.id} stopped:`, e))
      .finally(() => running.delete(op.id)),
  );
}

export const CONTAINER_SETTINGS: readonly (keyof ContainerSpec)[] = [
  "image",
  "volumes",
  "env",
  "secrets",
  "databases",
  "networks",
  "memory",
  "cpus",
  "readOnly",
  "tmpfs",
  "dropCapabilities",
  "command",
  "externalNetworks",
  "envFrom",
];

const SETTINGS: readonly (keyof AppSpec)[] = [
  ...CONTAINER_SETTINGS,
  "domain",
  "alsoAt",
  "redirectFrom",
  "port",
  "health",
  "healthSeconds",
  "strategy",
  "maxBody",
  "compress",
  "headers",
];

/** The domain and the health path end up in Caddy's config and in requests, so they are checked strictly. */
function assertSpec(spec: AppSpec) {
  const bad = (what: string) => {
    throw new Refused(400, what);
  };

  // Never ignore a setting: the app would run without it, and nobody would know.
  for (const k of Object.keys(spec))
    if (!SETTINGS.includes(k as keyof AppSpec))
      bad(`this server does not know the setting "${k.slice(0, 40)}"; run \`alchemy-vps init\` again to update it`);
  assertDomains(spec);
  assertRoute(spec);
  if (spec.domain && spec.port === undefined) bad("an app with a domain needs a port");
  if (spec.port !== undefined && (!Number.isInteger(spec.port) || spec.port < 1 || spec.port > 65535))
    bad("the port must be between 1 and 65535");
  if (typeof spec.health !== "string" || !/^\/[\w\-./~%?=&]*$/.test(spec.health))
    bad("health must be a path such as /health");
  if (typeof spec.healthSeconds !== "number" || !(spec.healthSeconds >= 1 && spec.healthSeconds <= 600))
    bad("healthSeconds must be between 1 and 600");
  if (spec.port === undefined && spec.healthSeconds < 10)
    bad("an app without a port must stay running for 10 seconds, so healthSeconds must be at least 10");
  if (spec.strategy !== "replace") bad('only the "replace" strategy works so far');
  assertContainer(spec);
}

export function assertContainer(spec: ContainerSpec) {
  const bad = (what: string) => {
    throw new Refused(400, what);
  };

  if (
    typeof spec.image !== "string" ||
    /\.\.|\/\//.test(spec.image) ||
    (!/^source:[0-9a-f]{64}$/.test(spec.image) && !/^([a-z0-9][\w.\-/:]*@)?sha256:[0-9a-f]{64}$/i.test(spec.image))
  )
    bad("the image must be pinned to a digest: name@sha256:...");
  assertNetworks(spec);
  assertLimits(spec);
  if (!Array.isArray(spec.volumes)) bad("volumes must be a list");
  for (const v of spec.volumes) {
    if (
      !v ||
      typeof v.name !== "string" ||
      typeof v.path !== "string" ||
      Object.keys(v).some((k) => !["name", "path", "sqlite"].includes(k)) ||
      (v.sqlite !== undefined && (!Array.isArray(v.sqlite) || v.sqlite.some((p: unknown) => typeof p !== "string")))
    )
      bad("invalid volume settings");
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(v.name)) bad(`"${v.name}" is not a volume name: use a-z, 0-9 and -`);
    if (!/^\/[\w\-./]+$/.test(v.path) || v.path.split("/").includes(".."))
      bad(`"${v.path}" is not a path inside the container`);
  }
  if (
    new Set(spec.volumes.map((v) => v.name)).size !== spec.volumes.length ||
    new Set(spec.volumes.map((v) => v.path)).size !== spec.volumes.length
  )
    bad("volumes need different names and paths");
  for (const env of [spec.env, spec.secrets])
    if (!env || typeof env !== "object" || Array.isArray(env)) bad("env and secrets must map names to text");
  for (const [k, v] of [...Object.entries(spec.env), ...Object.entries(spec.secrets)])
    if (!/^[A-Za-z_]\w*$/.test(k) || typeof v !== "string" || v.includes("\0"))
      bad("expected a variable name with a text value");
  for (const k of Object.keys(spec.env)) if (k in spec.secrets) bad(`"${k}" is set twice`);
  assertDatabaseSettings(spec);
  assertOptions(spec);
}

type Request =
  | { kind: "release"; ref: AppRef; spec: AppSpec; envVersion?: string }
  | { kind: "rollback"; ref: AppRef; to?: number }
  | { kind: "delete"; ref: AppRef }
  | { kind: "return"; ref: AppRef; oldData: boolean };

export function checkAccepting() {
  if (stopping) throw new Refused(423, "hostd is restarting");
}

/** Accepts a request once: the same key returns the same operation. Except when nothing had to be done; then nothing is remembered. */
export function accept(held: readonly HeldLease[], client: string, key: string, request: Request): OpView {
  const { ref } = request;
  const app = idOf(ref);
  if (!key || !ref.stack || !ref.stage || !ref.app) throw new Refused(400, "key, stack, stage and app are needed");
  // These names are shown in terminals.
  if ([ref.stack, ref.stage, ref.app].some((n) => typeof n !== "string" || n.length > 200 || /[\0-\x1f\x7f]/.test(n)))
    throw new Refused(400, "stack, stage and app must be ordinary names");
  checkAccepting();
  if (request.kind === "release") assertSpec(request.spec);
  const asked = digest(request);
  // An app that was never live is not here, so the answer is 404 below. The logs of its failed releases do go.
  if (request.kind === "delete")
    underLease(held, ref.stack, ref.stage, () => {
      if (!currentOf(app) && !activeOp(app)) db.query("DELETE FROM failed_logs WHERE app=?").run(app);
    });
  const { op, fresh } = underLease(held, ref.stack, ref.stage, () => {
    const seen = db.query("SELECT * FROM ops WHERE key=?").get(key) as Op | null;
    if (seen) {
      if (seen.digest !== asked) throw new Refused(409, "this request was already used for something else");
      return { op: seen, fresh: false };
    }
    if (activeOp(app)) throw new Refused(423, `${ref.app} is still busy with another release`);
    const current = currentOf(app);
    let spec = "{}",
      secrets: string | null = null,
      rollbackOf: number | null = null;
    if (request.kind === "release") {
      const wanted = materialize(ref, request.spec, request.envVersion);
      [spec, secrets] = [canonical(wanted.settings), canonical(wanted.secrets)];
      // Already live: nothing is deployed again.
      if (current && current.spec === spec && current.secrets === secrets) return { op: current, fresh: false };
    } else if (request.kind === "rollback") {
      const options = kept(app);
      const target =
        request.to === undefined
          ? options.find((o) => o.id < root(current!))
          : options.find((o) => o.id === request.to);
      if (!target)
        throw new Refused(
          404,
          request.to === undefined
            ? `${ref.app} has no earlier release to return to`
            : `release ${request.to} is not one of the kept releases: ${options.map((o) => o.id).join(", ") || "none"}`,
        );
      [spec, secrets, rollbackOf] = [target.spec, target.secrets, target.id];
      assertLimits(specOf(target)); // the server may have less memory now
      recheck(ref, specOf(target));
    } else if (request.kind === "return") {
      const site = movedTo(app);
      if (!site) throw new Refused(404, `${ref.app} was not moved from an old container`);
      checkHandOver(ref, site.domain);
      spec = canonical({ domain: site.domain, oldData: request.oldData });
    } else if (!current) throw new Refused(404, `${ref.app} does not exist`);
    if (request.kind === "release" || request.kind === "rollback") assertNamesFree(ref, JSON.parse(spec));
    if (request.kind !== "delete") {
      if (request.kind !== "return") databasesOf(ref, JSON.parse(spec));
      reserveDomains(appOwner(app), domainsOf(JSON.parse(spec)));
      db.query("INSERT OR IGNORE INTO apps VALUES (?,NULL)").run(app);
    }
    // Two versions never share a port, so a late route can never reach the wrong one.
    const { next } = db.query("SELECT coalesce(max(id),0)+1 AS next FROM ops").get() as { next: number };
    const kind = request.kind === "rollback" ? "release" : request.kind;
    const { lastInsertRowid } = db
      .query(
        "INSERT INTO ops(kind,key,digest,stack,stage,name,app,spec,secrets,rollback_of,previous,phase,port,client,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        kind,
        key,
        asked,
        ref.stack,
        ref.stage,
        ref.app,
        app,
        spec,
        secrets,
        rollbackOf,
        current?.id ?? null,
        kind === "delete" ? "deleting" : "accepted",
        20_000 + (next % 10_000),
        client,
        new Date().toISOString(),
      );
    return { op: getOp(Number(lastInsertRowid)), fresh: true };
  });
  if (fresh)
    track(op, { release, delete: remove, return: giveBack }[request.kind === "rollback" ? "release" : request.kind]);
  return view(op);
}

/** The same settings always give the same text, whatever order they were written in. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );

/** Never includes environment variables, public or secret. */
export const view = (op: Op): OpView => {
  const spec = specOf(op.kind === "delete" && op.previous ? getOp(op.previous) : op);
  return {
    id: op.id,
    kind: op.kind,
    app: { stack: op.stack, stage: op.stage, app: op.name },
    phase: op.phase,
    settled: isSettled(op),
    error: op.error,
    rollbackOf: op.rollback_of,
    domain: spec.domain,
    alsoAt: spec.alsoAt,
    redirectFrom: spec.redirectFrom,
    image: spec.image ?? "",
    client: op.client,
    at: op.at,
    ...(op.phase === "failed" && hasLog(op.id) ? { hasLogs: true as const } : {}),
    ...(op.kind === "site" ? { source: JSON.parse(op.spec).source } : {}),
  };
};

export async function waitFor(id: number, ms: number): Promise<OpView> {
  const op = getOp(id);
  if (!op) throw new Refused(404, `there is no release ${id}`);
  requireStage(op);
  await Promise.race([running.get(id), Bun.sleep(isSettled(op) && !running.has(id) ? 0 : ms)]);
  return view(getOp(id));
}

export function compare(ref: AppRef, spec?: AppSpec, domains?: string[]): Comparison {
  checkKinds(appOwner(idOf(ref)), spec ? domainsOf(spec) : (domains ?? []));
  const current = currentOf(idOf(ref));
  const live = current && view(current);
  if (!spec) return { live, same: false };
  assertSpec(spec);
  const { secrets, settings, envVersion } = materialize(ref, spec);
  return {
    live,
    envVersion,
    same: !!current && current.spec === canonical(settings) && current.secrets === canonical(secrets),
  };
}

export async function status(only?: AppRef): Promise<AppStatus[]> {
  const apps = only
    ? [idOf(only)]
    : (db.query("SELECT app FROM apps ORDER BY app").all() as { app: string }[]).map((r) => r.app);
  const all = await Promise.all(
    apps.map(async (app) => {
      const live = currentOf(app);
      if (!live) return undefined;
      const spec = specOf(live);
      const checks = domainsOf(spec).map(
        async (domain) => [domain, (await hasCertificate(domain)) ? "ready" : "pending"] as const,
      );
      const [c, results] = await Promise.all([inspect(live), Promise.all(checks)]);
      const certificates = Object.fromEntries(results);
      const oomKilled = !!live.oom_killed || c?.State.OOMKilled === true;
      return {
        live: view(live),
        running: c?.State.Running === true && !c.State.Restarting,
        oomKilled,
        certificate: spec.domain ? certificates[spec.domain] : undefined,
        certificates,
        kept: kept(app).map(view),
      };
    }),
  );
  return all.filter((s) => s !== undefined);
}

// ---------------------------------------------------------------- after a crash or a reboot

export async function recover() {
  const unfinished = db.query(`SELECT * FROM ops WHERE phase NOT IN ${SETTLED} ORDER BY id`).all() as Op[];
  log(`recovering ${unfinished.length} operation(s)`);
  for (const op of unfinished) {
    if (["site", "site-delete", "job", "job-delete"].includes(op.kind)) continue; // recovered separately
    if (op.kind === "delete") track(op, remove);
    else if (op.phase === "committed") track(op, op.kind === "return" ? finishReturn : forward);
    else {
      setPhase(op, "undoing", { error: op.error ?? "interrupted by a restart" });
      track(op, op.kind === "return" ? keepOurs : undo);
    }
  }
  // Containers that nothing refers to: left by a crash between two steps.
  const referenced = new Set(
    (
      db
        .query(
          `SELECT current AS id FROM apps WHERE current IS NOT NULL UNION SELECT id FROM ops WHERE phase NOT IN ${SETTLED} UNION SELECT previous FROM ops WHERE previous IS NOT NULL AND phase NOT IN ${SETTLED}`,
        )
        .all() as { id: number }[]
    ).map((r) => r.id),
  );
  for (const id of await ourContainers()) if (!referenced.has(id) && getOp(id)) await removeContainer(getOp(id));
  void sweepImages();
  for (const { app } of db.query("SELECT app FROM apps").all() as { app: string }[]) {
    // Releases of before this existed, and what a cleanup removed.
    void exclusive(app, () => holdImages([...toKeep(app)].map(getOp)));
    void bringUp(app);
  }
  void insist("routes", publishRoutes);
  setInterval(repairExternal, 15_000).unref();
}

// Docker can restart without hostd. A pruned external bridge needs its owner before Docker can start the app again.
const checking = new Set<string>();

function repairExternal() {
  const apps = db
    .query("SELECT ops.app FROM apps JOIN ops ON current=id WHERE json_array_length(spec,'$.externalNetworks')>0")
    .all() as { app: string }[];
  for (const { app } of apps) {
    if (checking.has(app)) continue;
    checking.add(app);
    void exclusive(app, async () => {
      const live = currentOf(app);
      if (!live || activeOp(app) || !specOf(live).externalNetworks?.length) return;
      await repairBridges(live, () => bringBack(live));
    })
      .catch(() => {})
      .finally(() => checking.delete(app));
  }
}

/** One app that cannot start must not hold up the others, nor the release that repairs it: the lock is free between tries. */
async function bringUp(app: string) {
  for (let wait = 1000; ; wait = Math.min(wait * 2, 60_000)) {
    try {
      return await exclusive(app, async () => {
        const live = currentOf(app);
        if (live && !activeOp(app)) await bringBack(live);
      });
    } catch (e) {
      log(`${app} cannot start: ${(e as Error).message}. Trying again.`);
    }
    await Bun.sleep(wait);
  }
}
