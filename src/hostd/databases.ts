import { randomBytes } from "node:crypto";
import { totalmem } from "node:os";
import type { DatabaseChange, DatabaseComparison, DatabaseRef, DatabaseStatus, HeldLease } from "../protocol.ts";
import { assertUnused, busy, find, inventory, openedBy, validName, type Row } from "./database-state.ts";
import { assertNoLostData, hasOldSetup, isCurrent, reconcile, size } from "./database-docker.ts";
import { resolveImage } from "./database-images.ts";
import { older, previous, series } from "./engines/versions.ts";
import { db, digest } from "./db.ts";
import { configure } from "./engines/index.ts";
import { step } from "./failpoints.ts";
import { requireStage, visible } from "./grants.ts";
import { underLease } from "./leases.ts";
import { assertFields, type Handler } from "./requests.ts";
import { checkOwner, freeIfEmpty } from "./stack-names.ts";
import { insist, log, Refused } from "./util.ts";

const running = new Map<string, Promise<void>>();

const failure = (e: unknown) =>
  e instanceof Refused
    ? e.message
    : "database operation failed. Check Docker and free space on the server, then try again";

interface Change {
  id: string;
  digest: string;
  done: number;
  error: string | null;
}

const change = (key: string) => db.query("SELECT * FROM database_changes WHERE key=?").get(key) as Change | null;

const get = (id: string) => db.query("SELECT * FROM databases WHERE id=?").get(id) as Row | null;

const reported = new Map<string, string | null>();

function situation(id: string, seen: Row) {
  const row = get(id) ?? seen;
  const opened = openedBy(row);
  return { ...row, opened: opened?.image, old: opened?.version, version: JSON.parse(row.spec).version as string };
}

/** One attempt at what is recorded, after the one that is busy. Answers whether it worked. A client may go away at any time. */
function start(id: string): Promise<boolean> {
  const before = running.get(id);
  const task = (async () => {
    await before;
    const row = get(id);
    const asked = db.query("SELECT key FROM database_changes WHERE id=? AND done=0").get(id) as { key: string } | null;
    let error: string | null = null;
    if (row)
      try {
        await reconcile(row, !!asked);
      } catch (e) {
        error = failure(e);
        const { state, initialized, image, opened, version, old } = situation(id, row);
        if (state === "active" && initialized)
          error +=
            image && opened !== image
              ? ` ${version} has not touched the files yet. Fix the cause and retry it, or deploy ${old} again.`
              : ` Check the logs of avps-db-${id}, fix the cause and retry ${version}. Never start an older image on these files. If necessary restore a backup from before the change.`;
        if (reported.get(id) !== error) log(`database ${row.stack}/${row.stage}/${row.name}: ${error}`);
      }
    reported.set(id, error);
    if (asked || row?.state === "deleting")
      await insist("recording the database change", () =>
        step("db-finish", () =>
          db
            .transaction(() => {
              if (!error && row?.state === "deleting") {
                db.query("DELETE FROM databases WHERE id=?").run(id);
                freeIfEmpty(row.stack, row.stage);
              }
              // Only the change that this attempt saw. The next one may be waiting already.
              if (asked) db.query("UPDATE database_changes SET done=1,error=? WHERE key=?").run(error, asked.key);
            })
            .immediate(),
        ),
      );
    return !error;
  })();
  const settled = task
    .then(
      () => {},
      () => {},
    )
    .finally(() => {
      if (running.get(id) === settled) running.delete(id);
    });
  running.set(id, settled);
  return task;
}

const pursued = new Set<string>();

/**
 * Keeps trying, as for apps: the registry may be away when the server starts. A deploy goes in between. Deleting for good is
 * tried once per start, since the answer to a failure there is up to the owner.
 */
async function pursue(id: string, wait = 0) {
  if (pursued.has(id)) return;
  pursued.add(id);
  try {
    for (; ; wait = Math.min(Math.max(wait * 2, 1000), 60_000)) {
      await Bun.sleep(wait);
      if ((await start(id)) || (get(id)?.state ?? "deleting") === "deleting") return;
    }
  } finally {
    pursued.delete(id);
  }
}

export function recoverDatabases() {
  for (const { id } of inventory()) void pursue(id);
}

