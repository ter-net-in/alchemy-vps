import { mkdirSync, readFileSync } from "node:fs";
import { Connection } from "../src/connection.ts";
import type { AppRef, AppSpec, HeldLease, OpView } from "../src/protocol.ts";

export const VM = process.env.VM ?? "avps";
export const IP = process.env.VM_IP ?? "192.168.64.2";
export const WORK = `${import.meta.dir}/work`;

/** The deploy user's way in, as on a real server. */
export const target = {
  destination: `deploy@${IP}`,
  identityFile: `${WORK}/key`,
  knownHostsFile: `${WORK}/known_hosts`,
};

export const REPO = `${import.meta.dir}/..`;

export const sleep = (ms: number) => Bun.sleep(ms);

/** Runs the tests that were asked for by number or name, or all of them. Keeps each result as a file. */
export async function suite(name: string, tests: Record<string, () => Promise<unknown>>) {
  const wanted = process.argv.slice(2);
  mkdirSync(`${import.meta.dir}/results`, { recursive: true });
  let failures = 0;
  for (const [title, test] of Object.entries(tests)) {
    if (wanted.length && !wanted.some((w) => title.split("-")[0] === w || title === w)) continue;
    const started = Date.now();
    let record: Record<string, unknown>;
    try {
      record = { name: title, pass: true, result: await test() };
    } catch (e) {
      failures++;
      record = { name: title, pass: false, error: (e as Error).message, details: (e as any).details };
    }
    record.seconds = Math.round((Date.now() - started) / 1000);
    await Bun.write(
      `${import.meta.dir}/results/${name}-${title}${MODE === "host" ? "" : `-${MODE}`}.json`,
      JSON.stringify(record, null, 2) + "\n",
    );
    console.log(
      record.pass ? "PASS" : "FAIL",
      title,
      `${record.seconds}s`,
      record.pass ? JSON.stringify(record.result) : record.error,
      record.details ?? "",
    );
  }
  process.exit(failures ? 1 : 0);
}

/**
 * Where Caddy runs. container (the usual way): in the owner's Compose file, with its files in the folder OWNER.
 * own: in the container that init starts on a server without Caddy.   host: on the server itself, for --host-caddy.
 */
export const MODE = (process.env.CADDY || "container") as "container" | "own" | "host";
export const CONTAINER = MODE !== "host";
export const OWNER = MODE === "container" ? "/home/owner/caddy-proxy" : "/etc/caddy";

export const plainVps = (key: string, mode: typeof MODE = MODE) =>
  vm(
    `cat > /tmp/plain.sh; bash /tmp/plain.sh "${key}" ${mode}`,
    readFileSync(`${import.meta.dir}/plain-vps.sh`, "utf8"),
  );

