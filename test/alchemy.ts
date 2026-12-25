// Real, separate Alchemy CLI processes against the real hostd: locks, lost clients, rollbacks.
//   KEEP=1 VM=avps2 VM_IP=192.168.64.3 bash test/prepare.sh 6000 && VM=avps2 VM_IP=192.168.64.3 bun test/alchemy.ts
// Test 7 also needs a second server: OTHER_IP=... OTHER_VM=...
import { Connection } from "../src/connection.ts";
import { Cli, deploy, ok, refused, SERVER_ID, waiting } from "./cli.ts";
import { api, ask, assert, cli, failpoint, reset, settled, sleep, sql, suite, target, vm } from "./lib.ts";

const SLOW = { START_MS: "9000" }; // longer than a lock lasts

const leases = () => sql<{ number: number; token: string; client: string; stage: string }>("SELECT * FROM leases");

const lastLease = async () =>
  (await sql<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name='leases'"))[0]?.seq ?? 0;

const live = async (stage = "prod") =>
  (
    await sql<{ version: string }>(
      `SELECT json_extract(ops.spec, '$.env.VERSION') AS version FROM apps JOIN ops ON ops.id=apps.current WHERE ops.stage='${stage}'`,
    )
  )[0]?.version;

const busy = async () => (await sql("SELECT 1 FROM ops WHERE phase NOT IN ('failed','succeeded','deleted')")).length;

const releasesOf = (version: string) =>
  sql<{ id: number; phase: string }>(
    `SELECT id, phase FROM ops WHERE json_extract(spec, '$.env.VERSION')='${version}'`,
  );

interface Request {
  client: string;
  method: string;
  path: string;
  status: number;
  at: number;
}

const requests = async (client: string) =>
  (await api.call<Request[]>("POST", "/debug/requests", {})).filter((r) => r.client === client);

const dump = async () =>
  JSON.stringify([
    await sql("SELECT * FROM state"),
    await sql("SELECT * FROM outputs"),
    await sql("SELECT * FROM apps"),
    await sql("SELECT id, phase, error FROM ops"),
  ]);

const reads = (r: Request) => r.method === "GET" || r.path === "/apps/compare";

const YES = "\r"; // "Deploy" is selected
const NO = "\x1b[C"; // right arrow to "Cancel", then Enter

await suite("alchemy", {
  async "1-waiting-for-approval"() {
    await reset();
    const a = await waiting("A1", "a");
    const started = Date.now();
    await refused(deploy("B1", "b"), /another deploy \(A1\) holds/);
    const b = await requests("B1");
    assert(
      b.every((r) => r.path === "/version" || r.path === "/identity" || r.path === "/lease"),
      `B read the state before it was refused: ${JSON.stringify(b)}`,
    );
    await ok(deploy("B1s", "b", "staging"));
    await sleep(18_000 - (Date.now() - started));
    await refused(deploy("B1x", "b"), /another deploy \(A1\) holds/);
    a.type(YES);
    await ok(a);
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
    for (const [i, args] of [
      ["plan", "--stage", "prod"],
      ["deploy", "--dry-run", "--stage", "prod"],
      ["state", "list"],
      ["state", "read", "Test/prod/api"],
    ].entries()) {
      const c = await ok(new Cli(`R2${i}`, args, { version: "v3" }));
      assert(!c.text.includes("planted-secret"), "a secret was printed");
      if (i < 2) assert(/1 to update/.test(c.text), "the plan is wrong");
      const writes = (await requests(`R2${i}`)).filter((r) => !reads(r));
      assert(!writes.length, `${args.join(" ")} wrote: ${JSON.stringify(writes)}`);
      run.push(args.join(" "));
    }
    assert(JSON.stringify(before) === JSON.stringify([await dump(), await lastLease()]), "something changed");
    a.type(YES);
    await ok(a);
    return run;
  },

  async "3-lease-released"() {
    await reset();

    const none = async (what: string) => {
      assert((await leases()).length === 0, `${what} left the lease behind`);
    };

    const decline = await waiting("A3d", "v1");
    decline.type(NO);
    await sleep(300);
    decline.type("\r");
    assert((await decline.exit()) !== 0, "declined, but exit 0");
    await none("declining");
    const cancel = await waiting("A3c", "v1");
    cancel.type("\x03");
    assert((await cancel.exit()) !== 0, "cancelled, but exit 0");
    await none("cancelling");
    const term = await waiting("A3t", "v1");
    term.signal("SIGTERM");
    await term.exit();
    await none("SIGTERM");
    const failing = deploy("A3f", "v0", "prod", { BEHAVIOR: "crash" });
    assert((await failing.exit()) !== 0, "failed, but exit 0");
    await none("failing");
    assert(
      /failed and was undone: the new version stopped by itself/.test(failing.text),
      `no reason was given:\n${failing.text.slice(-600)}`,
    );
    assert((await live()) === undefined, "something went live");
    await ok(deploy("A3s", "v1"));
    await none("succeeding");
    const killed = await waiting("A3k", "v2");
    killed.signal("SIGKILL");
    await killed.exit();
    const at = Date.now();
    await refused(deploy("B3", "v3"), /another deploy \(A3k\) holds/);
    for (;;) {
      const c = deploy("B3b", "v3");
      if ((await c.exit()) === 0) break;
      assert(Date.now() - at < 12_000, "the lease never expired");
    }
    assert((await live()) === "v3", "B did not deploy");
    return { freeAfterKillMs: Date.now() - at };
  },

  async "4-frozen-client"() {
    await reset();
    // Frozen while it waits for approval.
    const a = await waiting("A4", "a");
    const old = (await leases())[0]!;
    a.freeze();
    await sleep(7000);
    await ok(deploy("B4", "b"));
    const after = await dump();
    a.wake();
    a.type(YES);
    await refused(a, /lost|do not hold|has ended/);
    assert((await dump()) === after, "the frozen client changed something");
    // Frozen in the middle of applying.
    const c = deploy("A4b", "slow-a", "prod", SLOW);
    for (let i = 0; !(await busy()); i++) {
      assert(i < 200, "no release");
      await sleep(50);
    }
    c.freeze();
    await sleep(10_500);
    await ok(deploy("B4b", "b2"));
    const after2 = await dump();
    c.wake();
    await refused(c, /lost|do not hold|has ended/);
    assert((await dump()) === after2 && (await live()) === "b2", "the frozen client changed something");

    // The old lease, used directly, before and after a restart of the server, and after its stage is gone.
    const raw = async () => {
      const c = new Connection(target, "RAW");
      c.leases.set("old", { number: old.number, token: old.token });
      const s = "/state/stacks/Test/stages/prod";
      const ref = { stack: "Test", stage: "prod", app: "api" };
      const spec = JSON.parse((await sql<{ spec: string }>("SELECT spec FROM ops ORDER BY id DESC LIMIT 1"))[0]!.spec);
      const tries: [string, string, unknown?][] = [
        ["PUT", `${s}/resources/api`, { status: "created" }],
        ["DELETE", `${s}/resources/api`],
        ["PUT", `${s}/output`, {}],
        ["DELETE", "/state/stacks/Test?stage=prod"],
        ["DELETE", "/state/stacks/Test"],
        ["POST", "/apps/release", { key: "raw", ref, spec: { ...spec, secrets: {} } }],
        ["POST", "/apps/rollback", { key: "raw2", ref }],
        ["POST", "/apps/delete", { key: "raw3", ref }],
        ["POST", "/lease/renew", { number: old.number, token: old.token }],
      ];
      const statuses = [];
      for (const [method, path, body] of tries)
        statuses.push(
          (await c.fetch(`http://x${path}`, { method, body: body ? JSON.stringify(body) : undefined })).status,
        );
      c.close();
      return statuses;
    };

    const first = await raw();
    await vm("systemctl kill --kill-whom=main -s KILL avps-hostd");
    await settled();
    const second = await raw();
    assert(
      [...first, ...second].every((x) => x === 409),
      `an old lease was accepted: ${first} / ${second}`,
    );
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
    const a = deploy("A5", "slow-v2", "prod", SLOW);
    for (let i = 0; !(await busy()); i++) {
      assert(i < 200, "no release");
      await sleep(50);
    }
    a.signal("SIGKILL");
    await a.exit();
    await sleep(6500); // the lock is over, the release is not
    assert(await busy(), "the release ended too early for this test");
    await ok(deploy("B5", "slow-v2", "prod", SLOW));
    const ofB = await requests("B5");
    const waited = ofB.filter((r) => r.path === "/lease" && r.status === 423).length;
    const got = ofB.findIndex((r) => r.path === "/lease" && r.status === 200);
    const read = ofB.findIndex((r) => r.path.startsWith("/state") || r.path.startsWith("/apps"));
    assert(waited > 0 && read > got, "B planned before the release had settled");
    assert((await releasesOf("slow-v2")).length === 1, "the release was done twice");

    const empty = async (version: string, env = {}) => {
      const p = await ok(new Cli("P5", ["plan", "--stage", "prod"], { version, env }));
      assert(/no changes/.test(p.text), `the next plan is not empty:\n${p.text}`);
    };

    await empty("slow-v2", SLOW);
    // hostd dies after the release was decided, or after it was done, but before it answers.
    for (const [point, version] of [
      ["after:commit", "v3"],
      ["after:finish", "v4"],
    ] as const) {
      await failpoint(point, "kill-hostd");
      await ok(deploy("A5b", version));
      assert(
        (await releasesOf(version)).length === 1 && (await live()) === version,
        `${point}: released more than once`,
      );
      await empty(version);
    }
    // hostd dies before the decision: the old version comes back, the deploy says so, and trying again works.
    await failpoint("before:check-new", "kill-hostd");
    const lost = deploy("A5c", "v5");
    assert(
      (await lost.exit()) !== 0 && /failed and was undone: interrupted/.test(lost.text),
      `no clear failure:\n${lost.text.slice(-600)}`,
    );
    assert((await live()) === "v4", "the old version did not come back");
    await ok(deploy("A5d", "v5"));
    await empty("v5");
    // The whole server restarts during a release, after the decision. The deploy waits for it.
    await failpoint("after:commit", "power-loss");
    await ok(deploy("A5e", "v6"));
    await empty("v6");
    return { polledWhileBusy: waited };
  },

  async "6-destroy-and-state-delete"() {
    await reset();
    await ok(deploy("S6", "v1"));
    await ok(deploy("S6s", "v1", "staging"));
    await ok(deploy("S6t", "v1", "test"));
    const a = await waiting("A6", "v2");
    const before = await dump();
    await refused(new Cli("B6", ["destroy", "--stage", "prod", "--yes"]), /another deploy \(A6\) holds/);
    await refused(new Cli("B6b", ["state", "delete", "-r", "Test/prod"]), /another deploy \(A6\) holds/);
    await refused(new Cli("B6c", ["state", "delete", "Test/prod/api"]), /another deploy \(A6\) holds/);
    await refused(new Cli("B6d", ["state", "delete", "-r", "Test"]), /another deploy \(A6\) holds/);
    assert((await dump()) === before, "a refused delete removed something");
    await ok(new Cli("B6e", ["state", "delete", "-r", "Test/staging"])); // another stage is free
    await ok(new Cli("B6f", ["destroy", "--stage", "test", "--yes"]));
    const stages = async () =>
      (await sql<{ stage: string }>("SELECT DISTINCT stage FROM state")).map((r) => r.stage).join();
    assert((await stages()) === "prod", `left: ${await stages()}`);
    a.type(YES);
    await ok(a);
    await ok(new Cli("B6g", ["destroy", "--stage", "prod", "--yes"]));
    assert((await stages()) === "" && (await live()) === undefined, "destroy left something");
    assert((await leases()).length === 0, "a lease was left");
    return "refused 4 times, allowed on free stages";
  },

  async "7-dev-and-wrong-server"() {
    await reset();
    await ok(deploy("S7", "v1"));
    const before = await dump();
    const d = new Cli("D7", ["dev", "--stage", "prod"], { version: "v2", tty: true });
    await sleep(6000);
    d.signal("SIGINT");
    await Promise.race([d.exit(8000).catch(() => {}), sleep(8000)]);
    assert(!(await requests("D7")).length, `dev contacted the server: ${JSON.stringify(await requests("D7"))}`);
    assert(/does not touch your server/.test(d.text), `dev gave no reason:\n${d.text.slice(-900)}`);
    await refused(
      new Cli("W7", ["deploy", "--stage", "prod", "--yes"], { version: "v2", env: { SERVER_ID: "vps_wrong" } }),
      /this is server vps_\w+, but your code expects vps_wrong/,
    );
    assert(
      (await requests("W7")).every((r) => r.path === "/identity"),
      "a wrong serverId got past the first check",
    );
    await refused(
      new Cli("N7", ["deploy", "--stage", "prod", "--yes"], { version: "v2", env: { ALCHEMY_STATE_PASSPHRASE: "" } }),
      /passphrase/i,
    );
    await refused(
      new Cli("U7", ["deploy", "--stage", "prod", "--yes"], { version: "v2", env: { KNOWN_HOSTS: "/dev/null" } }),
      /Host key verification failed/,
    );
    await refused(
      new Cli("H7", ["deploy", "--stage", "prod", "--yes"], {
        version: "v2",
        env: { SERVER: "deploy@192.168.64.250" },
      }),
      /SSH to deploy@192.168.64.250 failed/,
    );
    let mixed = "not run: no second server given";
    if (process.env.OTHER_IP) {
      // State on one server, providers of another: for an update and for a first deploy.
      const env = { OTHER_SERVER: `deploy@${process.env.OTHER_IP}`, OTHER_SERVER_ID: process.env.OTHER_SERVER_ID! };
      await refused(new Cli("M7", ["deploy", "--stage", "prod", "--yes"], { version: "v2", env }), /different servers/);
      await refused(new Cli("M7b", ["deploy", "--stage", "new", "--yes"], { version: "v2", env }), /different servers/);
      mixed = "refused";
    }
    assert(before === (await dump()), "a mismatch changed something");
    return { mixedServers: mixed };
  },

  async "10-rollback"() {
    // The "done when" of this step: an outside rollback appears in the next plan, and the plan after the fix is empty.
    await reset();
    await ok(deploy("S10", "v1"));
    await ok(deploy("S10b", "v2"));
    const undo = (...more: string[]) => cli("rollback", "--stack", "Test", "--stage", "prod", "api", ...more);
    const plan = async (version: string) => (await ok(new Cli("P10", ["plan", "--stage", "prod"], { version }))).text;
    assert(/no changes/.test(await plan("v2")), "the plan is not empty to begin with");
    // While someone else deploys, a rollback has to wait its turn.
    const a = await waiting("A10", "v3");
    const blocked = await undo("--yes");
    assert(blocked.code !== 0 && /another deploy \(A10\) holds/.test(blocked.text), blocked.text);
    a.type(NO);
    await sleep(300);
    a.type("\r");
    await a.exit();
    assert(
      /Add --yes/.test((await undo()).text) && (await live()) === "v2",
      "a rollback without an answer did something",
    );
    const done = await undo("--yes");
    assert(done.code === 0 && /release 1 is live again/.test(done.text), done.text);
    assert((await live()) === "v1" && (await ask("prod.test")).version === "v1", "v1 is not live");
    assert(!(await leases()).length, "the rollback kept its lock");
    const seen = await plan("v2");
    assert(
      /was rolled back on the server/.test(seen) && /1 to update/.test(seen),
      `the plan does not show the rollback:\n${seen}`,
    );
    // Fix one: a new version.
    await ok(deploy("S10c", "v3"));
    assert(/no changes/.test(await plan("v3")) && (await live()) === "v3", "the plan after the fix is not empty");
    // Fix two: the code goes back to the version that is live. Nothing is started again.
    // The version that was live before v3 is v1: somebody had already gone back from v2.
    assert((await undo("--yes")).code === 0 && (await live()) === "v1", "the second rollback failed");
    const count = (await settled()).ops.length;
    assert(/already runs this version/.test(await plan("v1")), "the plan does not say that nothing will restart");
    await ok(deploy("S10d", "v1"));
    assert((await settled()).ops.length === count, "the live version was deployed again");
    assert(/no changes/.test(await plan("v1")), "the plan after the fix is not empty");
    // Someone deletes the app's container and hostd's records say otherwise: status tells.
    const status = await cli("status");
    assert(
      /Test\/prod\/api {2}https:\/\/prod.test/.test(status.text) &&
        /running/.test(status.text) &&
        !/planted/.test(status.text),
      status.text,
    );
    return "both fixes end in an empty plan";
  },

  async "12-two-apps"() {
    await reset();
    const two = { SECOND: "web.test" };
    await ok(deploy("S12", "v1", "prod", two));
    const phases = await sql<{ name: string; at: string }>("SELECT name, at FROM ops");
    assert(
      phases.length === 2 && (await ask("prod.test")).app === "api" && (await ask("web.test")).app === "web",
      "not both apps are live",
    );
    // One of the two fails: the other goes live, and the next plan only repairs the one that failed.
    const half = deploy("S12b", "v2", "prod", { ...two, SECOND_BEHAVIOR: "crash" });
    assert((await half.exit()) !== 0, "a half failed deploy ended well");
    assert(
      (await ask("web.test")).version === "v1" && (await ask("prod.test")).version === "v2",
      "wrong versions are live",
    );
    const plan = (await ok(new Cli("P12", ["plan", "--stage", "prod"], { version: "v2", env: two }))).text;
    assert(/1 to update/.test(plan) && /\[web\] update/.test(plan), plan);
    await ok(deploy("S12c", "v2", "prod", two));
    assert((await ask("web.test")).version === "v2", "the repair did not go live");
    // Removed from the code: gone from the server, and the other one stays.
    await ok(deploy("S12d", "v2"));
    assert(
      (await ask("web.test")).app === null && (await ask("prod.test")).version === "v2",
      "removing one app went wrong",
    );
    assert((await settled()).apps.length === 1, "the removed app is still there");
    return "released together, half failed, repaired, one removed";
  },

  async "11-secrets"() {
    await reset();
    const texts = [
      (await ok(deploy("S11", "v1"))).text,
      (await ok(new Cli("P11", ["plan", "--stage", "prod"], { version: "v2" }))).text,
      (await ok(new Cli("R11", ["state", "read", "Test/prod/api"]))).text,
    ];
    const failing = deploy("F11", "v2", "prod", { BEHAVIOR: "crash" });
    await failing.exit();
    texts.push(failing.text);
    assert(!texts.some((t) => t.includes("planted-secret")), "the secret was printed");
    assert(!(await dump()).includes("planted-secret"), "the secret is readable in the saved state");
    // Only the secret changes: that is a change, and it reaches the app.
    const changed = new Cli("P11b", ["plan", "--stage", "prod"], { env: { PLANTED: "planted-secret-5555" } });
    assert(/1 to update/.test((await ok(changed)).text), "a changed secret is not a change");
    await ok(new Cli("S11b", ["deploy", "--stage", "prod", "--yes"], { env: { PLANTED: "planted-secret-5555" } }));
    assert(
      (await vm("docker inspect $(docker ps -q --filter label=avps.app) | grep -c planted-secret-5555")) === "1",
      "the app did not get the new secret",
    );
    return "masked in output, encrypted in state, and a new value is deployed";
  },

  async "9-clock-jumps"() {
    // Not in the spec: the server corrects its clock while a deploy holds a lease.
    await reset();
    try {
      await vm("timedatectl set-ntp false");
      const a = await waiting("A9", "a");
      await vm("date -s '+2 hours' >/dev/null");
      await sleep(3000);
      await refused(deploy("B9", "b"), /another deploy \(A9\) holds/);
      a.type(YES);
      await ok(a);
      const dead = await waiting("A9k", "c");
      dead.signal("SIGKILL");
      await dead.exit();
      await vm("date -s '-3 hours' >/dev/null");
      await sleep(7000);
      await ok(deploy("B9b", "b"));
    } finally {
      await vm("date -s '+1 hour' >/dev/null; timedatectl set-ntp true");
    }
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
    assert((await sql("SELECT 1 FROM ops")).length === 5, "a loser released something");
    return "one winner in each of 5 rounds of 5";
  },
});