function settings(plan: ReturnType<typeof configure>, row: Row | null, known: unknown) {
  if (known !== undefined && typeof known !== "boolean") throw new Refused(400, "invalid database request");
  if (known && !row)
    throw new Refused(
      409,
      "this database is missing from the server inventory. Restore it before deploying. A database cannot be renamed, also not with renamedFrom: go back to its old name",
    );
  const old = row && JSON.parse(row.spec);
  const opened = row && openedBy(row);
  if (row) {
    if (old.engine !== plan.engine || series(plan.engine, old.version) !== series(plan.engine, plan.settings.version))
      throw new Refused(409, "changing a database engine or major version needs a migration");
    if (opened && older(plan.settings.version, opened.version))
      throw new Refused(
        409,
        `refusing an older minor version. The files may already need ${opened.version}. Restore a backup to go back`,
      );
    if (opened && opened.version !== plan.settings.version && !row.initialized)
      throw new Refused(409, `finish the first start of ${opened.version} before changing version`);
    if (row.state === "deleting") throw new Refused(409, "this database is being permanently deleted");
  }
  if (plan.service && plan.service.memory > totalmem())
    throw new Refused(400, "the database asks for more memory than the server has");
  if (row && old.version === plan.settings.version) return row.image;
  return opened?.version === plan.settings.version ? opened.image : undefined;
}

async function compare(ref: DatabaseRef, input: unknown, known: unknown): Promise<DatabaseComparison> {
  const row = find(ref);
  // Alchemy still has this from a first deploy that never got here. Do not block the stage for it. A deploy refuses it.
  const { engine = "postgres", version } = (input ?? {}) as { engine?: keyof typeof previous; version?: unknown };
  const old = Object.hasOwn(previous, engine) && previous[engine];
  if (!row && !known && old && version === old.number)
    return {
      active: false,
      same: false,
      restart: false,
      warning: `A new database needs its full version as text, for example "${old.version}".`,
    };
  const plan = configure(input, row && (openedBy(row) ?? row));
  settings(plan, row, known);
  const active = row?.state === "active";
  const same = !!row && (await isCurrent(row)) && row.spec === plan.spec && !(await hasOldSetup(row));
  const others = row
    ? []
    : inventory()
        .filter((r) => r.stack === ref.stack && r.stage === ref.stage && r.state !== "deleting")
        .map((r) => r.name);
  return {
    active,
    same,
    warning: plan.warning,
    restart: active && !same && !!row.image,
    ...(others.length ? { others } : {}),
  };
}

async function status(row: Row): Promise<DatabaseStatus> {
  const { id, stack, stage, name, state } = row;
  const { engine, version } = JSON.parse(row.spec);
  const info = { id, stack, stage, name, state, engine, version, image: row.image };
  let bytes = null;
  if (!row.volume_ready && state === "active") return { ...info, bytes, error: reported.get(id) ?? "not ready" };
  try {
    bytes = await size(row);
    const error = state === "active" && !(await isCurrent(row)) ? (reported.get(id) ?? "not ready") : null;
    return { ...info, bytes, error };
  } catch (e) {
    return { ...info, bytes, error: failure(e) };
  }
}

function fields(data: unknown, allowed: string[]): asserts data is Record<string, unknown> {
  assertFields(data, allowed, "invalid database request");
}

function reference(value: unknown): DatabaseRef {
  fields(value, ["stack", "stage", "name"]);
  const { stack, stage, name } = value;
  if (!validName(stack) || !validName(stage) || !validName(name) || stack.includes("/") || stage.includes("/"))
    throw new Refused(
      400,
      "a database, its stack and its stage need a name with only letters, digits, spaces and . _ - @",
    );
  return { stack, stage, name };
}

type Action = "apply" | "keep" | "delete";

interface Request {
  key: string;
  ref: DatabaseRef;
  spec?: unknown;
  known?: unknown;
  id?: unknown;
  confirm?: unknown;
}

// Do not hold a SQLite transaction across a network request. Check the lease, key and current settings again
// immediately before recording the result. A concurrent retry shares the lookup.
const resolving = new Map<string, Promise<string>>();

