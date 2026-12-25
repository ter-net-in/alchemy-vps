// Runs the 1a tests against the VM.  bun test.ts [name ...]
import { mkdirSync } from "node:fs";
import {
  ask, assert, assertContainers, assertNeverTwo, assertRows, assertVersions, downtime, failpoint, isReset, HOSTD, image, IP, paused, release, remove,
  resume, settled, sleep, Visitors, vm, type OpView, type Spec,
} from "./lib.ts";

const spec = (app: string, img: string, extra: Partial<Spec> = {}): Spec => ({ app, domain: `${app}.test`, image: img, volume: true, healthMs: 4000, ...extra });
const reset = async () => { await vm("bash /opt/avps/reset.sh"); await settled(); };
const good = async (app: string, version: string, schema = 1) => {
  const r = await release(spec(app, await image(version, "good", schema)));
  assert(r.body.phase === "succeeded", `releasing ${version}: ${JSON.stringify(r.body)}`);
};
const boot = () => vm("cat /proc/sys/kernel/random/boot_id");
async function powerLoss() {
  const before = await boot();
  await vm("echo 1 > /proc/sys/kernel/sysrq; (sleep .2; echo b > /proc/sysrq-trigger) >/dev/null 2>&1 &");
  await rebooted(before);
}
async function rebooted(before: string) {
  const until = Date.now() + 90_000;
  for (;;) {
    try { if ((await boot()) !== before) return; } catch {}
    assert(Date.now() < until, "the VM did not come back");
    await sleep(300);
  }
}
async function answersWith(domain: string, version: string, timeoutMs: number) {
  const start = Date.now();
  let last = "";
  for (;;) {
    const a = await ask(domain);
    if (a.version === version && a.status === 200) return Date.now() - start;
    last = a.version ? `${a.version}` : `status ${a.status} ${a.error ?? ""}`;
    assert(Date.now() - start < timeoutMs, `${domain} should answer ${version}, last answer: ${last}`);
    await sleep(100);
  }
}

