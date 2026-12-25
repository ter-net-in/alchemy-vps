// Test app: every answer names the app and its version. Data lives in SQLite on /data.
// It migrates its own database when it starts.
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

const app = process.env.APP!;
const version = process.env.VERSION!;
const behavior = process.env.BEHAVIOR!; // good | slow-start | unhealthy | crash | migrate-then-unhealthy | migrate-then-crash
const schema = Number(process.env.SCHEMA);
const headers = { "x-app": app, "x-version": version };
if (behavior === "crash") process.exit(1);

let db: Database | undefined;
let table = "";
if (existsSync("/data")) {
  db = new Database("/data/app.sqlite", { create: true });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS meta(schema INTEGER)");
  let current = (db.query("SELECT schema FROM meta").get() as { schema: number } | null)?.schema;
  if (current === undefined) {
    db.exec(`CREATE TABLE rows_v1(id TEXT PRIMARY KEY, version TEXT); INSERT INTO meta VALUES (1)`);
    current = 1;
  }
  if (current > schema) {
    console.error(`database has schema ${current}, this version only knows ${schema}`);
    process.exit(3);
  }
  if (current < schema) {
    // Not backwards compatible on purpose: the old version cannot read the result.
    db.exec(`BEGIN; ALTER TABLE rows_v${current} RENAME TO rows_v${schema}; UPDATE meta SET schema=${schema}; COMMIT`);
  }
  table = `rows_v${schema}`;
  if (behavior.startsWith("migrate-then")) db.exec(`INSERT INTO ${table} VALUES ('written-by-failed-${version}', '${version}')`);
}
if (behavior === "migrate-then-crash") process.exit(1);

const server = Bun.serve({
  port: 3000,
  idleTimeout: 60,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      const starting = behavior === "slow-start" && performance.now() < 2500;
      return new Response("", { status: behavior.endsWith("unhealthy") || starting ? 500 : 200, headers });
    }
    if (url.pathname === "/slow") {
      await Bun.sleep(Number(url.searchParams.get("ms")));
      return Response.json({ app, version }, { headers });
    }
    if (url.pathname === "/rows" && db) {
      if (request.method === "POST") {
        db.query(`INSERT INTO ${table} VALUES (?, ?)`).run(url.searchParams.get("id")!, version);
        return Response.json({ ok: true }, { status: 201, headers });
      }
      const rows = db.query(`SELECT id FROM ${table}`).all() as { id: string }[];
      return Response.json({ schema, rows: rows.map((r) => r.id) }, { headers });
    }
    return Response.json({ app, version }, { headers });
  },
});
process.on("SIGTERM", async () => {
  await server.stop();
  db?.close();
  process.exit(0);
});
