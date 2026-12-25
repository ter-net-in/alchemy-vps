import { Database } from "bun:sqlite";
import { rmSync } from "node:fs";
import type { OpView } from "../protocol.ts";
import { previous } from "./engines/versions.ts";
import { ROOT } from "./config.ts";

export type Phase =
  | "accepted"
  | "created"
  | "maintenance"
  | "old-stopped"
  | "snapshotted"
  | "starting" // before the commit
  | "undoing"
  | "failed"
  | "committed"
  | "succeeded"
  | "deleting"
  | "deleted";

export interface Op {
  id: number;
  kind: OpView["kind"];
  key: string;
  digest: string;
  stack: string;
  stage: string;
  name: string;
  app: string;
  spec: string;
  secrets: string | null;
  rollback_of: number | null;
  previous: number | null;
  phase: Phase;
  port: number;
  old_touched: number;
  snapshot: string | null;
  restored: number;
  error: string | null;
  client: string;
  at: string;
  oom_killed: number;
  /** While a release gets its name on shared networks: the addresses it had, as JSON. */
  addresses: string | null;
  /** Only on the copy used for a particular job container. */
  run?: number;
}

export const SETTLED = "('failed','succeeded','deleted')";

export const isSettled = (op: Op) => op.phase === "failed" || op.phase === "succeeded" || op.phase === "deleted";

export const db = new Database(`${ROOT}/hostd.sqlite`, { create: true, strict: true });
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");

/** The tables of the first versions, by number. This list is closed: new changes go in `changes` below. */
const migrations = [
  `
  CREATE TABLE meta(name TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO meta VALUES ('request-key', hex(randomblob(32)));

  CREATE TABLE state(stack TEXT, stage TEXT, fqn TEXT, value TEXT NOT NULL, PRIMARY KEY(stack,stage,fqn));
  CREATE TABLE outputs(stack TEXT, stage TEXT, value TEXT NOT NULL, PRIMARY KEY(stack,stage));
  -- AUTOINCREMENT: a number is never used twice, also after its row is gone.
  CREATE TABLE leases(
    number INTEGER PRIMARY KEY AUTOINCREMENT, stack TEXT NOT NULL, stage TEXT NOT NULL,
    token TEXT NOT NULL, client TEXT NOT NULL, expires INTEGER NOT NULL, UNIQUE(stack,stage));

  -- One row per release or deletion. \`phase\` is the journal that decides what happens after a crash.
  CREATE TABLE ops(
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key TEXT UNIQUE NOT NULL, digest TEXT NOT NULL,
    stack TEXT NOT NULL, stage TEXT NOT NULL, name TEXT NOT NULL, app TEXT NOT NULL,
    spec TEXT NOT NULL, secrets TEXT, rollback_of INTEGER, previous INTEGER,
    phase TEXT NOT NULL, port INTEGER NOT NULL, old_touched INTEGER NOT NULL DEFAULT 0, snapshot TEXT,
    restored INTEGER NOT NULL DEFAULT 0, error TEXT, client TEXT NOT NULL, at TEXT NOT NULL);
  CREATE UNIQUE INDEX one_active_op ON ops(app) WHERE phase NOT IN ${SETTLED};
  CREATE INDEX ops_by_app ON ops(app, id);
  -- \`current\` is the version that is live. Changing it is the commit.
  CREATE TABLE apps(app TEXT PRIMARY KEY, current INTEGER REFERENCES ops(id));
  CREATE TABLE domains(domain TEXT PRIMARY KEY, app TEXT NOT NULL);
  -- Outlives its app: this is the inventory of kept data.
  CREATE TABLE volumes(docker_name TEXT PRIMARY KEY, app TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL, created_by INTEGER NOT NULL, UNIQUE(app,name));
  `,
  `
  -- Handwritten sites that were handed to us. \`block\` is their text in the owner's Caddyfile, \`old\` their container.
  CREATE TABLE takeovers(
    domain TEXT PRIMARY KEY, file TEXT NOT NULL, block TEXT NOT NULL, port INTEGER NOT NULL, leave TEXT NOT NULL,
    state TEXT NOT NULL, app TEXT, old TEXT);
  `,
];

/**
 * Changes to the database, by name. Each runs once, in this order, so parts that are built side by side do not fight over
 * a number. Never edit one that was released: add another.
 */