const tests: Record<string, () => Promise<unknown>> = {
  // ------------------------------------------------------------------ 0
  async "0-witness-notices"() {
    // The proof that two versions never ran together is only worth something if the witness would notice.
    await reset();
    await good("a", "v0");
    await assertNeverTwo();
    const img = await image("v0");
    await vm(`docker run -d --name avps-intruder --label avps.app=a --label avps.op=999 -e APP=a ${img} && sleep 1 && docker rm -f avps-intruder && sleep 1`);
    let noticed = "";
    try { await assertNeverTwo(); } catch (e) { noticed = (e as Error).message; }
    assert(noticed.includes("ran together"), "the witness missed two versions running together");
    return noticed;
  },
  // ------------------------------------------------------------------ 1
  async "1-ten-releases"() {
    await reset();
    await good("a", "v0");
    await good("b", "b0");
    // The same traffic without any release. If this fails, the Mac or its network is too busy to judge a release.
    const [ca, cb] = [new Visitors("a.test", 50), new Visitors("b.test", 20)];
    await sleep(15_000);
    await Promise.all([ca.stop(), cb.stop()]);
    const noise = [...ca.answers, ...cb.answers].filter((x) => x.status !== 200).length;
    const slowest = Math.round(Math.max(...[...ca.answers, ...cb.answers].map((x) => x.end - x.start)));
    assert(!noise, `INVALID ENVIRONMENT: ${noise} errors without any release (slowest answer ${slowest} ms)`);
    const a = new Visitors("a.test", 50, 10);
    const b = new Visitors("b.test", 20);
    const gaps: number[] = [];
    let slowCut = 0;
    for (let i = 1; i <= 10; i++) {
      const img = await image(`v${i}`, "good", i); // each one also changes the database format
      const from = a.answers.length;
      // On odd releases, a 2-second request is open when the release starts. It must finish, and it adds to the downtime.
      const slow = i % 2 ? ask("a.test", "/slow?ms=2000", {}, 10_000) : undefined;
      await sleep(300);
      const r = await release(spec("a", img));
      assert(r.body.phase === "succeeded", `v${i}: ${JSON.stringify(r.body)}`);
      const s = await slow;
      if (s && (s.status !== 200 || s.version !== `v${i - 1}`)) slowCut++;
      await sleep(500);
      const seen = a.answers.slice(from);
      assert(seen.some((x) => x.version === `v${i}`), `v${i} never answered`);
      assertVersions(seen, "a", [`v${i - 1}`, `v${i}`]);
      gaps.push(downtime(seen));
    }
    await Promise.all([a.stop(), b.stop()]);
    const rows = await assertRows("a.test", a);
    const resets = b.answers.filter(isReset).length;
    const bad = b.answers.filter((x) => !isReset(x) && (x.status !== 200 || x.version !== "b0"));
    assert(bad.length === 0, `app B had ${bad.length} bad answers of ${b.answers.length}: ${JSON.stringify(bad[0])}`);
    assert(slowCut === 0, `${slowCut} open requests were cut`);
    const other = a.answers.filter((x) => x.status !== 200 && x.status !== 201 && x.status !== 503);
    await assertContainers(["a", "b"]);
    return { controlErrors: noise, controlSlowestMs: slowest, appBSlowestMs: Math.round(Math.max(...b.answers.map((x) => x.end - x.start))), downtimeMs: gaps.filter((_, i) => i % 2), downtimeWithOpenRequestMs: gaps.filter((_, i) => !(i % 2)), rows, appBRequests: b.answers.length, appBErrors: 0, appBResetsByCaddyReload: resets, appAErrorsOtherThanMaintenance: other.length, firstOther: other[0], containersStarted: await assertNeverTwo() };
  },
  // ------------------------------------------------------------------ 2
  async "2-never-healthy"() {
    await reset();
    // As a first release: nothing may be left.
    for (const behavior of ["unhealthy", "crash", "migrate-then-unhealthy"]) {
      const v = new Visitors("a.test", 40);
      const r = await release(spec("a", await image(`first-${behavior}`, behavior)));
      await v.stop();
      assert(r.body.phase === "failed", `${behavior}: ${JSON.stringify(r.body)}`);
      assertVersions(v.answers, "a", []);
      const s = await settled();
      assert(!s.apps.length && !s.domains.length && !s.volumes.length, `left behind: ${JSON.stringify(s)}`);
      assert((await vm("docker ps -aq --filter label=avps.app; docker volume ls -q --filter label=avps.app; grep -c a.test /etc/caddy/avps/managed.caddy || true")) === "0", "containers, volumes or routes left");
    }
    const missing = await release(spec("a", "sha256:" + "0".repeat(64)));
    assert(missing.body.phase === "failed", "a missing image was accepted");
    // As an update: the old version returns.
    await good("a", "v0");
    const v = new Visitors("a.test", 40, 10);
    const waits: number[] = [];
    for (const behavior of ["unhealthy", "crash", "migrate-then-unhealthy", "migrate-then-crash"]) {
      const from = v.answers.length;
      const r = await release(spec("a", await image(`bad-${behavior}`, behavior, 2)));
      assert(r.body.phase === "failed", `${behavior}: ${JSON.stringify(r.body)}`);
      await sleep(400);
      waits.push(downtime(v.answers.slice(from)));
    }
    await v.stop();
    assertVersions(v.answers, "a", ["v0"]);
    const rows = await assertRows("a.test", v);
    await assertContainers(["a"]);
    await assertNeverTwo();
    return { downtimeMs: waits, rows, healthDeadlineMs: 4000 };
  },
  // ------------------------------------------------------------------ 3
  async "3-schema-change-then-fail"() {
    await reset();
    await good("a", "v0", 1);
    const v = new Visitors("a.test", 40, 10);
    await sleep(500);
    const r = await release(spec("a", await image("bad3", "migrate-then-unhealthy", 2)));
    assert(r.body.phase === "failed", JSON.stringify(r.body));
    await powerLoss(); await settled();
    await answersWith("a.test", "v0", 60_000);
    await assertRows("a.test", v);
    // And the other direction: a good change survives a power loss, and stays changed.
    const good2 = await release(spec("a", await image("v1", "good", 2)));
    assert(good2.body.phase === "succeeded", JSON.stringify(good2.body));
    await powerLoss(); await settled();
    await answersWith("a.test", "v1", 60_000);
    await v.stop();
    assertVersions(v.answers, "a", ["v0", "v1"]);
    const rows = await assertRows("a.test", v);
    await assertContainers(["a"]);
    await assertNeverTwo();
    return { rows };
  },
  // ------------------------------------------------------------------ 4
  async "4-undo-while-b-releases"() {
    await reset();
    await good("a", "v0"); await good("b", "b0");
    const bad = await image("bad4", "migrate-then-unhealthy", 2);
    const results: string[] = [];
    let n = 0;
    for (const order of ["b commits while a is being undone", "a is undone while b is under maintenance"]) {
      const a = new Visitors("a.test", 30, 5);
      const next = `b${++n}`;
      const img = await image(next);
      const [first, second] = n === 1 ? ["before:undo-restore", undefined] : ["before:commit", undefined];
      void second;
      await failpoint(first, "pause");
      const pausedOp = n === 1 ? release(spec("a", bad)) : release(spec("b", img));
      for (let i = 0; (await paused()) !== first; i++) { assert(i < 200, "never paused"); await sleep(50); }
      const otherOp = await (n === 1 ? release(spec("b", img)) : release(spec("a", bad)));
      await resume();
      const p = await pausedOp;
      const [ra, rb] = n === 1 ? [p, otherOp] : [otherOp, p];
      assert(ra.body.phase === "failed" && rb.body.phase === "succeeded", JSON.stringify([ra.body, rb.body]));
      await answersWith("a.test", "v0", 3000); await answersWith("b.test", next, 3000);
      await powerLoss(); await settled();
      await answersWith("a.test", "v0", 60_000); await answersWith("b.test", next, 60_000);
      await a.stop();
      assertVersions(a.answers, "a", ["v0"]);
      results.push(order);
      await vm("true");
      // Rows of this round only: start the next round from a clean app.
      await assertRowsSuperset("a.test", a.acked);
    }
    await assertContainers(["a", "b"]);
    await assertNeverTwo();
    return results;
  },
  // ------------------------------------------------------------------ 6
  async "6-delete-and-repeat"() {
    await reset();
    const img = await image("v0");
    const id = crypto.randomUUID();
    const first = await Promise.all([release(spec("a", img), id), release(spec("a", img), id), release(spec("a", img), id)]);
    assert(new Set(first.map((r) => r.body.id)).size === 1, "one request made several releases");
    assert((await release(spec("a", await image("v1")), id)).status === 409, "a request ID was reused for something else");
    assert((await release(spec("c", img, { domain: "a.test" }))).status === 409, "a taken domain was accepted");
    const v = new Visitors("a.test", 20, 10);
    await sleep(1000); await v.stop();
    const del = crypto.randomUUID();
    const gone = await Promise.all([remove(spec("a", img), del), remove(spec("a", img), del)]);
    assert(new Set(gone.map((r) => r.body.id)).size === 1 && gone[0]!.body.phase === "deleted", JSON.stringify(gone));
    // An old release request, repeated after the deletion, must not bring the app back.
    assert((await release(spec("a", img), id)).body.phase === "succeeded", "repeat changed its answer");
    await powerLoss();
    const s = await settled();
    assert(!s.apps.length && !s.domains.length && s.volumes.length === 1, JSON.stringify(s));
    assert((await vm("docker ps -aq --filter label=avps.app; docker volume ls -q --filter label=avps.app")) === "avps-a-data", "something other than the volume is left");
    // The kept volume comes back with its data; a failed attempt before that leaves it untouched.
    assert((await release(spec("a", await image("bad6", "migrate-then-unhealthy", 2)))).body.phase === "failed", "bad6");
    await good("a", "v0");
    const rows = await assertRows("a.test", v);
    // A known volume that vanished is an error, never a new empty one.
    await remove(spec("a", img)); await vm("docker volume rm avps-a-data");
    const lost = await release(spec("a", img));
    assert(lost.body.phase === "failed" && lost.body.error?.includes("missing"), JSON.stringify(lost.body));
    assert((await vm("docker volume ls -q --filter label=avps.app")) === "", "an empty volume was created");
    await assertNeverTwo();
    return { rows };
  },
  // ------------------------------------------------------------------ 8 (not in the spec)
  async "8-clock-jumps"() {
    await reset();
    const jump = async (by: string) => {
      const img = await image(by.startsWith("+") ? "clock-forward" : "clock-back", "slow-start"); // healthy after 2.5 s
      await failpoint("after:start-new", "pause");
      const r = release(spec("a", img));
      for (let i = 0; (await paused()) !== "after:start-new"; i++) { assert(i < 200, "never paused"); await sleep(50); }
      await resume(); await sleep(500); await vm(`date -s "${by}" >/dev/null`);
      assert((await r).body.phase === "succeeded", `a clock jump of ${by} broke a good release: ${JSON.stringify((await r).body)}`);
    };
    try {
      await vm("timedatectl set-ntp false");
      await jump("+2 hours"); await jump("-3 hours");
    } finally { await vm("date -s '+1 hour' >/dev/null; timedatectl set-ntp true"); }
    await assertContainers(["a"]);
    return "+2 h and -3 h during a health check";
  },
  // ------------------------------------------------------------------ 7
  async "7-websockets"() {
    const run = async (delay: boolean) => {
      await vm(`cd /etc/caddy && sed -i "s/.*reverse_proxy 127.0.0.1:24000.*/\\treverse_proxy 127.0.0.1:24000 ${delay ? "{ \\n\\t\\tstream_close_delay 5m\\n\\t}" : ""}/" Caddyfile && caddy reload --config Caddyfile`);
      await reset();
      await good("a", "v0");
      let drops = 0; const back: number[] = []; let stop = false; const open = new Set<WebSocket>();
      const connect = (lostAt?: number) => {
        let opened = false;
        const ws = new WebSocket(`ws://${IP}/`, { headers: { host: "ws.test" } } as never);
        ws.onopen = () => { opened = true; open.add(ws); if (lostAt) back.push(Math.round(performance.now() - lostAt)); };
        ws.onclose = () => { open.delete(ws); if (!stop) { drops++; const t = opened || !lostAt ? performance.now() : lostAt; setTimeout(() => connect(t), 0); } };
      };
      for (let i = 0; i < 20; i++) connect();
      await sleep(1000);
      assert(open.size === 20, `only ${open.size} sockets opened`);
      for (let i = 1; i <= 5; i++) await good("a", `v${i % 2}`);
      await sleep(500);
      const result = { sockets: 20, releases: 5, drops, dropsPerSocketPerRelease: drops / 100, slowestReconnectMs: Math.max(0, ...back), openAtEnd: open.size };
      stop = true; for (const w of open) w.close();
      return result;
    };
    const normal = await run(false);
    const withDelay = await run(true);
    await vm("bash /opt/avps/install.sh");
    return { normal, withDelay };
  },
  // ------------------------------------------------------------------ 5
  "5-crash-matrix": () => matrix(),
  "5b-random-crashes": () => random(),
};
async function assertRowsSuperset(domain: string, acked: Set<string>) {
  const rows = new Set((JSON.parse((await ask(domain, "/rows", {}, 5000)).body) as { rows: string[] }).rows);
  for (const id of acked) assert(rows.has(id), "lost a confirmed write");
}

