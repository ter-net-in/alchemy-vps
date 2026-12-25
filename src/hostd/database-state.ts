import type { ContainerSpec, DatabaseRef, DatabaseStatus } from "../protocol.ts";
import { db, SETTLED, type Op } from "./db.ts";
import { configure } from "./engines/index.ts";
import { Refused } from "./util.ts";

export interface Row extends DatabaseRef {
  id: string;
  state: DatabaseStatus["state"];
  spec: string;
  image: string | null;
  password: string;
  volume_ready: number;
  initialized: number;
  opened: string | null;
}

/** The settings and image that last had the files open. Until the new server gets them, going back to these is safe. */
export function openedBy(row: Row) {
  if (!row.opened) return;
  const { spec, image } = JSON.parse(row.opened) as { spec: string; image: string };
  return { spec, image, version: JSON.parse(spec).version as string };
}

export const find = ({ stack, stage, name }: DatabaseRef) =>
  db.query("SELECT * FROM databases WHERE stack=? AND stage=? AND name=?").get(stack, stage, name) as Row | null;

export const inventory = () => db.query("SELECT * FROM databases ORDER BY stack,stage,name").all() as Row[];

export const busy = (id: string) => !!db.query("SELECT 1 FROM database_changes WHERE id=? AND done=0").get(id);

export const dockerName = (row: Row) => `avps-db-${row.id}`;

export const volumeName = (row: Row) => `${dockerName(row)}-data`;

export const networkName = (row: Row) => `${dockerName(row)}-net`;

// Alchemy separates namespace components of a full name with a slash.
export const validName = (s: unknown): s is string =>
  typeof s === "string" && s.length <= 200 && /^\w([\w.@ -]*[\w.@-])?(\/\w([\w.@ -]*[\w.@-])?)*$/.test(s);

export function assertDatabaseSettings({ databases, env, secrets }: ContainerSpec) {
  if (databases === undefined) return;
  if (!databases || typeof databases !== "object" || Array.isArray(databases))
    throw new Refused(400, "databases must map environment variables to database names");
  for (const [key, name] of Object.entries(databases)) {
    if (!/^[A-Za-z_]\w{0,254}$/.test(key) || key === "__proto__" || !validName(name))
      throw new Refused(400, "expected a variable such as DATABASE_URL and a database name");
    if (Object.hasOwn(env, key) || Object.hasOwn(secrets, key)) throw new Refused(400, `"${key}" is set twice`);
  }
}

/** Checked in the release transaction, also on rollback. A request never supplies another stack or stage here. */
export function databasesOf(
  { stack, stage }: Pick<DatabaseRef, "stack" | "stage">,
  spec: Pick<ContainerSpec, "databases">,
) {
  return Object.entries(spec.databases ?? {}).map(([key, name]) => {
    const row = find({ stack, stage, name });
    if (!row || row.state !== "active" || !row.initialized)
      throw new Refused(409, `database ${name} is not active in this stack and stage. Deploy the database first`);
    if (busy(row.id)) throw new Refused(423, `database ${name} is still changing`);
    return { key, row };
  });
}

/** An in-flight release can still need either version. Permanent erasure also protects every possible rollback. */
export function assertUnused(ref: DatabaseRef, erase: boolean) {
  const use = db
    .query(
      `SELECT o.name FROM ops o, json_each(o.spec,'$.databases') d
    WHERE o.stack=? AND o.stage=? AND o.kind IN ('release','job') AND d.value=? AND (
      o.id IN (SELECT current FROM apps) OR o.id IN (SELECT current FROM jobs)
      OR o.id IN (SELECT op FROM job_runs WHERE phase!='done') OR o.phase NOT IN ${SETTLED}
      OR o.id IN (SELECT previous FROM ops WHERE phase NOT IN ${SETTLED})
      OR (? AND o.secrets IS NOT NULL)) LIMIT 1`,
    )
    .get(ref.stack, ref.stage, ref.name, Number(erase)) as { name: string } | null;
  if (use)
    throw new Refused(
      409,
      `database ${ref.name} is still used by ${use.name}${erase ? " or one of its kept releases" : ""}`,
    );
}

export function databaseBindings(op: Op, spec: Omit<ContainerSpec, "secrets">) {
  const env: Record<string, string> = {};
  const mounts = new Map<
    string,
    { Type: string; Source: string; Target: string; VolumeOptions: { NoCopy: boolean } }
  >();
  for (const { key, row } of databasesOf(op, spec)) {
    const { value, mount } = configure(JSON.parse(row.spec), row).bind(dockerName(row), row.password);
    env[key] = value;
    if (mount)
      mounts.set(row.id, { Type: "volume", Source: volumeName(row), Target: mount, VolumeOptions: { NoCopy: true } });
  }
  return { env, mounts: [...mounts.values()] };
}
