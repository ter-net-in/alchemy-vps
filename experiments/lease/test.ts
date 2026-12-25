// Runs the 1b tests: real, separate Alchemy CLI processes against the lease server in the VM.  bun test.ts [name ...]
import { homedir } from "node:os";
import { mkdirSync } from "node:fs";
const IP = process.env.VM_IP ?? "192.168.64.3";
const SERVER = `http://${IP}:8791`;
const OTHER = `http://${IP}:8792`;
const ALCHEMY = process.env.ALCHEMY_BIN ?? `${import.meta.dir}/../../node_modules/alchemy/bin/alchemy.js`;
const sleep = Bun.sleep;
function assert(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }

async function vm(command: string) {
  const p = Bun.spawn(["ssh", "-F", `${homedir()}/.lima/avps2/ssh.config`, "lima-avps2", "sudo", "bash", "-c", `'${command.replaceAll("'", `'\\''`)}'`], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code) throw new Error(`vm: ${err.slice(-300)}`);
  return out.trim();
}
const sql = async <T = any>(query: string, server = SERVER) => (await (await fetch(`${server}/debug/sql`, { method: "POST", body: query })).json()) as T[];
const failpoint = (name: string) => fetch(`${SERVER}/debug/failpoint`, { method: "POST", body: name });
async function up() { for (let i = 0; i < 100; i++) { try { if ((await fetch(`${SERVER}/version`)).ok && (await fetch(`${OTHER}/version`)).ok) return; } catch {} await sleep(100); } throw new Error("server is down"); }
async function reset() {
  await vm("systemctl stop leased leased-other; rm -f /var/lib/leased/leased.sqlite* /var/lib/leased-other/leased.sqlite*; systemctl start leased leased-other");
  await up();
}

/** One Alchemy CLI process. The environment is a person's terminal, or CI when there is no terminal. */
class Cli {
  text = "";
  private p;
  constructor(readonly name: string, args: string[], o: { version?: string; env?: Record<string, string>; tty?: boolean } = {}) {
    const add = (d: Uint8Array) => { this.text += new TextDecoder().decode(d).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, ""); };
    this.p = Bun.spawn(["bun", ALCHEMY, ...args], {
      cwd: process.env.STACK_DIR ?? import.meta.dir,
      env: {
        PATH: process.env.PATH!, HOME: process.env.HOME!, TERM: "xterm-256color", ALCHEMY_TELEMETRY_DISABLED: "1", ALCHEMY_STATE_PASSPHRASE: "test-pass",
        CLIENT_NAME: name, APP_VERSION: o.version ?? "v1", SERVER, ...o.env,
      },
      ...(o.tty ? { terminal: { cols: 120, rows: 40, data: (_t: unknown, d: Uint8Array) => add(d) } } : { stdout: "pipe" as const, stderr: "pipe" as const }),
    } as any) as any;
    if (!o.tty) for (const s of [this.p.stdout, this.p.stderr] as ReadableStream<Uint8Array>[]) void (async () => { for await (const d of s as any) add(d); })();
  }
  async sees(pattern: RegExp, timeout = 15_000) {
    const until = Date.now() + timeout;
    while (!pattern.test(this.text)) { assert(Date.now() < until, `${this.name} never printed ${pattern}:\n${this.text.slice(-800)}`); await sleep(30); }
  }
  type(keys: string) { this.p.terminal!.write(keys); }
  signal(s: "SIGKILL" | "SIGTERM" | "SIGINT") { this.p.kill(s); }
  /** Uses the system's kill: Bun 1.3 on macOS does not deliver SIGSTOP. */
  freeze() {
    Bun.spawnSync(["kill", "-STOP", String(this.p.pid)]);
    const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(this.p.pid)]).stdout.toString();
    assert(state.startsWith("T"), `${this.name} is not frozen (${state.trim()})`);
  }
  wake() { Bun.spawnSync(["kill", "-CONT", String(this.p.pid)]); }
  async exit(timeout = 60_000): Promise<number> {
    const code = await Promise.race([this.p.exited, sleep(timeout).then(() => "timeout" as const)]);
    if (code === "timeout") { this.p.kill("SIGKILL"); throw new Error(`${this.name} did not exit:\n${this.text.slice(-800)}`); }
    await sleep(30);
    return code as number;
  }
}
const PROMPT = /Deploy\?[\s\S]*confirm/;
const deploy = (name: string, version: string, stage = "prod") => new Cli(name, ["deploy", "--stage", stage, "--yes"], { version });
async function waiting(name: string, version: string, stage = "prod") {
  const c = new Cli(name, ["deploy", "--stage", stage], { version, tty: true });
  await c.sees(PROMPT);
  await sleep(1000); // the prompt first asks the terminal about its features
  return c;
}
const ok = async (c: Cli) => { const code = await c.exit(); assert(code === 0, `${c.name} exited ${code}:\n${c.text.slice(-900)}`); return c; };
const refused = async (c: Cli, why: RegExp) => { const code = await c.exit(); assert(code !== 0, `${c.name} was not refused:\n${c.text.slice(-600)}`); assert(why.test(c.text), `${c.name} gave another reason:\n${c.text.slice(-900)}`); };
const leases = () => sql<{ number: number; token: string; client: string; stage: string }>("SELECT * FROM leases");
const lastLease = async () => (await sql<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name='leases'"))[0]?.seq ?? 0;
const live = async (stage = "prod") => (await sql<{ version: string }>(`SELECT version FROM live WHERE stage='${stage}'`))[0]?.version;
const requests = (client: string) => sql<{ id: number; at: number; method: string; path: string; status: number }>(`SELECT * FROM requests WHERE client='${client}' ORDER BY id`);
const dump = async (server = SERVER) => JSON.stringify([await sql("SELECT * FROM state", server), await sql("SELECT * FROM outputs", server), await sql("SELECT * FROM live", server), await sql("SELECT * FROM releases", server)]);
const YES = "\r"; // "Deploy" is selected
const NO = "\x1b[C"; // right arrow to "Cancel", then Enter

const tests: Record<string, () => Promise<unknown>> = {
  async "1-waiting-for-approval"() {
    await reset();
    const a = await waiting("A1", "a");
    const started = Date.now();
    await refused(deploy("B1", "b"), /another deploy \(A1\) holds/);
    const b = await requests("B1");
    assert(b.every((r) => r.path === "/identity" || r.path === "/lease"), `B read the state before it was refused: ${JSON.stringify(b)}`);
    await ok(deploy("B1s", "b", "staging"));
    await sleep(18_000 - (Date.now() - started));
    await refused(deploy("B1x", "b"), /another deploy \(A1\) holds/);
    a.type(YES); await ok(a);
    assert((await live()) === "a" && (await live("staging")) === "b", "wrong versions are live");
    await ok(deploy("B1y", "b"));
    return { waitedMs: 18_000, bRequests: b.map((r) => `${r.path} ${r.status}`) };
  },
  async "2-read-only-commands"() {
    await reset();
    await ok(deploy("S2", "v1"));
    const a = await waiting("A2", "v2");
    const before = [await dump(), await lastLease()];
    const run: string[] = [];
    for (const [i, args] of [["plan", "--stage", "prod"], ["deploy", "--dry-run", "--stage", "prod"], ["state", "list"], ["state", "read", "Lease/prod/api"]].entries()) {
      const c = await ok(new Cli(`R2${i}`, args, { version: "v3" }));
      assert(!c.text.includes("planted-secret"), "a secret was printed");
      if (i < 2) assert(/1 to update/.test(c.text), "the plan is wrong");
      const writes = (await requests(`R2${i}`)).filter((r) => r.method !== "GET");
      assert(!writes.length, `${args.join(" ")} wrote: ${JSON.stringify(writes)}`);
      run.push(args.join(" "));
    }
    assert(JSON.stringify(before) === JSON.stringify([await dump(), await lastLease()]), "something changed");
    a.type(YES); await ok(a);
    return run;
  },
  async "3-lease-released"() {
    await reset();
    const none = async (what: string) => { assert((await leases()).length === 0, `${what} left the lease behind`); };
    const decline = await waiting("A3d", "v1"); decline.type(NO); await sleep(300); decline.type("\r"); assert((await decline.exit()) !== 0, "declined, but exit 0"); await none("declining");
    const cancel = await waiting("A3c", "v1"); cancel.type("\x03"); assert((await cancel.exit()) !== 0, "cancelled, but exit 0"); await none("cancelling");
    const term = await waiting("A3t", "v1"); term.signal("SIGTERM"); await term.exit(); await none("SIGTERM");
    const failing = deploy("A3f", "fail"); assert((await failing.exit()) !== 0, "failed, but exit 0"); await none("failing");
    assert((await live()) === undefined, "something went live");
    await ok(deploy("A3s", "v1")); await none("succeeding");
    const killed = await waiting("A3k", "v2"); killed.signal("SIGKILL"); await killed.exit();
    const at = Date.now();
    await refused(deploy("B3", "v3"), /another deploy \(A3k\) holds/);
    for (;;) { const c = deploy("B3b", "v3"); if ((await c.exit()) === 0) break; assert(Date.now() - at < 12_000, "the lease never expired"); }
    assert((await live()) === "v3", "B did not deploy");
    return { freeAfterKillMs: Date.now() - at };
  },
  async "4-frozen-client"() {
    await reset();
    // Frozen while it waits for approval.
    const a = await waiting("A4", "a");
    const old = (await leases())[0]!;
    a.freeze(); await sleep(7000);
    await ok(deploy("B4", "b"));
    const after = await dump();
    a.wake(); a.type(YES);
    await refused(a, /lost|do not hold|has ended/);
    assert((await dump()) === after, "the frozen client changed something");
    // Frozen in the middle of applying.
    const c = deploy("A4b", "slow-a");
    for (let i = 0; !(await sql("SELECT 1 FROM releases WHERE done=0")).length; i++) { assert(i < 200, "no release"); await sleep(50); }
    c.freeze(); await sleep(10_500);
    await ok(deploy("B4b", "b2"));
    const after2 = await dump();
    c.wake();
    await refused(c, /lost|do not hold|has ended/);
    assert((await dump()) === after2 && (await live()) === "b2", "the frozen client changed something");
    // The old lease, used directly, before and after a restart of the server, and after its stage is gone.
    const raw = async () => {
      const h = { authorization: "Bearer test-token", "content-type": "application/json", "x-avps-client": "RAW", "x-avps-leases": JSON.stringify([{ number: old.number, token: old.token }]) };
      const s = "/state/stacks/Lease/stages/prod";
      const tries: [string, string, unknown?][] = [
        ["PUT", `${s}/resources/api`, { status: "created" }], ["DELETE", `${s}/resources/api`], ["PUT", `${s}/output`, {}], ["DELETE", "/state/stacks/Lease?stage=prod"], ["DELETE", "/state/stacks/Lease"],
        ["POST", "/releases", { key: "raw", stack: "Lease", stage: "prod", app: "api", version: "evil" }], ["POST", "/live/delete", { stack: "Lease", stage: "prod", app: "api" }],
        ["POST", "/lease/renew", { number: old.number, token: old.token }],
      ];
      const statuses = [];
      for (const [method, path, body] of tries) statuses.push((await fetch(SERVER + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined })).status);
      return statuses;
    };
    const first = await raw();
    await vm("systemctl kill --kill-whom=main -s KILL leased"); await up();
    const second = await raw();
    assert([...first, ...second].every((x) => x === 409), `an old lease was accepted: ${first} / ${second}`);
    assert((await dump()) === after2, "an old lease changed something");
    const highest = await lastLease();
    await ok(new Cli("D4", ["destroy", "--stage", "prod", "--yes"]));
    await ok(deploy("E4", "e"));
    assert((await lastLease()) > highest, "a lease number was used again");
    return { rejectedDirectWrites: first.length + second.length };
  },
  async "5-client-disappears"() {
    await reset();
    await ok(deploy("S5", "v1"));
    // A is killed during an accepted release that takes longer than its lease.
    const a = deploy("A5", "slow-v2");
    for (let i = 0; !(await sql("SELECT 1 FROM releases WHERE done=0")).length; i++) { assert(i < 200, "no release"); await sleep(50); }
    a.signal("SIGKILL"); await a.exit();
    await sleep(6500); // the lease is over, the release is not
    assert((await sql("SELECT 1 FROM releases WHERE done=0")).length === 1, "the release ended too early for this test");
    const b = await ok(deploy("B5", "slow-v2"));
    const requestsOfB = await requests("B5");
    const busy = requestsOfB.filter((r) => r.status === 423).length;
    const firstRead = requestsOfB.find((r) => r.path.startsWith("/state") || r.path === "/live")!;
    const slow = await sql<{ done: number }>("SELECT done FROM releases WHERE version='slow-v2'");
    assert(slow.length === 1, "the release was done twice");
    assert(busy > 0 && firstRead.at >= slow[0]!.done, "B planned before the release had settled"); // both times are the server's
    const empty = async (version: string) => { const p = await ok(new Cli("P5", ["plan", "--stage", "prod"], { version })); assert(/no changes/.test(p.text), `the next plan is not empty:\n${p.text}`); };
    await empty("slow-v2");
    void b;
    // The server dies after the release is done but before it answers; then in the middle of the release.
    for (const [point, version] of [["die-before-answer", "v3"], ["die-during-release", "v4"]] as const) {
      await failpoint(point);
      await ok(deploy("A5b", version));
      assert((await sql(`SELECT * FROM releases WHERE version='${version}'`)).length === 1 && (await live()) === version, `${point}: released more than once`);
      await empty(version);
    }
    return { bWaitedForSettling: `${busy} polls` };
  },
  async "6-destroy-and-state-delete"() {
    await reset();
    await ok(deploy("S6", "v1")); await ok(deploy("S6s", "v1", "staging")); await ok(deploy("S6t", "v1", "test"));
    const a = await waiting("A6", "v2");
    const before = await dump();
    await refused(new Cli("B6", ["destroy", "--stage", "prod", "--yes"]), /another deploy \(A6\) holds/);
    await refused(new Cli("B6b", ["state", "delete", "-r", "Lease/prod"]), /another deploy \(A6\) holds/);
    await refused(new Cli("B6c", ["state", "delete", "Lease/prod/api"]), /another deploy \(A6\) holds/);
    await refused(new Cli("B6d", ["state", "delete", "-r", "Lease"]), /another deploy \(A6\) holds/);
    assert((await dump()) === before, "a refused delete removed something");
    await ok(new Cli("B6e", ["state", "delete", "-r", "Lease/staging"])); // another stage is free
    await ok(new Cli("B6f", ["destroy", "--stage", "test", "--yes"]));
    const stages = async () => (await sql<{ stage: string }>("SELECT DISTINCT stage FROM state")).map((r) => r.stage).join();
    assert((await stages()) === "prod", `left: ${await stages()}`);
    a.type(YES); await ok(a);
    await ok(new Cli("B6g", ["destroy", "--stage", "prod", "--yes"]));
    assert((await stages()) === "" && (await live()) === undefined, "destroy left something");
    assert((await leases()).length === 0, "a lease was left");
    return "refused 4 times, allowed on free stages";
  },
  async "7-dev-and-wrong-server"() {
    await reset();
    await ok(deploy("S7", "v1"));
    const before = [await dump(), await dump(OTHER)];
    const d = new Cli("D7", ["dev", "--stage", "prod"], { version: "v2", tty: true });
    await sleep(6000); d.signal("SIGINT"); await Promise.race([d.exit(8000).catch(() => {}), sleep(8000)]);
    assert(!(await requests("D7")).length, `dev contacted the server: ${JSON.stringify(await requests("D7"))}`);
    assert(/does not touch your server/.test(d.text), `dev gave no reason:\n${d.text.slice(-900)}`);
    await refused(new Cli("W7", ["deploy", "--stage", "prod", "--yes"], { version: "v2", env: { SERVER_ID: "vps_wrong" } }), /this is server vps_test1, but the code expects vps_wrong/);
    assert((await requests("W7")).every((r) => r.path === "/identity"), "a wrong serverId got past the first check");
    // State on one server, providers of another: for an update and for a first deploy.
    await refused(new Cli("M7", ["deploy", "--stage", "prod", "--yes"], { version: "v2", env: { OTHER_SERVER: OTHER } }), /different servers/);
    await refused(new Cli("M7b", ["deploy", "--stage", "new", "--yes"], { version: "v2", env: { OTHER_SERVER: OTHER } }), /different servers/);
    assert(JSON.stringify(before) === JSON.stringify([await dump(), await dump(OTHER)]), "a mismatch changed something");
    await refused(new Cli("N7", ["deploy", "--stage", "prod", "--yes"], { version: "v2", env: { ALCHEMY_STATE_PASSPHRASE: "" } }), /passphrase/i);
    assert((await vm("grep -c planted-secret /var/lib/leased/leased.sqlite* || true")).split("\n").every((l) => l.endsWith(":0")), "the planted secret is on the server");
    return "no contact from dev; mismatches changed nothing; planted secret not on the server";
  },
  async "9-clock-jumps"() {
    // Not in the spec: the server corrects its clock while a deploy holds a lease.
    await reset();
    try {
      await vm("timedatectl set-ntp false");
      const a = await waiting("A9", "a");
      await vm("date -s '+2 hours' >/dev/null"); await sleep(3000);
      await refused(deploy("B9", "b"), /another deploy \(A9\) holds/);
      a.type(YES); await ok(a);
      const dead = await waiting("A9k", "c"); dead.signal("SIGKILL"); await dead.exit();
      await vm("date -s '-3 hours' >/dev/null");
      await sleep(7000);
      await ok(deploy("B9b", "b"));
    } finally { await vm("date -s '+1 hour' >/dev/null; timedatectl set-ntp true"); }
    return "a jump of +2 h kept the lock; -3 h did not keep a dead one";
  },
  async "8-same-instant"() {
    // Not in the spec: five deploys of one stage start together, five times.
    await reset();
    for (let round = 1; round <= 5; round++) {
      const all = Array.from({ length: 5 }, (_, i) => deploy(`C8${i}`, `r${round}c${i}`));
      const codes = await Promise.all(all.map((c) => c.exit()));
      const winners = codes.filter((c) => c === 0).length;
      assert(winners === 1, `${winners} deploys won in round ${round}`);
      assert((await live()) === `r${round}c${codes.indexOf(0)}`, "a loser went live");
    }
    assert((await sql("SELECT 1 FROM releases")).length === 5, "a loser released something");
    return "one winner in each of 5 rounds of 5";
  },
};

const wanted = process.argv.slice(2);
const results = process.env.RESULTS ?? "results";
mkdirSync(`${import.meta.dir}/${results}`, { recursive: true });
let failures = 0;
for (const [name, run] of Object.entries(tests)) {
  if (wanted.length && !wanted.some((w) => name.startsWith(w))) continue;
  const at = Date.now();
  let record: Record<string, unknown>;
  try { record = { name, pass: true, result: await run() }; } catch (e) { failures++; record = { name, pass: false, error: (e as Error).message }; }
  record.seconds = Math.round((Date.now() - at) / 1000);
  await Bun.write(`${import.meta.dir}/${results}/${name}.json`, JSON.stringify(record, null, 2) + "\n");
  console.log(record.pass ? "PASS" : "FAIL", name, `${record.seconds}s`, record.pass ? JSON.stringify(record.result) : record.error);
}
process.exit(failures ? 1 : 0);