/** The administrator's way in: only the tests use it. With Caddy in a container, `bin` has stand-ins for the commands about Caddy. */
export async function vm(command: string, input?: string) {
  const p = Bun.spawn(
    [
      "ssh",
      "-F",
      `${process.env.HOME}/.lima/${VM}/ssh.config`,
      "-o",
      "ControlPath=none",
      "-o",
      "ControlMaster=no",
      "-o",
      "ConnectTimeout=5",
      "-o",
      "ServerAliveInterval=3",
      "-o",
      "ServerAliveCountMax=3",
      `lima-${VM}`,
      "sudo",
      "bash",
      "-c",
      `'PATH=/opt/avps-test/bin:$PATH; ${command.replaceAll("'", `'\\''`)}'`,
    ],
    { stdout: "pipe", stderr: "pipe", stdin: input === undefined ? "ignore" : new Blob([input]) },
  );
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`vm: ${command.slice(0, 80)}: ${err.slice(-400)}`);
  return out.trim();
}

/** After every crash of a container Docker waits twice as long before it starts it again, up to a minute. Starting it by hand resets that. */
export const calmCaddy = async () => {
  if (CONTAINER) await vm("systemctl restart caddy");
};

/** Runs a command on this machine and returns everything it printed. */
export async function run(cmd: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn(cmd, {
    cwd: REPO,
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, text: out + err };
}

export const cli = (...args: string[]) => {
  const [command, ...rest] = args;
  return run([
    "bun",
    "bin/alchemy-vps.ts",
    command!,
    target.destination,
    "-i",
    target.identityFile,
    "--known-hosts",
    target.knownHostsFile,
    ...rest,
  ]);
};

// ---------------------------------------------------------------- hostd, as a deploy sees it

export let api = new Connection(target, "tests");

const reconnect = () => {
  const leases = [...api.leases];
  api.close();
  api = new Connection(target, "tests");
  for (const [k, v] of leases) api.leases.set(k, v);
};

const quick = <A>(method: "GET" | "POST", path: string, body?: unknown, ms = 2000) =>
  api.call<A>(method, path, body, { retry: false, signal: AbortSignal.timeout(ms) });

export const sql = <T = any>(query: string) => api.call<T[]>("POST", "/debug/sql", { query });

/** Each app has its own stage, so tests can release two of them at the same time. */
export const refOf = (app: string): AppRef => ({ stack: "T", stage: app, app });

export const idOf = (app: string) => `T/${app}/${app}`;

export async function lease(app: string) {
  const known = api.leases.get(app);
  if (known) return known;
  await sql(`DELETE FROM leases WHERE stage='${app}'`);
  const { number, token } = await api.call<HeldLease>("POST", "/lease", { stack: "T", stage: app });
  const held = { number, token };
  api.leases.set(app, held);
  return held;
}

export async function finished(op: OpView, ms = 240_000) {
  const until = performance.now() + ms;
  while (!op.settled) {
    op = await api.call<OpView>("GET", `/ops/${op.id}`);
    assert(performance.now() < until, `release ${op.id} never ended`);
  }
  return op;
}

let testImage: string | undefined;

/** One image; the settings decide how it behaves. `label` makes a really different image. */
/** After a prune: build it again when it is needed. */
export const imageIsGone = () => {
  testImage = undefined;
};

export async function image(label = "one") {
  if (label === "one" && testImage) return testImage;
  const id = (
    await vm(`cd /opt/avps-test/app && docker build -q -t avps-test:${label} --build-arg LABEL=${label} . && sync`)
  )
    .split("\n")
    .at(-1)!;
  if (label === "one") testImage = id;
  return id;
}

export type Behavior = "good" | "unhealthy" | "crash" | "migrate-then-unhealthy" | "migrate-then-crash";

export async function spec(
  app: string,
  version: string,
  o: {
    behavior?: Behavior;
    schema?: number;
    seconds?: number;
    startMs?: number;
    domain?: string;
    image?: string;
    volume?: boolean;
  } = {},
): Promise<AppSpec> {
  return {
    domain: o.domain ?? `${app}.test`,
    image: o.image ?? (await image()),
    port: 3000,
    health: "/health",
    healthSeconds: o.seconds ?? 4,
    strategy: "replace",
    volumes: o.volume === false ? [] : [{ name: "data", path: "/data" }],
    env: {
      APP: app,
      VERSION: version,
      BEHAVIOR: o.behavior ?? "good",
      SCHEMA: String(o.schema ?? 1),
      START_MS: String(o.startMs ?? 0),
    },
    secrets: { TOKEN: "planted-secret-4242" },
  };
}

export async function release(app: string, s: AppSpec, key: string = crypto.randomUUID()) {
  await lease(app);
  return finished(await api.call<OpView>("POST", "/apps/release", { key, ref: refOf(app), spec: s }));
}

export async function rollback(app: string, to?: number, key: string = crypto.randomUUID()) {
  await lease(app);
  return finished(await api.call<OpView>("POST", "/apps/rollback", { key, ref: refOf(app), to }));
}

export async function remove(app: string, key: string = crypto.randomUUID()) {
  await lease(app);
  return finished(await api.call<OpView>("POST", "/apps/delete", { key, ref: refOf(app) }));
}

export const failpoint = (at?: string, action?: string) => api.call("POST", "/debug/failpoint", { at, action });

export const resume = () => api.call("POST", "/debug/resume", {});

export const point = () => quick<{ at: string | null; armed: unknown }>("POST", "/debug/paused", {});

export async function pausedAt(at: string, timeoutMs = 10_000) {
  for (let i = 0; (await point()).at !== at; i++) {
    assert(i < timeoutMs / 25, `${at} was never reached`);
    await sleep(25);
  }
}

export interface State {
  ops: { id: number; key: string; app: string; phase: string; error: string | null }[];
  apps: { app: string; current: number | null }[];
  domains: { domain: string; app: string }[];
  volumes: { docker_name: string; app: string }[];
}

/** Waits until hostd has recovered and has no unfinished work. */
export async function settled(timeoutMs = 90_000): Promise<State> {
  const until = performance.now() + timeoutMs;
  for (;;) {
    try {
      const rows = <T>(q: string) => quick<T[]>("POST", "/debug/sql", { query: q });
      const ops = await rows<State["ops"][number]>("SELECT id, key, app, phase, error FROM ops ORDER BY id");
      if (ops.every((o) => ["failed", "succeeded", "deleted"].includes(o.phase))) {
        if (ops.length) await quick("GET", `/ops/${ops.at(-1)!.id}`, undefined, 25_000); // also waits for its last routes
        return {
          ops,
          apps: await rows("SELECT * FROM apps"),
          domains: await rows("SELECT * FROM domains"),
          volumes: await rows("SELECT * FROM volumes"),
        };
      }
    } catch {
      reconnect();
    }
    if (performance.now() > until) throw new Error("hostd did not settle in time");
    await sleep(100);
  }
}

export async function reset() {
  api.leases.clear();
  await vm(readFileSync(`${import.meta.dir}/reset.sh`, "utf8"));
  await settled();
}

export type Answer = {
  start: number;
  end: number;
  status: number;
  app: string | null;
  version: string | null;
  error?: string;
};

export async function ask(
  domain: string,
  path = "/",
  init: RequestInit = {},
  timeout = 8000,
): Promise<Answer & { body: string }> {
  const start = performance.now();
  try {
    const r = await fetch(`https://${IP}${path}`, {
      ...init,
      headers: { host: domain },
      signal: AbortSignal.timeout(timeout),
      tls: { rejectUnauthorized: false },
    } as RequestInit);
    const body = await r.text();
    // Caddy says 200 with nothing in it for a site that it does not have.
    if (r.status === 200 && !body)
      return {
        start,
        end: performance.now(),
        status: 0,
        app: null,
        version: null,
        error: "Caddy does not have this site",
        body,
      };
    return {
      start,
      end: performance.now(),
      status: r.status,
      app: r.headers.get("x-app"),
      version: r.headers.get("x-version"),
      body,
    };
  } catch (e) {
    return {
      start,
      end: performance.now(),
      status: 0,
      app: null,
      version: null,
      error: `${(e as { code?: string }).code ?? ""} ${(e as Error).message}`.trim(),
      body: "",
    };
  }
}