const changes: Record<string, string> = {
  "stack-names": `
    CREATE TABLE stack_owners(
      stack TEXT NOT NULL, stage TEXT NOT NULL, project TEXT NOT NULL, since TEXT NOT NULL, registration INTEGER NOT NULL,
      PRIMARY KEY(stack,stage));
    ALTER TABLE leases ADD COLUMN project TEXT;
  `,
  "failed-logs": `
    CREATE TABLE failed_logs(op INTEGER PRIMARY KEY REFERENCES ops(id), app TEXT NOT NULL,
      lines TEXT NOT NULL CHECK(length(CAST(lines AS BLOB)) <= 262144));
    CREATE INDEX failed_logs_by_app ON failed_logs(app, op);
  `,
  "static-sites": `
    CREATE TABLE static_sites(app TEXT PRIMARY KEY, current INTEGER REFERENCES ops(id));
    CREATE TABLE site_files(id INTEGER PRIMARY KEY REFERENCES ops(id), folder TEXT UNIQUE NOT NULL, inode INTEGER, files TEXT NOT NULL);
  `,
  databases: `
    CREATE TABLE databases(
      id TEXT PRIMARY KEY, stack TEXT NOT NULL, stage TEXT NOT NULL, name TEXT NOT NULL,
      spec TEXT NOT NULL, image TEXT, password TEXT NOT NULL, state TEXT NOT NULL,
      volume_ready INTEGER NOT NULL DEFAULT 0, initialized INTEGER NOT NULL DEFAULT 0,
      UNIQUE(stack,stage,name));
    CREATE TABLE database_changes(
      key TEXT PRIMARY KEY, digest TEXT NOT NULL, id TEXT NOT NULL, stack TEXT NOT NULL, stage TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0, error TEXT);
    CREATE UNIQUE INDEX changing_database ON database_changes(id) WHERE done=0;
  `,
  // `opened` is what last had the files open, as JSON. A change of version is only wanted until the new server gets them.
  "database-versions":
    Object.values(previous)
      .map(
        ({ number, version, image }) => `
    UPDATE databases SET spec=json_set(spec,'$.version','${version}')
    WHERE image='${image}' AND json_extract(spec,'$.version')=${number};
  `,
      )
      .join("") +
    `
    ALTER TABLE databases ADD COLUMN opened TEXT;
    UPDATE databases SET opened=json_object('spec',spec,'image',image) WHERE volume_ready=1 AND image IS NOT NULL;
  `,
  "app-memory":
    "ALTER TABLE ops ADD COLUMN oom_killed INTEGER NOT NULL DEFAULT 0; ALTER TABLE ops ADD COLUMN addresses TEXT;",
  jobs: `
    ALTER TABLE volumes ADD COLUMN copied INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE jobs(app TEXT PRIMARY KEY, current INTEGER REFERENCES ops(id), next INTEGER, planned INTEGER, stop_at INTEGER, stop_boot TEXT);
    CREATE INDEX jobs_due ON jobs(next);
    CREATE TABLE job_images(op INTEGER PRIMARY KEY REFERENCES ops(id), image TEXT);
    CREATE TABLE job_runs(
      id INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, op INTEGER NOT NULL REFERENCES ops(id), key TEXT,
      start INTEGER NOT NULL, since INTEGER, boot TEXT, daemon TEXT, container TEXT,
      phase TEXT NOT NULL, result TEXT, duration INTEGER, code INTEGER,
      lines TEXT CHECK(length(CAST(lines AS BLOB)) <= 262144));
    CREATE UNIQUE INDEX busy_job ON job_runs(app) WHERE phase!='done';
    CREATE INDEX recent_runs ON job_runs(app,id);
    CREATE TABLE job_containers(run INTEGER PRIMARY KEY, op INTEGER NOT NULL REFERENCES ops(id));
    CREATE TABLE job_requests(key TEXT PRIMARY KEY, app TEXT NOT NULL, run INTEGER UNIQUE NOT NULL, lease INTEGER NOT NULL, result TEXT);
    CREATE INDEX pending_runs ON job_runs(id) WHERE phase!='done';
  `,
};

const { user_version } = db.query("PRAGMA user_version").get() as { user_version: number };
if (user_version > migrations.length) throw new Error("this database was written by a newer hostd");

if (user_version > 0 && user_version < migrations.length) {
  rmSync(`${ROOT}/before-v${migrations.length}.sqlite`, { force: true });
  db.query("VACUUM INTO ?").run(`${ROOT}/before-v${migrations.length}.sqlite`);
}

for (let v = user_version; v < migrations.length; v++)
  db.transaction(() => {
    db.exec(migrations[v]!);
    db.exec(`PRAGMA user_version=${v + 1}`);
  }).immediate();

db.exec("CREATE TABLE IF NOT EXISTS changes(name TEXT PRIMARY KEY, at TEXT NOT NULL)");
const made = new Set((db.query("SELECT name FROM changes").all() as { name: string }[]).map((c) => c.name));

for (const name of made)
  if (!(name in changes)) throw new Error(`this database was written by a newer hostd (${name})`);

const missing = Object.keys(changes).filter((name) => !made.has(name));

if (missing.length && user_version > 0) {
  const copy = `${ROOT}/before-${missing[0]}.sqlite`;
  rmSync(copy, { force: true });
  db.query("VACUUM INTO ?").run(copy);
}

for (const name of missing)
  db.transaction(() => {
    db.exec(changes[name]!);
    db.query("INSERT INTO changes VALUES (?,?)").run(name, new Date().toISOString());
  }).immediate();

const requestKey = (db.query("SELECT value FROM meta WHERE name='request-key'").get() as { value: string }).value;

/** Recognises a repeated request. Keyed, because the request can hold secrets. */
export const digest = (request: unknown) =>
  new Bun.CryptoHasher("sha256", requestKey).update(JSON.stringify(request)).digest("hex");

export const getOp = (id: number) => db.query("SELECT * FROM ops WHERE id=?").get(id) as Op;

export const activeOp = (app: string) =>
  db.query(`SELECT * FROM ops WHERE app=? AND phase NOT IN ${SETTLED}`).get(app) as Op | null;

export const currentOf = (app: string) =>
  db.query("SELECT ops.* FROM apps JOIN ops ON ops.id=apps.current WHERE apps.app=?").get(app) as Op | null;

export const setPhase = (op: Op, phase: Phase, extra: Partial<Op> = {}) => {
  const values = { phase, ...extra } as Record<string, string | number | null>;
  db.query(
    `UPDATE ops SET ${Object.keys(values)
      .map((k) => `${k}=?`)
      .join(",")} WHERE id=?`,
  ).run(...Object.values(values), op.id);
};