async function accept(held: readonly HeldLease[], action: Action, request: Request) {
  const { key, ref, spec, id, confirm } = request;
  const { stack, stage, name } = ref;

  const record = (resolved?: string) =>
    underLease(held, stack, stage, () => {
      // A retry can serialize the same fields in a different order.
      const row = find(ref);
      const plan = action === "apply" ? configure(spec, row && (openedBy(row) ?? row)) : undefined;
      const asked = digest({ action, ref, spec: plan?.requestSpec, known: request.known, id, confirm });
      const previous = change(key);
      if (previous) {
        if (previous.digest !== asked)
          throw new Refused(409, "this database request was already used for something else");
        return;
      }
      if (row && busy(row.id)) throw new Refused(423, `database ${name} is still changing`);
      if (plan) {
        const pinned = settings(plan, row, request.known);
        if (plan.service && !pinned && !resolved) return { engine: plan.engine, tag: plan.service.tag };
        const image = pinned ?? resolved ?? null;
        if (row)
          db.query("UPDATE databases SET state='active',spec=?,image=? WHERE id=?").run(plan.spec, image, row.id);
        else
          db.query(
            "INSERT INTO databases(id,stack,stage,name,spec,image,password,state) VALUES (?,?,?,?,?,?,?,'active')",
          ).run(crypto.randomUUID(), stack, stage, name, plan.spec, image, randomBytes(32).toString("hex"));
      } else {
        if (!row) {
          if (action === "keep") return;
          throw new Refused(404, "there is no such database");
        }
        if (action === "delete") {
          if (confirm !== name || id !== row.id)
            throw new Refused(409, "the database name or identity did not match. Nothing was deleted");
          if (row.state === "active")
            throw new Refused(409, "remove the database from your stack before deleting its data");
        } else if (row.state === "deleting") throw new Refused(409, "this database is being permanently deleted");
        assertUnused(ref, action === "delete");
        db.query("UPDATE databases SET state=? WHERE id=?").run(action === "delete" ? "deleting" : "kept", row.id);
      }
      const desired = find(ref)!;
      db.query("INSERT INTO database_changes(key,digest,id,stack,stage) VALUES (?,?,?,?,?)").run(
        key,
        asked,
        desired.id,
        stack,
        stage,
      );
      return desired;
    });

  const result = record();
  if (!result || !("tag" in result)) return result;
  const { engine, tag } = result;
  const lookup = `${key}/${engine}:${tag}`;
  if (!resolving.has(lookup))
    resolving.set(
      lookup,
      resolveImage(engine, tag).finally(() => resolving.delete(lookup)),
    );
  const saved = record(await resolving.get(lookup)!);
  if (saved && "tag" in saved) throw new Error("missing image digest");
  return saved;
}

async function apply(held: readonly HeldLease[], action: Action, request: Request): Promise<DatabaseChange> {
  if (action === "apply" && !find(request.ref)) await assertNoLostData(request.ref);
  const row = await step("db-accept", () => accept(held, action, request));
  if (row)
    void start(row.id).then((worked) => {
      if (!worked && get(row.id)?.state === "active") void pursue(row.id, 5000);
    });
  const op = change(request.key);
  if (!op) return { done: true, error: null }; // already gone
  if (!op.done) await Promise.race([running.get(op.id), Bun.sleep(3000)]);
  const { done, error } = change(request.key)!;
  return { done: !!done, error };
}

export const databases: Handler = async ({ method, path, body, held, project }) => {
  if (method === "GET" && path === "/databases/list")
    return Response.json(await Promise.all(inventory().filter(visible()).map(status)));
  if (method !== "POST") throw new Refused(404, "unknown database request");
  if (body?.ref) requireStage(body.ref);
  if (path === "/databases/compare") {
    fields(body, ["ref", "spec", "known"]);
    const ref = reference(body.ref);
    checkOwner(ref.stack, ref.stage, project);
    return Response.json(await compare(ref, body.spec, body.known));
  }
  const action = path.slice("/databases/".length);
  if (action !== "apply" && action !== "keep" && action !== "delete")
    throw new Refused(404, "unknown database request");
  fields(body, [
    "ref",
    "key",
    ...(action === "apply" ? ["spec", "known"] : action === "delete" ? ["id", "confirm"] : []),
  ]);
  if (typeof body.key !== "string" || !/^[\w-]{1,100}$/.test(body.key))
    throw new Refused(400, "a database request needs a key");
  return Response.json(await apply(held, action, { ...body, key: body.key, ref: reference(body.ref) }));
};
