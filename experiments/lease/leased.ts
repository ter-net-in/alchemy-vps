// Experiment 1b: the smallest state store with leases, plus server-owned releases.
// Throwaway code. It listens on TCP inside a private VM network; the real hostd uses a Unix socket.
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, existsSync } from "node:fs";

const ROOT = process.env.ROOT ?? "/var/lib/leased";
const TTL = Number(process.env.TTL ?? 6000);
const RELEASE_MS = Number(process.env.RELEASE_MS ?? 1500);
const TOKEN = "test-token"; // test VM only
mkdirSync(ROOT, { recursive: true });
const SERVER_ID = existsSync(`${ROOT}/server-id`) ? readFileSync(`${ROOT}/server-id`, "utf8").trim() : "vps_test1";

const db = new Database(`${ROOT}/leased.sqlite`, { create: true, strict: true });
db.exec(`
  PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
  CREATE TABLE IF NOT EXISTS state(stack TEXT, stage TEXT, fqn TEXT, value TEXT NOT NULL, PRIMARY KEY(stack,stage,fqn));
  CREATE TABLE IF NOT EXISTS outputs(stack TEXT, stage TEXT, value TEXT NOT NULL, PRIMARY KEY(stack,stage));
  -- AUTOINCREMENT: a lease number is never used twice, also after its row is gone.
  CREATE TABLE IF NOT EXISTS leases(number INTEGER PRIMARY KEY AUTOINCREMENT, stack TEXT, stage TEXT, token TEXT NOT NULL, client TEXT, expires INTEGER NOT NULL, UNIQUE(stack,stage));
  CREATE TABLE IF NOT EXISTS releases(id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, stack TEXT, stage TEXT, app TEXT, version TEXT, lease INTEGER, done INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS live(stack TEXT, stage TEXT, app TEXT, version TEXT, release INTEGER, PRIMARY KEY(stack,stage,app));
  CREATE TABLE IF NOT EXISTS requests(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, client TEXT, method TEXT, path TEXT, status INTEGER);
`);

/**
 * Leases count time since the machine started, not the wall clock. A corrected clock must not end a lease early, or
 * keep a dead client's lease for hours. After a reboot that count starts again, so each lease gets one more full term.
 */
const upMs = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000 - performance.now();
const now = () => Math.round(upMs + performance.now());
const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
db.exec("CREATE TABLE IF NOT EXISTS boot(id TEXT)");
if ((db.query("SELECT id FROM boot").get() as { id: string } | null)?.id !== boot)
  db.transaction(() => {
    db.query("UPDATE leases SET expires=?").run(now() + TTL);
    db.exec("DELETE FROM boot");
    db.query("INSERT INTO boot VALUES (?)").run(boot);
  }).immediate();

class Refused extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
type Held = { number: number; token: string };
type Lease = Held & { stack: string; stage: string; client: string; expires: number };

const leaseOf = (stack: string, stage: string) => db.query("SELECT * FROM leases WHERE stack=? AND stage=?").get(stack, stage) as Lease | null;
const unsettled = (stack: string, stage: string) => db.query("SELECT id FROM releases WHERE stack=? AND stage=? AND done=0").get(stack, stage) as { id: number } | null;

/** The check and the change happen in one transaction, so a lease cannot end in between. */
const underLease = <T>(held: Held[], stack: string, stage: string, change: () => T): T =>
  db.transaction(() => {
    const lease = leaseOf(stack, stage);
    if (!lease || lease.expires <= now() || !held.some((h) => h.number === lease.number && h.token === lease.token))
      throw new Refused(409, `you do not hold the lease for ${stack}/${stage}`);
    return change();
  }).immediate();

const acquire = (stack: string, stage: string, client: string) =>
  db.transaction(() => {
    const lease = leaseOf(stack, stage);
    if (lease && lease.expires > now()) throw new Refused(409, `another deploy (${lease.client}) holds ${stack}/${stage}`);
    // A release that was accepted belongs to the server. Finish it before anyone plans from this state.
    if (unsettled(stack, stage)) throw new Refused(423, `a release of ${stack}/${stage} is still finishing`);
    db.query("DELETE FROM leases WHERE stack=? AND stage=?").run(stack, stage);
    const token = crypto.randomUUID();
    const { lastInsertRowid } = db.query("INSERT INTO leases(stack,stage,token,client,expires) VALUES (?,?,?,?,?)").run(stack, stage, token, client, now() + TTL);
    return { number: Number(lastInsertRowid), token, ttl: TTL };
  }).immediate();