const GOOD = ["check-image", "create", "maintenance", "stop-old", "snapshot", "start-new", "check-new", "commit", "open", "retire-old", "restart-policy", "finish"];
const UNDO = ["undo-remove-new", "undo-restore", "undo-start-old", "undo-settle", "undo-open"];
const DELETE = ["delete-route", "delete-container", "delete-free"];
const VICTIMS = (process.env.VICTIMS ?? "client,kill-hostd,kill-caddy,kill-docker,power-loss").split(",");

async function matrix() {
  const results: { victim: string; at: string; flow: string; ok: boolean; expected: string; recoveryMs?: number; error?: string }[] = [];
  let live = "v0"; let schema = 1; let n = 0; let resets = 0; let asked = 0;
  await reset();
  await good("a", live, schema); await good("b", "b0");
  const rows = { acked: new Set<string>(), unsure: new Set<string>() };

  for (const victim of VICTIMS) {
    const cases = [
      ...GOOD.flatMap((s) => [["good", `before:${s}`], ["good", `after:${s}`]]),
      ...UNDO.flatMap((s) => [["bad", `before:${s}`], ["bad", `after:${s}`]]),
      ...["before:undo-new-volume", "after:undo-new-volume"].map((s) => ["first-bad", s]),
      ...DELETE.flatMap((s) => [["delete", `before:${s}`], ["delete", `after:${s}`]]),
    ] as [string, string][];
    for (const [flow, at] of cases) {
      n++;
      const app = flow === "good" || flow === "bad" ? "a" : "x";
      const previous = live;
      const version = flow === "good" ? `v${n}` : flow === "bad" ? `bad${n}` : `x${n}`;
      const img = flow === "delete" ? await image("x-live") : await image(version, flow === "good" ? "good" : "migrate-then-unhealthy", flow === "first-bad" ? 1 : schema + 1);
      if (flow === "delete") await good("x", "x-live");
      const s = spec(app, img, { healthMs: flow === "good" ? 6000 : 1500 });
      const a = new Visitors("a.test", 25, 5);
      const b = new Visitors("b.test", 20);
      const x = new Visitors("x.test", 10);
      const result: (typeof results)[number] = { victim, at, flow, ok: false, expected: "" };
      try {
        await sleep(150);
        const bootBefore = victim === "power-loss" ? await boot() : "";
        await failpoint(at, victim === "client" ? "pause" : victim);
        const url = `${HOSTD}/${flow === "delete" ? "delete" : "release"}`;
        const client = Bun.spawn(["bun", `${import.meta.dir}/client.ts`, url, JSON.stringify({ requestId: `case-${n}`, spec: s })], { stdout: "ignore", stderr: "ignore" });
        if (victim === "client") {
          for (let i = 0; (await paused()) !== at; i++) { assert(i < 400, "step never reached"); await sleep(25); }
          client.kill("SIGKILL"); await client.exited; await resume();
        } else if (victim === "power-loss") {
          await rebooted(bootBefore); client.kill("SIGKILL");
        } else {
          // Wait until the failure really happened, or the test proves nothing.
          for (let i = 0; ; i++) {
            const armed = await fetch(HOSTD + "/debug/paused", { signal: AbortSignal.timeout(1000) }).then((r) => r.json()).then((j: any) => j.armed).catch(() => null);
            if (!armed) break;
            assert(i < 800, "step never reached"); await sleep(25);
          }
        }
        const crashed = performance.now();
        const state = await settled();
        client.kill("SIGKILL");
        const op = state.ops.at(-1) as OpView;

        // What must be live, decided here from the commit rule and not by asking hostd.
        const step = at.split(":")[1]!;
        const committed = flow === "good" && (GOOD.indexOf(step) > GOOD.indexOf("commit") || at === "after:commit");
        if (flow === "good") {
          // Losing the client or Caddy does not end the release. Losing Docker may, before the commit.
          if (committed || victim === "client" || victim === "kill-caddy") live = version;
          else if (victim === "kill-docker") live = op.phase === "succeeded" ? version : previous;
          if (live === version) schema++;
        }
        result.expected = live;
        await answersWith("a.test", live, 60_000);
        await answersWith("b.test", "b0", 60_000);
        result.recoveryMs = Math.round(performance.now() - crashed);
        await sleep(200);
        await Promise.all([a.stop(), b.stop(), x.stop()]);
        for (const id of a.acked) rows.acked.add(id);
        for (const id of a.unsure) rows.unsure.add(id);
        assertVersions(a.answers, "a", live === previous ? [previous] : [previous, live]);
        assertVersions(b.answers, "b", ["b0"]);
        assertVersions(x.answers, "x", flow === "delete" ? ["x-live"] : []);
        if (victim === "client" || victim === "kill-hostd") {
          resets += b.answers.filter(isReset).length; asked += b.answers.length;
          const bad = b.answers.filter((r) => r.status !== 200 && !isReset(r));
          assert(!bad.length, `app B had ${bad.length} errors`);
        }
        await assertRows("a.test", rows);
        await assertContainers(["a", "b"]);
        // Only x's kept volume may remain, and a failed first release leaves none.
        assert(!state.apps.some((r) => r.name === "x") && !state.domains.some((d) => d.app === "x"), "app x was left behind");
        // The same request again: the same single operation.
        const again = await (flow === "delete" ? remove(s, `case-${n}`) : release(s, `case-${n}`));
        assert(again.body.id === op.id && again.body.phase === op.phase, "a repeated request did something new");
        assert((await ask("a.test")).version === live, "a repeated request changed the live version");
        if (flow === "delete") { await vm("docker volume rm avps-x-data"); await vm(`sqlite3 /var/lib/avps/hostd.sqlite "DELETE FROM volumes WHERE app='x'"`); }
        result.ok = true;
      } catch (e) {
        result.error = (e as Error).message;
        await Promise.all([a.stop(), b.stop(), x.stop()]);
      }
      results.push(result);
      console.log(`  ${result.ok ? "ok  " : "FAIL"} ${victim.padEnd(11)} ${flow.padEnd(9)} ${at.padEnd(26)} ${result.expected.padEnd(6)} ${result.recoveryMs ?? ""}ms ${result.error ?? ""}`);
      if (!result.ok) {
        // Keep the evidence, then start the next case from a clean server.
        await failpoint().catch(() => {}); await resume().catch(() => {});
        await vm("journalctl -u avps-hostd -n 25 --no-pager -o cat").then((l) => console.log(l.replace(/^/gm, "      "))).catch(() => {});
        await reset(); live = "v0"; schema = 1; rows.acked.clear(); rows.unsure.clear();
        await good("a", live, schema); await good("b", "b0");
      }
    }
  }
  let starts: unknown;
  try { starts = await assertNeverTwo(); } catch (e) { results.push({ victim: "any", at: "whole run", flow: "never two writers", ok: false, expected: "", error: (e as Error).message }); }
  const failed = results.filter((r) => !r.ok);
  const slowest = Object.fromEntries(VICTIMS.map((v) => [v, Math.max(...results.filter((r) => r.victim === v).map((r) => r.recoveryMs ?? 0))]));
  if (failed.length) throw Object.assign(new Error(`${failed.length} of ${results.length} cases failed`), { details: failed });
  return { cases: results.length, slowestRecoveryMs: slowest, appBWhenOnlyClientOrHostdDied: { requests: asked, resetsByCaddyReload: resets }, containersStarted: starts };
}