/** Visitors: steady reads, plus writes with unique IDs for apps that have a volume. */
export class Visitors {
  answers: Answer[] = [];
  acked = new Set<string>();
  unsure = new Set<string>();
  private stopped = false;
  private open = new Set<Promise<void>>();

  constructor(
    readonly domain: string,
    perSecond: number,
    writesPerSecond = 0,
  ) {
    void this.loop(perSecond, async () => {
      this.answers.push(await ask(domain));
    });
    if (writesPerSecond) void this.loop(writesPerSecond, () => this.write());
  }

  async write() {
    const id = crypto.randomUUID();
    const a = await ask(this.domain, `/rows?id=${id}`, { method: "POST" });
    this.answers.push(a);
    if (a.status === 201) this.acked.add(id);
    else if (a.status !== 503) this.unsure.add(id); // the answer was lost; the write may exist
  }

  private async loop(perSecond: number, run: () => Promise<void>) {
    let next = performance.now();
    while (!this.stopped) {
      const p: Promise<void> = run().finally(() => this.open.delete(p));
      this.open.add(p);
      next += 1000 / perSecond;
      await sleep(Math.max(0, next - performance.now()));
    }
  }

  async stop() {
    this.stopped = true;
    await Promise.all(this.open);
  }
}

export function fail(message: string): never {
  throw new Error(message);
}

export function assert(ok: unknown, message: string): asserts ok {
  if (!ok) fail(message);
}

/** Answers must never go back to an older version, or come from a version that was not allowed. */
export function assertVersions(answers: Answer[], app: string, allowed: string[]) {
  let firstNew = Infinity;
  for (const a of answers) if (a.version === allowed[1]) firstNew = Math.min(firstNew, a.end);
  for (const a of answers) {
    if (a.app && a.app !== app) fail(`${a.app} answered a request for ${app}`);
    if (a.version && !allowed.includes(a.version)) fail(`a visitor reached ${a.version}; allowed: ${allowed}`);
    if (allowed.length > 1 && a.version === allowed[0] && a.start > firstNew)
      fail(`${allowed[0]} answered after ${allowed[1]} was live`);
  }
}

