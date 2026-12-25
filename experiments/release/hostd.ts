// Experiment 1a: the smallest release runner that can replace an app with a volume safely.
// Throwaway code. It listens on TCP inside a private VM network; the real hostd uses a Unix socket.
//
// The rule everything follows: this SQLite database decides which version is live.
//   crash before the commit transaction -> the old version comes back
//   crash after it                       -> the new version is finished
import { Database } from "bun:sqlite";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";

const ROOT = "/var/lib/avps";
const ROUTES = "/etc/caddy/avps/managed.caddy";
const CHECK = "http://127.0.0.1:2080";
const DRAIN_MS = 30_000;
mkdirSync(`${ROOT}/snapshots`, { recursive: true });

// ---------------------------------------------------------------- database

type Spec = { app: string; domain: string; image: string; volume?: boolean; healthMs?: number };
type Phase =
  | "accepted" | "created" | "maintenance" | "old-stopped" | "snapshotted" | "starting" // before the commit
  | "undoing" | "failed"
  | "committed" | "succeeded"
  | "deleting" | "deleted";
type Op = {
  id: number; kind: "release" | "delete"; request_id: string; request: string; app: string; spec: string;
  previous: number | null; phase: Phase; port: number; old_touched: number; snapshot: string | null;
  restored: number; error: string | null;
};
const SETTLED = ["failed", "succeeded", "deleted"];

const db = new Database(`${ROOT}/hostd.sqlite`, { create: true, strict: true });
db.exec(`
  PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS ops(
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, request_id TEXT UNIQUE NOT NULL, request TEXT NOT NULL,
    app TEXT NOT NULL, spec TEXT NOT NULL, previous INTEGER, phase TEXT NOT NULL, port INTEGER NOT NULL,
    old_touched INTEGER NOT NULL DEFAULT 0, snapshot TEXT, restored INTEGER NOT NULL DEFAULT 0, error TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS one_active_op ON ops(app) WHERE phase NOT IN ('failed','succeeded','deleted');
  CREATE TABLE IF NOT EXISTS apps(name TEXT PRIMARY KEY, current INTEGER REFERENCES ops(id));
  CREATE TABLE IF NOT EXISTS domains(domain TEXT PRIMARY KEY, app TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS volumes(name TEXT PRIMARY KEY, app TEXT NOT NULL, state TEXT NOT NULL, created_by INTEGER NOT NULL);
`);
const getOp = (id: number) => db.query("SELECT * FROM ops WHERE id=?").get(id) as Op;
const activeOp = (app: string) =>
  db.query(`SELECT * FROM ops WHERE app=? AND phase NOT IN ('failed','succeeded','deleted')`).get(app) as Op | null;
const currentOf = (app: string) => {
  const row = db.query("SELECT current FROM apps WHERE name=?").get(app) as { current: number | null } | null;
  return row?.current ? getOp(row.current) : undefined;
};
const setPhase = (op: Op, phase: Phase, extra: Partial<Op> = {}) => {
  const values = { phase, ...extra } as Record<string, string | number | null>;
  db.query(`UPDATE ops SET ${Object.keys(values).map((k) => `${k}=?`).join(",")} WHERE id=?`).run(...Object.values(values), op.id);
};
const specOf = (op: Op) => JSON.parse(op.spec) as Spec;
const containerOf = (op: Op) => `avps-${op.app}-r${op.id}`;
const volumeOf = (app: string) => `avps-${app}-data`;

class Refused extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

// ---------------------------------------------------------------- crash injection (tests only)

let failpoint: { at: string; action: string } | undefined;
let resume: (() => void) | undefined;
let pausedAt: string | undefined;
async function point(at: string) {
  if (failpoint?.at !== at) return;
  const { action } = failpoint;
  failpoint = undefined;
  if (action === "kill-hostd") process.kill(process.pid, "SIGKILL");
  if (action === "power-loss") await Bun.write("/proc/sysrq-trigger", "b"); // resets the machine without syncing disks
  if (action === "kill-caddy") Bun.spawnSync(["systemctl", "kill", "-s", "KILL", "caddy"]);
  if (action === "kill-docker") Bun.spawnSync(["systemctl", "kill", "-s", "KILL", "docker"]);
  if (action === "pause") {
    pausedAt = at;
    await new Promise<void>((r) => (resume = r));
    pausedAt = undefined;
  }
  if (action === "kill-hostd" || action === "power-loss") await Bun.sleep(60_000);
}
async function step<T>(name: string, run: () => Promise<T> | T): Promise<T> {
  await point(`before:${name}`);
  const result = await run();
  await point(`after:${name}`);
  return result;
}

