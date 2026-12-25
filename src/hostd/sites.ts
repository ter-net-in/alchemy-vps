// Static sites share the app journal, leases, status and route queue. They own no Docker objects.
import type { AppRef, AppStatus, SiteFile, SiteSpec } from "../protocol.ts";
import { sitePath } from "../site-files.ts";
import { adapt } from "./caddy.ts";
import { activeOp, db, digest, getOp, setPhase, SETTLED, type Op } from "./db.ts";
import { assertDomain, checkDomains, keepDomains, reserveDomains, type DomainOwner } from "./domains.ts";
import { step } from "./failpoints.ts";
import { underLease } from "./leases.ts";
import { uploadId } from "./grants.ts";
import { checkAccepting, idOf, track, view } from "./releases.ts";
import type { Asked, Handler } from "./requests.ts";
import { assertDomainFree, hasCertificate, publishRoutes } from "./routes.ts";
import {
  changes,
  checkArchive,
  checkManifest,
  complete,
  fields,
  pointLink,
  prepare,
  present,
  prune,
  root,
  validHash,
  type Archive,
} from "./site-files.ts";
import { currentOf, keep, kept, liveSites, route, specOf } from "./site-routes.ts";
import { checkOwner } from "./stack-names.ts";
import { insist, Refused } from "./util.ts";

const owner = (app: string): DomainOwner => ({ kind: "site", id: app });

const keepLiveDomain = (app: string, live: Op | null) => keepDomains(owner(app), live ? [specOf(live).domain] : []);

async function deploy(op: Op, plan?: ReturnType<typeof changes>, archive?: Archive) {
  try {
    await step("site-check", async () => {
      await assertDomainFree(specOf(op).domain);
      await adapt(route(op)); // reject unsupported Caddy settings before the commit
    });
    await step("site-files", () => prepare(op, currentOf(op.app), plan, archive));
    await step("site-commit", () =>
      db
        .transaction(() => {
          db.query("UPDATE static_sites SET current=? WHERE app=?").run(op.id, op.app);
          setPhase(op, "committed");
        })
        .immediate(),
    );
  } catch (e) {
    if (getOp(op.id).phase !== "committed") return undo(op, (e as Error).message);
  }
  await finish(op);
}

const undo = (op: Op, error: string) =>
  insist(`undoing static release ${op.id}`, () =>
    step("site-undo", async () => {
      const live = currentOf(op.app);
      await prune(op.app, keep(live));
      db.transaction(() => {
        keepLiveDomain(op.app, live);
        if (!live) db.query("DELETE FROM static_sites WHERE app=?").run(op.app);
        setPhase(op, "failed", { error });
      }).immediate();
    }),
  );

/** Do not remove files or free the old domain while Caddy may still serve that version. */
const finish = (op: Op) =>
  insist(`finishing static release ${op.id}`, async () => {
    const live = currentOf(op.app);
    await step("site-open", () => {
      if (live) pointLink(op.app, live); // before Caddy shows the new pages
      return publishRoutes();
    });
    await step("site-clean", () => {
      if (!live) pointLink(op.app, null);
      return prune(op.app, keep(live));
    });
    await step("site-finish", () =>
      db
        .transaction(() => {
          keepLiveDomain(op.app, live);
          if (!live) db.query("DELETE FROM static_sites WHERE app=?").run(op.app);
          setPhase(op, live ? "succeeded" : "deleted");
        })
        .immediate(),
    );
  });

export function recover() {
  const pending = db
    .query(`SELECT * FROM ops WHERE kind IN ('site','site-delete') AND phase NOT IN ${SETTLED}`)
    .all() as Op[];
  for (const op of pending)
    track(op, () => (op.phase === "committed" ? finish(op) : undo(op, "interrupted by a restart")));
}

function settings(spec: SiteSpec) {
  fields(spec, ["domain", "source", "spa", "notFound"]);
  const { domain, source, spa, notFound } = spec;
  assertDomain(domain);
  if (!validHash(source)) throw new Refused(400, "invalid static site hash");
  if (spa !== undefined && typeof spa !== "boolean") throw new Refused(400, "spa must be true or false");
  if (notFound !== undefined && !sitePath(notFound))
    throw new Refused(400, "notFound must be a file inside the static site");
  return JSON.stringify({ domain, source, spa, notFound });
}

function compare(app: string, spec?: SiteSpec, files?: SiteFile[]) {
  const live = currentOf(app);
  const wanted = spec === undefined ? undefined : settings(spec);
  if (spec) checkDomains(owner(app), [spec.domain]);
  if (files !== undefined && !spec) throw new Refused(400, "the static site settings are missing");
  const needed =
    files === undefined ? undefined : changes(live, checkManifest(spec!, files)).changed.map((f) => f.path);
  return { live: live && view(live), same: !!live && live.spec === wanted && complete(live), needed };
}