/** Kill things at random moments, not only between steps. Several crashes can hit one release and its recovery. */
async function random() {
  await reset();
  let live = "v0"; let schema = 1;
  await good("a", live, schema); await good("b", "b0");
  const rows = { acked: new Set<string>(), unsure: new Set<string>() };
  const rounds = Number(process.env.ROUNDS ?? 60);
  const outcome = { old: 0, new: 0, crashes: 0 };
  for (let i = 1; i <= rounds; i++) {
    const isGood = Math.random() < 0.6;
    const version = `r${i}`;
    const s = spec("a", await image(version, isGood ? "good" : "migrate-then-unhealthy", schema + 1), { healthMs: isGood ? 6000 : 1000 });
    const v = new Visitors("a.test", 25, 5);
    const bootBefore = await boot();
    void release(s, `random-${i}`).catch(() => {});
    let rebooting = false;
    for (let c = 0, max = 1 + Math.floor(Math.random() * 3); c < max && !rebooting; c++) {
      const wait = Math.random() * 1.2;
      const what = ["hostd", "hostd", "hostd", "caddy", "docker", "power"][Math.floor(Math.random() * 6)]!;
      outcome.crashes++;
      if (what === "power") { rebooting = true; await vm(`echo 1 > /proc/sys/kernel/sysrq; (sleep ${wait}; echo b > /proc/sysrq-trigger) >/dev/null 2>&1 &`); }
      else await vm(`sleep ${wait}; systemctl kill -s KILL ${what === "hostd" ? "avps-hostd" : what} || true`);
    }
    if (rebooting) await rebooted(bootBefore);
    const state = await settled();
    const op = state.ops.at(-1)!;
    const previous = live;
    const exists = state.ops.length === i + 2 + skipped;
    if (!exists) skipped--; // the crash came before the request was accepted
    else if (op.phase === "succeeded") { assert(isGood, "a bad version went live"); live = version; schema++; outcome.new++; } else outcome.old++;
    try {
      await answersWith("a.test", live, 60_000);
      await answersWith("b.test", "b0", 60_000);
      await sleep(150); await v.stop();
      for (const id of v.acked) rows.acked.add(id);
      for (const id of v.unsure) rows.unsure.add(id);
      assertVersions(v.answers, "a", live === previous ? [previous] : [previous, live]);
      await assertRows("a.test", rows);
      await assertContainers(["a", "b"]);
    } catch (e) {
      await v.stop();
      throw Object.assign(new Error(`round ${i}: ${(e as Error).message}`), { details: await vm("journalctl -u avps-hostd -n 40 --no-pager -o cat") });
    }
    if (i % 10 === 0) console.log(`  ${i} rounds ok`, JSON.stringify(outcome));
  }
  return { rounds, ...outcome, rows: rows.acked.size, containersStarted: await assertNeverTwo() };
}
let skipped = 0;

const wanted = process.argv.slice(2);
mkdirSync(`${import.meta.dir}/results`, { recursive: true });
let failures = 0;
for (const [name, run] of Object.entries(tests)) {
  if (wanted.length && !wanted.some((w) => name.startsWith(w))) continue;
  const started = Date.now();
  let record: Record<string, unknown>;
  try { record = { name, pass: true, result: await run() }; } catch (e) {
    failures++;
    record = { name, pass: false, error: (e as Error).message, details: (e as any).details };
  }
  record.seconds = Math.round((Date.now() - started) / 1000);
  await Bun.write(`${import.meta.dir}/results/${name}.json`, JSON.stringify(record, null, 2) + "\n");
  console.log(record.pass ? "PASS" : "FAIL", name, `${record.seconds}s`, JSON.stringify(record.result ?? record.error));
  if (!record.pass) console.log(record.details ?? "");
}
process.exit(failures ? 1 : 0);