// ---------------------------------------------------------------- helpers

/** For deadlines. Not the wall clock: that one can jump when the server corrects its time. */
const elapsed = () => performance.now();
const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);
async function sh(...cmd: string[]) {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} failed (${code}): ${err.trim().slice(-300)}`);
  return out;
}
/** Docker does not promise that its own files are on disk when a call returns, so flush them ourselves. */
const flush = (path: string) => sh("sync", "-f", path);

/** Undo, roll-forward and cleanup must finish, so they retry until they do. */
async function insist(what: string, run: () => Promise<void>) {
  for (;;) {
    try { return await run(); } catch (e) {
      log(`${what}: ${(e as Error).message}; trying again`);
      await Bun.sleep(500);
    }
  }
}

function lock() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const next = tail.then(run, run);
    tail = next.catch(() => {});
    return next;
  };
}

// ---------------------------------------------------------------- docker

async function docker(method: string, path: string, body?: unknown, allow: number[] = []): Promise<{ status: number; body: any }> {
  const deadline = elapsed() + 40_000;
  for (;;) {
    let response: Response;
    try {
      response = await fetch(`http://docker${path}`, {
        method, unix: "/var/run/docker.sock",
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      } as RequestInit);
    } catch (e) {
      // Every call here is safe to repeat.
      if (elapsed() > deadline) throw e;
      await Bun.sleep(300);
      continue;
    }
    const text = await response.text();
    if (response.status >= 400 && !allow.includes(response.status)) throw new Error(`docker ${method} ${path}: ${response.status} ${text.trim()}`);
    return { status: response.status, body: text && response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
  }
}
const inspect = async (op: Op) => {
  const r = await docker("GET", `/containers/${containerOf(op)}/json`, undefined, [404]);
  return r.status === 404 ? undefined : r.body;
};
/** Gone, not merely stopped: a start request that is still in flight can no longer succeed. */
async function removeContainer(op: Op) {
  for (let i = 0; i < 50; i++) {
    await docker("DELETE", `/containers/${containerOf(op)}?force=true`, undefined, [404, 409]);
    if (!(await inspect(op))) return flush("/var/lib/docker");
    await Bun.sleep(100);
  }
  throw new Error(`${containerOf(op)} cannot be removed`);
}
async function assertVolume(app: string) {
  const row = db.query("SELECT * FROM volumes WHERE name=?").get(volumeOf(app)) as { state: string } | null;
  const exists = (await docker("GET", `/volumes/${volumeOf(app)}`, undefined, [404])).status === 200;
  if (row?.state === "ready" && !exists) throw new Error(`volume ${volumeOf(app)} is missing; refusing to create an empty one`);
  if (!row && exists) throw new Error(`volume ${volumeOf(app)} exists but is not ours`);
  return { row, exists };
}
async function createContainer(op: Op) {
  const spec = specOf(op);
  await removeContainer(op);
  if (spec.volume) await assertVolume(op.app);
  await docker("POST", `/containers/create?name=${containerOf(op)}`, {
    Image: spec.image,
    Env: [`APP=${op.app}`],
    Labels: { "avps.app": op.app, "avps.op": String(op.id) },
    ExposedPorts: { "3000/tcp": {} },
    HostConfig: {
      RestartPolicy: { Name: "no" },
      PortBindings: { "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: String(op.port) }] },
      Mounts: spec.volume ? [{ Type: "volume", Source: volumeOf(op.app), Target: "/data" }] : [],
    },
  });
  await flush("/var/lib/docker");
}
const setRestart = async (op: Op, name: "no" | "always") => {
  await docker("POST", `/containers/${containerOf(op)}/update`, { RestartPolicy: { Name: name } });
  await flush("/var/lib/docker");
};
/** Bring a committed version up, whatever state the machine is in. */
async function ensureRunning(op: Op) {
  let c = await inspect(op);
  if (!c) { await createContainer(op); c = await inspect(op); }
  if (!c.State.Running) await docker("POST", `/containers/${containerOf(op)}/start`, undefined, [304]);
  // Not "unless-stopped": if dockerd crashes, Docker 29 leaves those containers down. "always" is safe because
  // the old version is set to "no" before it is stopped.
  if (c.HostConfig.RestartPolicy.Name !== "always") await setRestart(op, "always");
}
async function waitHealthy(op: Op, viaCaddy: boolean) {
  const deadline = elapsed() + (specOf(op).healthMs ?? 10_000);
  let good = 0;
  let last = "no answer";
  while (good < 3) {
    if (elapsed() > deadline) throw new Error(`not healthy in time (${last})`);
    const c = await inspect(op);
    if (!c?.State.Running) throw new Error(`exited with code ${c?.State.ExitCode}`);
    try {
      const url = viaCaddy ? `${CHECK}/health` : `http://127.0.0.1:${op.port}/health`;
      const r = await fetch(url, { headers: { "x-avps-op": String(op.id) }, signal: AbortSignal.timeout(2000), keepalive: false });
      last = `status ${r.status}`;
      good = r.ok ? good + 1 : 0;
    } catch (e) { good = 0; last = (e as Error).message; }
    await Bun.sleep(100);
  }
}

// ---------------------------------------------------------------- volumes

const mountpoint = async (app: string) => (await docker("GET", `/volumes/${volumeOf(app)}`)).body.Mountpoint as string;
async function ensureVolume(op: Op) {
  const { row, exists } = await assertVolume(op.app);
  if (row?.state === "ready") return;
  if (!row) db.query("INSERT INTO volumes VALUES (?,?,'creating',?)").run(volumeOf(op.app), op.app, op.id);
  if (!exists) await docker("POST", "/volumes/create", { Name: volumeOf(op.app), Labels: { "avps.app": op.app } });
  await flush("/var/lib/docker");
  db.query("UPDATE volumes SET state='ready' WHERE name=?").run(volumeOf(op.app));
}
async function snapshotVolume(op: Op) {
  const dir = `${ROOT}/snapshots/${op.app}`;
  const target = `${dir}/${op.id}`;
  mkdirSync(dir, { recursive: true });
  rmSync(`${target}.tmp`, { recursive: true, force: true });
  await sh("cp", "-a", await mountpoint(op.app), `${target}.tmp`);
  await flush(ROOT);
  renameSync(`${target}.tmp`, target);
  await flush(ROOT);
  return target;
}
async function restoreVolume(op: Op) {
  const data = await mountpoint(op.app);
  await sh("find", data, "-mindepth", "1", "-delete");
  await sh("cp", "-a", `${op.snapshot}/.`, data);
  await flush(data);
}
async function assertSpace(app: string) {
  const used = Number((await sh("du", "-sk", await mountpoint(app))).split(/\s/)[0]);
  const free = Number((await sh("df", "-k", "--output=avail", ROOT)).trim().split("\n")[1]);
  if (free < used * 2 + 200_000) throw new Error("not enough disk space for a snapshot");
}

// ---------------------------------------------------------------- routes: one writer, always the complete list

const HIDDEN: Phase[] = ["maintenance", "old-stopped", "snapshotted", "starting"];
function renderRoutes() {
  const sites: string[] = [];
  const checks: string[] = [];
  const check = (op: Op) =>
    checks.push(`\t@op${op.id} header X-Avps-Op ${op.id}\n\thandle @op${op.id} {\n\t\treverse_proxy 127.0.0.1:${op.port}\n\t}`);
  for (const { name } of db.query("SELECT name FROM apps ORDER BY name").all() as { name: string }[]) {
    const current = currentOf(name);
    const active = activeOp(name);
    if (active?.kind === "release" && HIDDEN.includes(active.phase)) check(active);
    if (!current || active?.phase === "deleting") continue;
    check(current);
    const hidden = active && (HIDDEN.includes(active.phase) || (active.phase === "undoing" && active.old_touched));
    sites.push(
      `http://${specOf(current).domain} {\n` +
        (hidden
          ? `\theader Retry-After 5\n\trespond "Down for maintenance, back in a moment." 503\n`
          : `\theader X-Avps-Op ${current.id}\n\treverse_proxy 127.0.0.1:${current.port}\n`) +
        `}`,
    );
  }
  return `# Written by hostd. Do not edit.\n${CHECK} {\n\tbind 127.0.0.1\n${checks.join("\n")}\n\thandle {\n\t\trespond 404\n\t}\n}\n${sites.join("\n")}\n`;
}
function writeDurably(path: string, text: string) {
  const fd = openSync(`${path}.tmp`, "w", 0o644);
  writeSync(fd, text);
  fsyncSync(fd);
  closeSync(fd);
  renameSync(`${path}.tmp`, path);
  const dir = openSync(path.replace(/\/[^/]+$/, ""), "r");
  fsyncSync(dir);
  closeSync(dir);
}
const routeLock = lock();
/** The startup file is written before Caddy is told, so a Caddy that restarts by itself reads the same routes. */
const publishRoutes = () =>
  routeLock(async () => {
    const deadline = elapsed() + 30_000;
    for (;;) {
      const text = renderRoutes(); // from the database, at this moment, for every app
      if (!existsSync(ROUTES) || readFileSync(ROUTES, "utf8") !== text) writeDurably(ROUTES, text);
      try {
        await sh("caddy", "reload", "--config", "/etc/caddy/Caddyfile"); // does nothing if nothing changed
        return;
      } catch (e) {
        if (elapsed() > deadline) throw e;
        await Bun.sleep(200);
      }
    }
  });
/** Caddy keeps counting requests that started before a reload. Wait until the old upstream has none. */
async function drain(op: Op) {
  const deadline = elapsed() + DRAIN_MS;
  let quiet = 0;
  while (quiet < 3 && elapsed() < deadline) {
    try {
      const all = (await (await fetch("http://127.0.0.1:2019/reverse_proxy/upstreams")).json()) as { address: string; num_requests: number }[];
      quiet = all.some((u) => u.address === `127.0.0.1:${op.port}` && u.num_requests > 0) ? 0 : quiet + 1;
    } catch { quiet++; } // Caddy is down: it has no open requests either
    await Bun.sleep(50);
  }
}

// ---------------------------------------------------------------- operations

async function release(id: number) {
  const op = getOp(id);
  const spec = specOf(op);
  const old = op.previous ? getOp(op.previous) : undefined;
  try {
    await step("check-image", async () => {
      const r = await docker("GET", `/images/${spec.image}/json`, undefined, [404]);
      if (r.status === 404) throw new Error("image not found");
    });
    await step("create", async () => {
      if (spec.volume) { await ensureVolume(op); await assertSpace(op.app); }
      await createContainer(op);
      setPhase(op, "created");
    });
    await step("maintenance", async () => {
      setPhase(op, "maintenance", { old_touched: old ? 1 : 0 });
      await publishRoutes();
      if (old) await drain(old);
    });
    if (old) await step("stop-old", async () => {
      await setRestart(old, "no");
      await docker("POST", `/containers/${containerOf(old)}/stop?t=10`, undefined, [304]);
      if ((await inspect(old))?.State.Running) throw new Error("the old version did not stop");
      setPhase(op, "old-stopped");
    });
    const volume = db.query("SELECT * FROM volumes WHERE name=?").get(volumeOf(op.app)) as { created_by: number } | null;
    if (spec.volume && volume?.created_by !== op.id) await step("snapshot", async () => {
      setPhase(op, "snapshotted", { snapshot: await snapshotVolume(op) }); // recorded only once it is complete on disk
    });
    await step("start-new", async () => {
      setPhase(op, "starting");
      await docker("POST", `/containers/${containerOf(op)}/start`, undefined, [304]);
    });
    await step("check-new", async () => {
      await waitHealthy(op, false);
      await waitHealthy(op, true);
    });
    await step("commit", () => commit(op));
  } catch (e) {
    const error = (e as Error).message;
    log(`release ${id} of ${op.app} failed: ${error}`);
    if (getOp(id).phase === "committed") return forward(id);
    setPhase(op, "undoing", { error });
    return undo(id);
  }
  return forward(id);
}

/** The one transaction that decides the winner. */
const commit = (op: Op) =>
  db.transaction(() => {
    db.query("UPDATE apps SET current=? WHERE name=?").run(op.id, op.app);
    db.query("DELETE FROM domains WHERE app=? AND domain<>?").run(op.app, specOf(op).domain);
    setPhase(op, "committed");
  }).immediate();

async function forward(id: number) {
  const op = getOp(id);
  await insist(`finishing release ${id}`, async () => {
    await step("open", () => publishRoutes());
    // The old version must be gone before the new one can be started again after a crash.
    if (op.previous) await step("retire-old", () => removeContainer(getOp(op.previous!)));
    await step("restart-policy", () => ensureRunning(op));
    await step("finish", () => {
      const kept = db.query("SELECT id FROM ops WHERE app=? AND snapshot IS NOT NULL ORDER BY id DESC LIMIT 3").all(op.app) as { id: number }[];
      const dir = `${ROOT}/snapshots/${op.app}`;
      if (existsSync(dir)) for (const f of readdirSync(dir)) if (!kept.some((k) => String(k.id) === f)) rmSync(`${dir}/${f}`, { recursive: true });
      setPhase(op, "succeeded");
    });
  });
}

async function undo(id: number) {
  await insist(`undoing release ${id}`, async () => {
    const op = getOp(id);
    const old = op.previous ? getOp(op.previous) : undefined;
    await step("undo-remove-new", () => removeContainer(op));
    const volume = db.query("SELECT * FROM volumes WHERE name=?").get(volumeOf(op.app)) as { created_by: number } | null;
    if (op.snapshot && !op.restored) await step("undo-restore", async () => {
      // After a crash Docker may have restarted the old version. Nothing may use the volume while it is replaced.
      if (old && (await inspect(old))) {
        await setRestart(old, "no");
        await docker("POST", `/containers/${containerOf(old)}/stop?t=10`, undefined, [304]);
      }
      await restoreVolume(op);
      setPhase(op, "undoing", { restored: 1 }); // never restore twice: the old version may write from here on
    });
    if (volume?.created_by === op.id) await step("undo-new-volume", async () => {
      await docker("DELETE", `/volumes/${volumeOf(op.app)}`, undefined, [404]);
      db.query("DELETE FROM volumes WHERE name=?").run(volumeOf(op.app));
    });
    if (old) await step("undo-start-old", async () => {
      await ensureRunning(old);
      await waitHealthy(old, false).catch((e) => log(`old version of ${op.app} is back but ${e.message}`));
    });
    await step("undo-settle", () =>
      db.transaction(() => {
        setPhase(op, "failed");
        const domain = old && specOf(old).domain;
        db.query("DELETE FROM domains WHERE app=? AND domain IS NOT ?").run(op.app, domain ?? null);
        if (!old) db.query("DELETE FROM apps WHERE name=?").run(op.app);
      }).immediate());
    await step("undo-open", () => publishRoutes());
  });
}

async function remove(id: number) {
  const op = getOp(id);
  const old = op.previous ? getOp(op.previous) : undefined;
  await insist(`deleting ${op.app}`, async () => {
    await step("delete-route", async () => { await publishRoutes(); if (old) await drain(old); });
    if (old) await step("delete-container", () => removeContainer(old));
    await step("delete-free", () =>
      db.transaction(() => {
        db.query("DELETE FROM domains WHERE app=?").run(op.app);
        db.query("DELETE FROM apps WHERE name=?").run(op.app);
        setPhase(op, "deleted");
      }).immediate());
  });
}

const running = new Map<number, Promise<void>>();
function track(id: number, work: Promise<void>) {
  const p = work.catch((e) => log(`operation ${id} stopped:`, e)).finally(() => running.delete(id));
  running.set(id, p);
}

/** Accept a request once. The same request returns the same operation, for ever. */
function accept(kind: "release" | "delete", requestId: string, spec: Spec): Op {
  const request = JSON.stringify([kind, spec]);
  const op = db.transaction(() => {
    const seen = db.query("SELECT * FROM ops WHERE request_id=?").get(requestId) as Op | null;
    if (seen) {
      if (seen.request !== request) throw new Refused(409, "this request ID was used for something else");
      return { op: seen, fresh: false };
    }
    if (activeOp(spec.app)) throw new Refused(409, `${spec.app} is busy`);
    const current = currentOf(spec.app);
    if (kind === "release") {
      const owner = db.query("SELECT app FROM domains WHERE domain=?").get(spec.domain) as { app: string } | null;
      if (owner && owner.app !== spec.app) throw new Refused(409, `${spec.domain} belongs to ${owner.app}`);
      db.query("INSERT OR IGNORE INTO domains VALUES (?,?)").run(spec.domain, spec.app);
      db.query("INSERT OR IGNORE INTO apps VALUES (?,NULL)").run(spec.app);
    }
    // Ports are never shared by two versions, so a late route can never reach the wrong one.
    const last = (db.query("SELECT max(id) AS id FROM ops").get() as { id: number | null }).id ?? 0;
    const { lastInsertRowid } = db
      .query("INSERT INTO ops(kind,request_id,request,app,spec,previous,phase,port) VALUES (?,?,?,?,?,?,?,?)")
      .run(kind, requestId, request, spec.app, JSON.stringify(spec), current?.id ?? null, kind === "release" ? "accepted" : "deleting", 20_000 + (last % 10_000));
    return { op: getOp(Number(lastInsertRowid)), fresh: true };
  }).immediate();
  if (op.fresh) track(op.op.id, kind === "release" ? release(op.op.id) : remove(op.op.id));
  return op.op;
}

async function recover() {
  const unfinished = db.query(`SELECT * FROM ops WHERE phase NOT IN ('failed','succeeded','deleted') ORDER BY id`).all() as Op[];
  log(`recovering ${unfinished.length} operation(s)`);
  await Promise.all(unfinished.map((op) => {
    if (op.kind === "delete") return remove(op.id);
    if (op.phase === "committed") return forward(op.id);
    setPhase(op, "undoing", { error: op.error ?? "interrupted" });
    return undo(op.id);
  }));
  for (const { name } of db.query("SELECT name FROM apps").all() as { name: string }[]) {
    const current = currentOf(name);
    if (current) await insist(`starting ${name}`, () => ensureRunning(current));
  }
  const containers = (await docker("GET", `/containers/json?all=true&filters=${encodeURIComponent('{"label":["avps.op"]}')}`)).body as any[];
  for (const c of containers) {
    const op = getOp(Number(c.Labels["avps.op"]));
    if (op && currentOf(op.app)?.id !== op.id) await removeContainer(op);
  }
  await insist("routes", publishRoutes);
}

// ---------------------------------------------------------------- API

const view = (op: Op) => ({ id: op.id, kind: op.kind, app: op.app, phase: op.phase, error: op.error, settled: SETTLED.includes(op.phase) });
let ready = false;
Bun.serve({
  port: 8790,
  idleTimeout: 250,
  async fetch(request) {
    const url = new URL(request.url);
    const body = request.method === "POST" ? ((await request.json()) as any) : undefined;
    if (url.pathname === "/debug/failpoint") { failpoint = body.at ? body : undefined; return Response.json({ ok: true }); }
    if (url.pathname === "/debug/resume") { resume?.(); return Response.json({ ok: true }); }
    if (url.pathname === "/debug/paused") return Response.json({ at: pausedAt ?? null, armed: failpoint ?? null });
    if (!ready) return Response.json({ error: "recovering" }, { status: 503 });
    try {
      if (url.pathname === "/state") {
        return Response.json({
          apps: db.query("SELECT * FROM apps").all(), domains: db.query("SELECT * FROM domains").all(),
          volumes: db.query("SELECT * FROM volumes").all(), ops: (db.query("SELECT * FROM ops ORDER BY id").all() as Op[]).map(view),
          busy: running.size,
        });
      }
      if (url.pathname === "/release" || url.pathname === "/delete") {
        const op = accept(url.pathname.slice(1) as "release" | "delete", body.requestId, body.spec);
        await running.get(op.id);
        return Response.json(view(getOp(op.id)));
      }
      return new Response("", { status: 404 });
    } catch (e) {
      if (e instanceof Refused) return Response.json({ error: e.message }, { status: e.status });
      throw e;
    }
  },
});
await recover();
ready = true;
log("ready");