function accept({ body, held, client, path }: Asked, ref: AppRef) {
  checkAccepting();
  const { key, to } = body;
  if (typeof key !== "string" || !/^[\w.-]{1,128}$/.test(key)) throw new Refused(400, "a request key is needed");
  if (to !== undefined && (!Number.isSafeInteger(to) || to < 1)) throw new Refused(400, "to must be a release number");
  const app = idOf(ref);
  const asked = digest([path, body]);
  const { op, start } = underLease(held, ref.stack, ref.stage, () => {
    const seen = db.query("SELECT * FROM ops WHERE key=?").get(key) as Op | null;
    if (seen) {
      if (seen.digest !== asked) throw new Refused(409, "this request was already used for something else");
      return { op: seen };
    }
    if (activeOp(app)) throw new Refused(423, `${ref.app} is still busy with another release`);
    const live = currentOf(app);
    let spec: string, plan: ReturnType<typeof changes> | undefined, target: Op | undefined;
    const deleting = path === "/sites/delete";
    if (path === "/sites/release") {
      spec = settings(body.spec);
      const manifest = checkManifest(body.spec, body.files);
      if (live && live.spec === spec && complete(live)) return { op: live };
      plan = changes(live, manifest);
      if (body.upload !== undefined) body.upload = uploadId(ref, body.upload);
      checkArchive(plan, body);
    } else {
      if (!live) throw new Refused(404, `${ref.app} does not exist`);
      spec = live.spec;
      if (!deleting) {
        const options = kept(live);
        target = options.find((op) => (to === undefined ? op.id < root(live) : op.id === to));
        if (!target)
          throw new Refused(
            404,
            to === undefined
              ? `${ref.app} has no earlier release to return to`
              : `release ${to} is not one of the kept releases`,
          );
        spec = target.spec;
      }
    }
    if (!deleting) {
      reserveDomains(owner(app), [JSON.parse(spec).domain]);
      db.query("INSERT OR IGNORE INTO static_sites VALUES (?,NULL)").run(app);
    } else db.query("UPDATE static_sites SET current=NULL WHERE app=?").run(app);
    const { lastInsertRowid } = db
      .query(
        "INSERT INTO ops(kind,key,digest,stack,stage,name,app,spec,rollback_of,previous,phase,port,client,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,?)",
      )
      .run(
        deleting ? "site-delete" : "site",
        key,
        asked,
        ref.stack,
        ref.stage,
        ref.app,
        app,
        spec,
        target?.id ?? null,
        live?.id ?? null,
        deleting ? "committed" : "accepted",
        client,
        new Date().toISOString(),
      );
    const op = getOp(Number(lastInsertRowid));
    if (plan)
      db.query("INSERT INTO site_files(id,folder,files) VALUES (?,?,?)").run(
        op.id,
        crypto.randomUUID(),
        JSON.stringify(plan.files),
      );
    return { op, start: () => (deleting ? finish(op) : deploy(op, plan, body)) };
  });
  if (start) track(op, start);
  return view(op);
}

const requests: Record<string, string[]> = {
  "/sites/compare": ["ref", "spec", "files"],
  "/sites/release": ["ref", "key", "spec", "files", "upload", "sha256"],
  "/sites/rollback": ["ref", "key", "to"],
  "/sites/delete": ["ref", "key"],
};

export const handle: Handler = (request) => {
  const { method, path, body } = request;
  if (method !== "POST" || !requests[path]) throw new Refused(404, "unknown static site request");
  fields(body, requests[path]);
  const ref = body.ref as AppRef;
  fields(ref, ["stack", "stage", "app"]);
  if (
    [ref.stack, ref.stage, ref.app].some(
      (s) => typeof s !== "string" || !s || s.length > 200 || /[\0-\x1f\x7f-\x9f\p{Cs}]/u.test(s),
    )
  )
    throw new Refused(400, "stack, stage and site must be ordinary names");
  if (path !== "/sites/compare") return Response.json(accept(request, ref));
  checkOwner(ref.stack, ref.stage, request.project);
  return Response.json(compare(idOf(ref), body.spec, body.files));
};

export async function status(only?: AppRef): Promise<AppStatus[]> {
  const sites = only ? [currentOf(idOf(only))] : liveSites();
  return Promise.all(
    sites
      .filter((op) => op !== null)
      .map(async (op) => ({
        live: view(op),
        running: present(op),
        certificate: (await hasCertificate(specOf(op).domain)) ? ("ready" as const) : ("pending" as const),
        kept: kept(op).map(view),
      })),
  );
}