const renew = (held: Held) => {
  const { changes } = db.query("UPDATE leases SET expires=? WHERE number=? AND token=? AND expires>?").run(now() + TTL, held.number, held.token, now());
  if (!changes) throw new Refused(409, "this lease has ended");
};

// ---- releases: accepted once, then finished by the server whatever happens to the client
const working = new Map<number, Promise<void>>();
let failpoint: string | undefined;
function work(id: number) {
  const p = (async () => {
    const { version } = db.query("SELECT version FROM releases WHERE id=?").get(id) as { version: string };
    await Bun.sleep(version.startsWith("slow") ? 9000 : RELEASE_MS);
    if (failpoint === "die-during-release") process.kill(process.pid, "SIGKILL");
    db.transaction(() => {
      const r = db.query("SELECT * FROM releases WHERE id=?").get(id) as any;
      db.query("INSERT OR REPLACE INTO live VALUES (?,?,?,?,?)").run(r.stack, r.stage, r.app, r.version, id);
      db.query("UPDATE releases SET done=? WHERE id=?").run(Date.now(), id); // when it settled; 0 means not yet
    }).immediate();
    if (failpoint === "die-before-answer") process.kill(process.pid, "SIGKILL");
  })().finally(() => working.delete(id));
  working.set(id, p);
  return p;
}
for (const { id } of db.query("SELECT id FROM releases WHERE done=0").all() as { id: number }[]) void work(id);

async function release(held: Held[], b: { key: string; stack: string; stage: string; app: string; version: string }) {
  if (b.version.startsWith("fail")) throw new Refused(422, "this version cannot be released");
  const id = underLease(held, b.stack, b.stage, () => {
    const live = db.query("SELECT * FROM live WHERE stack=? AND stage=? AND app=?").get(b.stack, b.stage, b.app) as any;
    const seen = db.query("SELECT id FROM releases WHERE key=?").get(b.key) as { id: number } | null;
    if (seen) return seen.id;
    if (live?.version === b.version) return live.release as number; // already live: nothing to do
    return Number(db.query("INSERT INTO releases(key,stack,stage,app,version,lease) VALUES (?,?,?,?,?,?)").run(b.key, b.stack, b.stage, b.app, b.version, held[0]!.number).lastInsertRowid);
  });
  const row = db.query("SELECT done FROM releases WHERE id=?").get(id) as { done: number };
  if (!row.done) await (working.get(id) ?? work(id));
  return { release: id, version: b.version };
}