export async function assertRows(domain: string, visitors: { acked: Set<string>; unsure: Set<string> }) {
  const a = await ask(domain, "/rows", {}, 5000);
  assert(a.status === 200, `reading rows gave ${a.status}`);
  const rows = new Set((JSON.parse(a.body) as { rows: string[] }).rows);
  for (const id of visitors.acked)
    if (!rows.has(id)) fail(`lost a confirmed write (${visitors.acked.size} confirmed, ${rows.size} present)`);
  for (const id of rows) if (!visitors.acked.has(id) && !visitors.unsure.has(id)) fail(`unexpected row ${id}`);
  return rows.size;
}

/**
 * A Caddy reload can reset a few new connections of any site (see reload-resets.ts). That is Caddy's doing and not
 * a release error, so it is counted and reported apart. Every other bad answer still counts as an error.
 */
export const isReset = (a: Answer) => a.status === 0 && /ECONNRESET|socket connection was closed/i.test(a.error ?? "");

/** Longest time without a good answer. */
export function downtime(answers: Answer[]) {
  const good = answers
    .filter((a) => a.version)
    .map((a) => a.end)
    .sort((x, y) => x - y);
  let gap = 0;
  for (let i = 1; i < good.length; i++) gap = Math.max(gap, good[i]! - good[i - 1]!);
  return Math.round(gap);
}

/** From systemd's record of every container: were two containers of one app ever running together? */
export async function assertNeverTwo() {
  type Line = { boot: string; at?: number; action?: string; id?: string; app?: string; op?: string };
  const text = await vm("cat /var/lib/avps-witness.jsonl");
  // A power cut in the middle of an append can leave empty bytes. Anything else unreadable is an error.
  const lines = text
    .split("\n")
    .map((l) => l.replaceAll("\0", ""))
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Line);
  // A restarted witness reads the whole boot again.
  const seen = new Set<string>();
  const events = lines
    .filter((l) => l.action)
    .filter((l) => {
      const k = `${l.boot} ${l.at} ${l.action} ${l.id}`;
      return seen.has(k) ? false : seen.add(k);
    });
  const running = new Map<string, Map<string, string>>();
  let boot = "";
  let starts = 0;
  for (const e of events) {
    if (e.boot !== boot) {
      running.clear();
      boot = e.boot;
    }
    if (e.action === "gap")
      fail(
        "systemd's log was interrupted during this test, so it proves nothing about versions running together. Run it again.",
      );
    if (!e.app) fail(`the witness could not tell which app container ${e.id} belongs to`);
    const now = running.get(e.app) ?? new Map<string, string>();
    running.set(e.app, now);
    if (e.action === "die") now.delete(e.id!);
    else {
      now.set(e.id!, e.op!);
      starts++;
      if (now.size > 1) fail(`two versions of ${e.app} ran together: releases ${[...now.values()]}`);
    }
  }
  assert(starts > 0, "the witness saw no container start");
  return starts;
}

/** Exactly the live containers, each with automatic restart on. */
export async function assertContainers(apps: string[]) {
  const expected = apps.map(idOf);
  for (let i = 0; ; i++)
    try {
      return await containersAre(expected);
    } catch (e) {
      if (i >= 10) throw e;
      await sleep(500);
    }
}

/** Every image of a release that is kept has its own container that never ran, and there are no others. */
export async function assertImagesHeld() {
  const jobs = new Set((await sql<{ id: number }>("SELECT id FROM ops WHERE kind='job'")).map((r) => `r${r.id}`));
  const lines = (text: string) => text.split("\n").filter(Boolean).sort();
  const images = lines(await vm("docker images avps-keep --format '{{.Tag}}'")).filter((t) => !jobs.has(t));
  const holders = lines(
    await vm(
      `docker ps -aq --filter label=avps.image | xargs -r docker inspect --format 'r{{index .Config.Labels "avps.image"}} {{.Config.Image}} {{.State.Status}} {{.HostConfig.RestartPolicy.Name}}'`,
    ),
  );
  const want = images.map((t) => `${t} avps-keep:${t} created no`);
  assert(JSON.stringify(holders) === JSON.stringify(want), `images are held by [${holders}], expected [${want}]`);
}

async function containersAre(expected: string[]) {
  const out = await vm(
    `docker ps -aq --filter label=avps.app | xargs -r docker inspect --format "{{index .Config.Labels \\"avps.app\\"}} {{.State.Running}} {{.HostConfig.RestartPolicy.Name}}"`,
  );
  const got = out.split("\n").filter(Boolean).sort();
  const want = expected.map((a) => `${a} true always`).sort();
  assert(JSON.stringify(got) === JSON.stringify(want), `containers are [${got}], expected [${want}]`);
  await assertImagesHeld();
}
