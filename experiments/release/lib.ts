import { homedir } from "node:os";
export const IP = process.env.VM_IP ?? "192.168.64.2";
export const HOSTD = `http://${IP}:8790`;
const SSH = ["ssh", "-F", `${homedir()}/.lima/avps/ssh.config`, "-o", "ControlPath=none", "-o", "ControlMaster=no", "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=3", "-o", "ServerAliveCountMax=3", "lima-avps"];
export const sleep = (ms: number) => Bun.sleep(ms);

export async function vm(command: string) {
  const p = Bun.spawn([...SSH, "sudo", "bash", "-c", `'${command.replaceAll("'", `'\\''`)}'`], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`vm: ${command.slice(0, 80)}: ${err.slice(-400)}`);
  return out.trim();
}

const images = new Map<string, string>();
/** Build a version of the test app in the VM; returns its image ID. */
export async function image(version: string, behavior = "good", schema = 1) {
  const key = `${version}/${behavior}/${schema}`;
  if (!images.has(key)) {
    const id = await vm(`cd /opt/avps/app && docker build -q --build-arg VERSION=${version} --build-arg BEHAVIOR=${behavior} --build-arg SCHEMA=${schema} . && sync`);
    images.set(key, id.split("\n").at(-1)!);
  }
  return images.get(key)!;
}

export type Spec = { app: string; domain: string; image: string; volume?: boolean; healthMs?: number };
export type OpView = { id: number; phase: string; error: string | null; settled: boolean };
const post = async (path: string, body: unknown) => {
  const r = await fetch(HOSTD + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(240_000) });
  return { status: r.status, body: (await r.json()) as any };
};
export const release = (spec: Spec, requestId: string = crypto.randomUUID()) => post("/release", { requestId, spec });
export const remove = (spec: Spec, requestId: string = crypto.randomUUID()) => post("/delete", { requestId, spec });
export const failpoint = (at?: string, action?: string) => post("/debug/failpoint", { at, action });
export const resume = () => post("/debug/resume", {});
export const paused = async () => ((await (await fetch(HOSTD + "/debug/paused")).json()) as { at: string | null }).at;

/** Wait until hostd has recovered and has no unfinished work. */
export async function settled(timeoutMs = 90_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(HOSTD + "/state", { signal: AbortSignal.timeout(1500) });
      if (r.ok) {
        const s = (await r.json()) as { ops: OpView[]; busy: number; apps: any[]; domains: any[]; volumes: any[] };
        if (s.busy === 0 && s.ops.every((o) => o.settled)) return s;
      }
    } catch {}
    if (Date.now() > until) throw new Error("hostd did not settle in time");
    await sleep(100);
  }
}

export type Answer = { start: number; end: number; status: number; app: string | null; version: string | null; error?: string };
export async function ask(domain: string, path = "/", init: RequestInit = {}, timeout = 8000): Promise<Answer & { body: string }> {
  const start = performance.now();
  try {
    const r = await fetch(`http://${IP}${path}`, { ...init, headers: { host: domain }, signal: AbortSignal.timeout(timeout) });
    const body = await r.text();
    return { start, end: performance.now(), status: r.status, app: r.headers.get("x-app"), version: r.headers.get("x-version"), body };
  } catch (e) {
    return { start, end: performance.now(), status: 0, app: null, version: null, error: `${(e as { code?: string }).code ?? ""} ${(e as Error).message}`.trim(), body: "" };
  }
}

/** Visitors: steady reads, plus writes with unique IDs for apps that have a volume. */
export class Visitors {
  answers: Answer[] = [];
  acked = new Set<string>();
  unsure = new Set<string>();
  private stopped = false;
  private open = new Set<Promise<void>>();
  constructor(readonly domain: string, perSecond: number, writesPerSecond = 0) {
    void this.loop(perSecond, async () => { this.answers.push(await ask(domain)); });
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
  async stop() { this.stopped = true; await Promise.all(this.open); }
}

export function fail(message: string): never { throw new Error(message); }
export function assert(ok: unknown, message: string): asserts ok { if (!ok) fail(message); }

/** Answers must never go back to an older version, or come from a version that was not allowed. */
export function assertVersions(answers: Answer[], app: string, allowed: string[]) {
  let firstNew = Infinity;
  for (const a of answers) if (a.version === allowed[1]) firstNew = Math.min(firstNew, a.end);
  for (const a of answers) {
    if (a.app && a.app !== app) fail(`${a.app} answered a request for ${app}`);
    if (a.version && !allowed.includes(a.version)) fail(`a visitor reached ${a.version}; allowed: ${allowed}`);
    if (allowed.length > 1 && a.version === allowed[0] && a.start > firstNew) fail(`${allowed[0]} answered after ${allowed[1]} was live`);
  }
}

export async function assertRows(domain: string, visitors: { acked: Set<string>; unsure: Set<string> }) {
  const a = await ask(domain, "/rows", {}, 5000);
  assert(a.status === 200, `reading rows gave ${a.status}`);
  const rows = new Set((JSON.parse(a.body) as { rows: string[] }).rows);
  for (const id of visitors.acked) if (!rows.has(id)) fail(`lost a confirmed write (${visitors.acked.size} confirmed, ${rows.size} present)`);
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
  const good = answers.filter((a) => a.version).map((a) => a.end).sort((x, y) => x - y);
  let gap = 0;
  for (let i = 1; i < good.length; i++) gap = Math.max(gap, good[i]! - good[i - 1]!);
  return Math.round(gap);
}

/** From Docker's own events: were two containers of one app ever running together? */
export async function assertNeverTwo() {
  type Line = { boot: string; at?: number; action?: string; app?: string; op?: string };
  const text = await vm("cat /var/lib/avps-witness.jsonl");
  // A power cut in the middle of an append can leave empty bytes. Anything else unreadable is an error.
  const lines = text.split("\n").map((l) => l.replaceAll("\0", "")).filter(Boolean).map((l) => JSON.parse(l) as Line);
  const seen = new Set<string>();
  const events = lines.filter((l) => l.action).filter((l) => { const k = JSON.stringify(l); return seen.has(k) ? false : seen.add(k); });
  const running = new Map<string, Set<string>>();
  let boot = "";
  let starts = 0;
  for (const e of events) {
    if (e.boot !== boot) { running.clear(); boot = e.boot; }
    const set = running.get(e.app!) ?? new Set<string>();
    running.set(e.app!, set);
    if (e.action === "die") set.delete(e.op!);
    else { set.add(e.op!); starts++; if (set.size > 1) fail(`two versions of ${e.app} ran together: releases ${[...set]}`); }
  }
  return starts;
}

/** Exactly the live containers, each with automatic restart on. */
export async function assertContainers(expected: string[]) {
  const out = await vm(`docker ps -aq --filter label=avps.app | xargs -r docker inspect --format "{{index .Config.Labels \\"avps.app\\"}} {{.State.Running}} {{.HostConfig.RestartPolicy.Name}}"`);
  const got = out.split("\n").filter(Boolean).sort();
  const want = expected.map((a) => `${a} true always`).sort();
  assert(JSON.stringify(got) === JSON.stringify(want), `containers are [${got}], expected [${want}]`);
}