async function route(request: Request, url: URL, client: string): Promise<Response> {
  if (url.pathname === "/version") return Response.json({ version: 5 });
  if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) return new Response(null, { status: 401 });
  const held = JSON.parse(request.headers.get("x-avps-leases") ?? "[]") as Held[];
  const m = request.method;
  const text = m === "POST" || m === "PUT" ? await request.text() : "";
  const none = () => new Response(null, { status: 204 });
  const json = (value: string | undefined | null) => new Response(value ?? "null", { headers: { "content-type": "application/json" } });

  if (url.pathname === "/identity") return Response.json({ serverId: SERVER_ID });
  if (url.pathname === "/lease") { const b = JSON.parse(text); return Response.json(acquire(b.stack, b.stage, client)); }
  if (url.pathname === "/lease/renew") { renew(JSON.parse(text)); return none(); }
  if (url.pathname === "/lease/release") { const b = JSON.parse(text) as Held; db.query("DELETE FROM leases WHERE number=? AND token=?").run(b.number, b.token); return none(); }
  if (url.pathname === "/releases") return Response.json(await release(held, JSON.parse(text)));
  if (url.pathname === "/live") {
    const q = url.searchParams;
    return Response.json(db.query("SELECT version, release FROM live WHERE stack=? AND stage=? AND app=?").get(q.get("stack"), q.get("stage"), q.get("app")) ?? { version: null });
  }
  if (url.pathname === "/live/delete") {
    const b = JSON.parse(text);
    underLease(held, b.stack, b.stage, () => db.query("DELETE FROM live WHERE stack=? AND stage=? AND app=?").run(b.stack, b.stage, b.app));
    return none();
  }

  // Alchemy's own state API
  const [, api, stacks, ...rest] = url.pathname.split("/").map((p) => decodeURIComponent(p));
  if (api !== "state" || stacks !== "stacks") return new Response(null, { status: 404 });
  const [stack, , stage, kind, encoded] = rest;
  const stagesOf = (s: string) => (db.query("SELECT DISTINCT stage FROM state WHERE stack=?1 UNION SELECT stage FROM outputs WHERE stack=?1").all(s) as { stage: string }[]).map((r) => r.stage);
  if (!stack) return Response.json((db.query("SELECT DISTINCT stack FROM state UNION SELECT stack FROM outputs").all() as { stack: string }[]).map((r) => r.stack));
  if (rest.length === 1 && m === "DELETE") {
    const only = url.searchParams.get("stage");
    db.transaction(() => {
      // Deleting a whole stack needs the lease of every one of its stages.
      for (const s of only ? [only] : stagesOf(stack)) underLease(held, stack, s, () => {
        db.query("DELETE FROM state WHERE stack=? AND stage=?").run(stack, s);
        db.query("DELETE FROM outputs WHERE stack=? AND stage=?").run(stack, s);
      });
    }).immediate();
    return none();
  }
  if (rest.length === 2) return Response.json(stagesOf(stack));
  if (kind === "output") {
    if (m === "GET") return json((db.query("SELECT value FROM outputs WHERE stack=? AND stage=?").get(stack, stage!) as any)?.value);
    underLease(held, stack, stage!, () => db.query("INSERT OR REPLACE INTO outputs VALUES (?,?,?)").run(stack, stage!, text));
    return json(text);
  }
  const all = () => db.query("SELECT fqn, value FROM state WHERE stack=? AND stage=? ORDER BY fqn").all(stack, stage!) as { fqn: string; value: string }[];
  if (kind === "replaced-resources") return Response.json(all().map((r) => JSON.parse(r.value)).filter((r) => r.status === "replaced"));
  if (kind === "resources" && !encoded) return Response.json(all().map((r) => r.fqn));
  const fqn = decodeURIComponent(encoded!);
  if (m === "GET") return json((db.query("SELECT value FROM state WHERE stack=? AND stage=? AND fqn=?").get(stack, stage!, fqn) as any)?.value);
  if (m === "PUT") { underLease(held, stack, stage!, () => db.query("INSERT OR REPLACE INTO state VALUES (?,?,?,?)").run(stack, stage!, fqn, text)); return json(text); }
  if (m === "DELETE") { underLease(held, stack, stage!, () => db.query("DELETE FROM state WHERE stack=? AND stage=? AND fqn=?").run(stack, stage!, fqn)); return none(); }
  return new Response(null, { status: 405 });
}

Bun.serve({
  port: Number(process.env.PORT ?? 8791),
  idleTimeout: 120,
  async fetch(request) {
    const url = new URL(request.url);
    // The tests read and prepare the server here; clients never do.
    if (url.pathname === "/debug/sql") return Response.json(db.query(await request.text()).all());
    if (url.pathname === "/debug/failpoint") { failpoint = (await request.text()) || undefined; return new Response("ok"); }
    const client = request.headers.get("x-avps-client") ?? "?";
    let response: Response;
    try { response = await route(request, url, client); } catch (e) {
      if (!(e instanceof Refused)) { console.error(e); response = new Response(null, { status: 500 }); }
      else response = Response.json({ error: e.message }, { status: e.status });
    }
    db.query("INSERT INTO requests(at,client,method,path,status) VALUES (?,?,?,?,?)").run(Date.now(), client, request.method, url.pathname, response.status);
    return response;
  },
});
console.log("ready");
