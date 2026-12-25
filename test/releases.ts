// Releases on the real hostd in the test VM, over SSH and HTTPS.  bun test/releases.ts [name ...]
import {
  calmCaddy,
  api,
  ask,
  assert,
  assertContainers,
  assertNeverTwo,
  assertRows,
  assertVersions,
  downtime,
  failpoint,
  idOf,
  image,
  imageIsGone,
  IP,
  isReset,
  lease,
  pausedAt,
  point,
  refOf,
  release,
  remove,
  reset,
  resume,
  rollback,
  settled,
  sleep,
  spec,
  sql,
  suite,
  Visitors,
  vm,
  type Behavior,
} from "./lib.ts";
import type { AppSpec, AppStatus } from "../src/protocol.ts";

const good = async (app: string, version: string, schema = 1) => {
  const op = await release(app, await spec(app, version, { schema }));
  assert(op.phase === "succeeded", `releasing ${version}: ${op.phase} ${op.error}`);
  return op;
};

const refused = async (run: Promise<unknown>, why: RegExp) => {
  const e = await run.then(
    () => undefined,
    (e: Error) => e,
  );
  assert(e && why.test(e.message), `expected a refusal like ${why}, got ${e?.message ?? "none"}`);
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
    try {
      if ((await boot()) !== before) return;
    } catch {}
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
  async "0-witness-notices"() {
    // The proof that two versions never ran together is only worth something if the witness would notice.
    await reset();
    await good("a", "v0");
    // Docker killed right after a container ends or starts forgets to report it. Neither a false alarm nor a miss.
    const live = `docker ps -q --filter label=avps.app=${idOf("a")}`;
    for (let i = 0; i < 5; i++) {
      await vm(
        `pid=$(docker inspect -f '{{.State.Pid}}' $(${live})); systemctl kill -s KILL --kill-whom=main docker; kill -9 $pid; sleep 1; systemctl start docker; for n in $(seq 50); do [ -n "$(${live})" ] && break; sleep 0.2; done; [ -n "$(${live})" ]`,
      );
      await good("a", "v0");
    }
    const starts = await assertNeverTwo();
    assert(starts >= 6, `the witness saw ${starts} starts, expected at least 6`);
    await vm(
      `docker run -d --name avps-intruder --label avps.app=${idOf("a")} --label avps.op=999 -e APP=a ${await image()} && systemctl kill -s KILL --kill-whom=main docker && sleep 1 && systemctl start docker && docker rm -f avps-intruder && sleep 1`,
    );
    let noticed = "";
    try {
      await assertNeverTwo();
    } catch (e) {
      noticed = (e as Error).message;
    }
    assert(noticed.includes("ran together"), "the witness missed two versions running together");
    // An update of systemd restarts its log in the middle of a release. That leaves a gap, and a gap proves nothing.
    await reset();
    await good("a", "v0");
    await assertNeverTwo();
    await vm("systemctl daemon-reexec; systemctl restart systemd-journald");
    await good("a", "v1");
    await sleep(1000);
    let gap = "";
    try {
      await assertNeverTwo();
    } catch (e) {
      gap = (e as Error).message;
    }
    assert(gap.includes("log was interrupted"), `the witness missed a gap in the log: ${gap}`);
    return noticed;
  },

  async "1-ten-releases"() {
    await reset();
    await good("a", "v0");
    await good("b", "b0");
    // The same traffic without any release. If this fails, the Mac or its network is too busy to judge a release.
    const [ca, cb] = [new Visitors("a.test", 50), new Visitors("b.test", 20)];
    await sleep(15_000);
    await Promise.all([ca.stop(), cb.stop()]);
    const noise = [...ca.answers, ...cb.answers].filter((x) => x.status !== 200);
    const slowest = Math.round(Math.max(...[...ca.answers, ...cb.answers].map((x) => x.end - x.start)));
    assert(
      !noise.length,
      `INVALID ENVIRONMENT: ${noise.length} errors without any release (slowest answer ${slowest} ms): ${JSON.stringify(noise[0])}`,
    );
    const a = new Visitors("a.test", 50, 10);
    const b = new Visitors("b.test", 20);
    const gaps: number[] = [];
    let slowCut = 0;
    for (let i = 1; i <= 10; i++) {
      const from = a.answers.length;
      // On odd releases, a 2-second request is open when the release starts. It must finish, and it adds to the downtime.
      const slow = i % 2 ? ask("a.test", "/slow?ms=2000", {}, 10_000) : undefined;
      await sleep(300);
      await good("a", `v${i}`, i); // each one also changes the database format
      const s = await slow;
      if (s && (s.status !== 200 || s.version !== `v${i - 1}`)) slowCut++;
      await sleep(500);
      const seen = a.answers.slice(from);
      assert(
        seen.some((x) => x.version === `v${i}`),
        `v${i} never answered`,
      );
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
    const snapshots = await vm("ls /var/lib/avps/snapshots/*");
    assert(snapshots.split(/\s+/).length === 3, `snapshots kept: ${snapshots}`);
    return {
      controlSlowestMs: slowest,
      downtimeMs: gaps.filter((_, i) => i % 2),
      downtimeWithOpenRequestMs: gaps.filter((_, i) => !(i % 2)),
      rows,
      appBRequests: b.answers.length,
      appBErrors: 0,
      appBResetsByCaddyReload: resets,
      appAErrorsOtherThanMaintenance: other.length,
      firstOther: other[0],
      containersStarted: await assertNeverTwo(),
    };
  },

  async "2-never-healthy"() {
    await reset();
    // As a first release: nothing may be left.
    for (const behavior of ["unhealthy", "crash", "migrate-then-unhealthy"] as const) {
      const v = new Visitors("a.test", 40);
      const op = await release("a", await spec("a", `first-${behavior}`, { behavior }));
      await v.stop();
      assert(op.phase === "failed", `${behavior}: ${op.phase}`);
      assertVersions(v.answers, "a", []);
      const s = await settled();
      assert(!s.apps.length && !s.domains.length && !s.volumes.length, `left behind: ${JSON.stringify(s)}`);
      assert(
        (await vm(
          "docker ps -aq --filter label=avps.app; docker volume ls -q --filter label=avps.app; docker network ls -q --filter label=avps.app; ls /var/lib/avps/snapshots; docker images -q avps-keep; grep -c a.test /etc/caddy/avps/managed.caddy || true",
        )) === "0",
        "containers, volumes, images or routes left",
      );
    }
    const missing = await release("a", await spec("a", "none", { image: "sha256:" + "0".repeat(64) }));
    assert(missing.phase === "failed" && /not on the server/.test(missing.error!), "a missing image was accepted");
    // As an update: the old version returns.
    await good("a", "v0");
    const v = new Visitors("a.test", 40, 10);
    const waits: number[] = [];
    for (const behavior of ["unhealthy", "crash", "migrate-then-unhealthy", "migrate-then-crash"] as const) {
      const from = v.answers.length;
      const op = await release("a", await spec("a", `bad-${behavior}`, { behavior, schema: 2 }));
      assert(op.phase === "failed", `${behavior}: ${op.phase}`);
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

  async "3-schema-change-then-fail"() {
    await reset();
    await good("a", "v0", 1);
    const v = new Visitors("a.test", 40, 10);
    await sleep(500);
    const bad = await release("a", await spec("a", "bad3", { behavior: "migrate-then-unhealthy", schema: 2 }));
    assert(bad.phase === "failed", bad.phase);
    await powerLoss();
    await settled();
    await answersWith("a.test", "v0", 60_000);
    await assertRows("a.test", v);
    // And the other direction: a good change survives a power loss, and stays changed.
    await good("a", "v1", 2);
    await powerLoss();
    await settled();
    await answersWith("a.test", "v1", 60_000);
    await v.stop();
    assertVersions(v.answers, "a", ["v0", "v1"]);
    const rows = await assertRows("a.test", v);
    await assertContainers(["a"]);
    await assertNeverTwo();
    return { rows };
  },

  async "4-undo-while-b-releases"() {
    await reset();
    await good("a", "v0");
    await good("b", "b0");
    const bad = await spec("a", "bad4", { behavior: "migrate-then-unhealthy", schema: 2 });
    for (const [next, at] of [
      ["b1", "before:undo-restore"],
      ["b2", "before:commit"],
    ] as const) {
      const a = new Visitors("a.test", 30, 5);
      const goodB = await spec("b", next);
      const aFirst = next === "b1";
      await failpoint(at, "pause");
      const first = aFirst ? release("a", bad) : release("b", goodB);
      await pausedAt(at);
      const second = await (aFirst ? release("b", goodB) : release("a", bad));
      await resume();
      const [ra, rb] = aFirst ? [await first, second] : [second, await first];
      assert(ra.phase === "failed" && rb.phase === "succeeded", JSON.stringify([ra, rb]));
      await answersWith("a.test", "v0", 3000);
      await answersWith("b.test", next, 3000);
      await powerLoss();
      await settled();
      await answersWith("a.test", "v0", 60_000);
      await answersWith("b.test", next, 60_000);
      await a.stop();
      assertVersions(a.answers, "a", ["v0"]);
      await assertHasRows("a.test", a.acked);
    }
    await assertContainers(["a", "b"]);
    await assertNeverTwo();
    return "both orders, also after a power loss";
  },

  async "6-delete-and-repeat"() {
    await reset();
    const v0 = await spec("a", "v0");
    const id = crypto.randomUUID();
    await lease("a");
    const first = await Promise.all([release("a", v0, id), release("a", v0, id), release("a", v0, id)]);
    assert(new Set(first.map((r) => r.id)).size === 1, "one request made several releases");
    await refused(release("a", await spec("a", "v1"), id), /already used for something else/);
    await refused(release("c", await spec("c", "v0", { domain: "a.test" })), /already used by T\/a\/a/);
    assert((await release("a", v0)).id === first[0]!.id, "the same version was deployed again");
    const v = new Visitors("a.test", 20, 10);
    await sleep(1000);
    await v.stop();
    const del = crypto.randomUUID();
    const gone = await Promise.all([remove("a", del), remove("a", del)]);
    assert(new Set(gone.map((r) => r.id)).size === 1 && gone[0]!.phase === "deleted", JSON.stringify(gone));
    // An old release request, repeated after the deletion, must not bring the app back.
    assert((await release("a", v0, id)).phase === "succeeded", "repeat changed its answer");
    await powerLoss();
    const s = await settled();
    assert(!s.apps.length && !s.domains.length && s.volumes.length === 1, JSON.stringify(s));
    const volume = s.volumes[0]!.docker_name;
    assert(
      (await vm(
        "docker ps -aq --filter label=avps.app; docker images -q avps-keep; docker network ls -q --filter label=avps.app; ls /var/lib/avps/snapshots; docker volume ls -q --filter label=avps.app",
      )) === volume,
      "something other than the volume is left",
    );
    // The kept volume comes back with its data; a failed attempt before that leaves it untouched.
    assert(
      (await release("a", await spec("a", "bad6", { behavior: "migrate-then-unhealthy", schema: 2 }))).phase ===
        "failed",
      "bad6",
    );
    await good("a", "v0");
    const rows = await assertRows("a.test", v);
    // A known volume that vanished is an error, never a new empty one.
    await remove("a");
    await vm(`docker volume rm ${volume}`);
    const lost = await release("a", v0);
    assert(lost.phase === "failed" && lost.error?.includes("is missing"), JSON.stringify(lost));
    assert((await vm("docker volume ls -q --filter label=avps.app")) === "", "an empty volume was created");
    await assertNeverTwo();
    return { rows };
  },

  async "7-websockets"() {
    const run = async (delay: boolean) => {
      await vm(
        `sed -i "s/.*reverse_proxy 127.0.0.1:24000.*/\\treverse_proxy 127.0.0.1:24000 ${delay ? "{ \\n\\t\\tstream_close_delay 5m\\n\\t}" : ""}/" /etc/caddy/Caddyfile`,
      );
      await reset();
      await good("a", "v0");
      let drops = 0;
      const back: number[] = [];
      let stop = false;
      const open = new Set<WebSocket>();

      const connect = (lostAt?: number) => {
        let opened = false;
        const ws = new WebSocket(`ws://${IP}/`, { headers: { host: "ws.test" } } as never);
        ws.onopen = () => {
          opened = true;
          open.add(ws);
          if (lostAt) back.push(Math.round(performance.now() - lostAt));
        };
        ws.onclose = () => {
          open.delete(ws);
          if (!stop) {
            drops++;
            const t = opened || !lostAt ? performance.now() : lostAt;
            setTimeout(() => connect(t), 0);
          }
        };
      };

      for (let i = 0; i < 20; i++) connect();
      await sleep(1000);
      assert(open.size === 20, `only ${open.size} sockets opened`);
      for (let i = 1; i <= 5; i++) await good("a", `v${i % 2}`);
      await sleep(500);
      const result = {
        sockets: 20,
        releases: 5,
        drops,
        dropsPerSocketPerRelease: drops / 100,
        slowestReconnectMs: Math.max(0, ...back),
        openAtEnd: open.size,
      };
      stop = true;
      for (const w of open) w.close();
      return result;
    };

    const result = { normal: await run(false), withDelay: await run(true) };
    await vm(
      `cd /etc/caddy && python3 - <<"E"\nimport re\ns=open("Caddyfile").read()\nopen("Caddyfile","w").write(re.sub(r"24000 \\{.*?\\n\\t\\}", "24000", s, flags=re.S))\nE\ncaddy reload --config Caddyfile`,
    );
    assert(result.withDelay.drops === 0, "stream_close_delay did not keep the WebSockets open");
    return result;
  },

  async "8-clock-jumps"() {
    await reset();

    const jump = async (by: string) => {
      const slow = await spec("a", by, { startMs: 2500 });
      await failpoint("after:start-new", "pause");
      const op = release("a", slow);
      await pausedAt("after:start-new");
      await resume();
      await sleep(500);
      await vm(`date -s "${by}" >/dev/null`);
      assert((await op).phase === "succeeded", `a clock jump of ${by} broke a good release: ${(await op).error}`);
    };

    try {
      await vm("timedatectl set-ntp false");
      await jump("+2 hours");
      await jump("-3 hours");
    } finally {
      await vm('date -s "+1 hour" >/dev/null; timedatectl set-ntp true');
    }
    await assertContainers(["a"]);
    return "+2 h and -3 h during a health check";
  },

  async "9-rollback"() {
    await reset();
    await refused(rollback("a"), /does not exist|no earlier release/);
    // Really different images, whose only remaining name is hostd's own.
    const labels = ["r1", "r2", "r3", "r4", "r5"];
    const v = new Visitors("a.test", 20, 5);
    for (const label of labels) {
      const op = await release("a", await spec("a", label, { image: await image(label) }));
      assert(op.phase === "succeeded", `${label}: ${op.error}`);
      await vm(`docker rmi avps-test:${label}`);
    }
    const kept = async () => (await api.call<AppStatus[]>("POST", "/apps/status", { ref: refOf("a") }))[0]!;
    const before = await kept();
    assert(before.kept.map((o) => o.id).join() === "4,3,2", `kept: ${before.kept.map((o) => o.id)}`);
    assert(
      (await sql("SELECT id FROM ops WHERE secrets IS NOT NULL ORDER BY id")).map((r) => r.id).join() === "2,3,4,5",
      "secrets of old releases are still there",
    );
    assert(
      (await vm(`docker images avps-keep --format "{{.Tag}}" | sort`)).split("\n").join() === "r2,r3,r4,r5",
      "wrong images kept",
    );
    await refused(rollback("a", 1), /not one of the kept releases: 4, 3, 2/);
    const one = await rollback("a");
    assert(one.phase === "succeeded" && one.rollbackOf === 4, JSON.stringify(one));
    await answersWith("a.test", "r4", 5000);
    // Again: one further back, not forward to the version that was just left.
    const two = await rollback("a");
    assert(two.rollbackOf === 3, JSON.stringify(two));
    await answersWith("a.test", "r3", 5000);
    assert(
      (await kept()).kept.map((o) => o.id).join() === "4,5,2",
      `kept after two rollbacks: ${(await kept()).kept.map((o) => o.id)}`,
    );
    const forward = await rollback("a", 5);
    assert(forward.rollbackOf === 5, "could not return to the newest release");
    await answersWith("a.test", "r5", 5000);
    const s = await settled();
    assert((await vm("docker images -q avps-keep --no-trunc | sort -u | wc -l")) === "4", "images are piling up");
    // Data: a rollback keeps what visitors wrote since.
    await v.stop();
    const rows = await assertRows("a.test", v);
    // A version that cannot read the newer database fails its check, and the live version comes back.
    await good("a", "new-schema", 2);
    const failed = await rollback("a");
    assert(failed.phase === "failed", `a version that cannot read the data went live: ${failed.phase}`);
    await answersWith("a.test", "new-schema", 5000);
    await assertRows("a.test", v);
    await assertContainers(["a"]);
    return { releases: s.ops.length, rows, containersStarted: await assertNeverTwo() };
  },

  async "9c-the-last-good-version"() {
    await reset();
    for (let i = 1; i <= 5; i++) await good("a", `v${i}`);
    assert((await rollback("a", 2)).phase === "succeeded", "could not go back to the oldest kept version");
    await good("a", "v6"); // did not work either
    const back = await rollback("a");
    assert(back.phase === "succeeded" && back.rollbackOf === 2, `went back to ${back.rollbackOf}: ${back.error}`);
    await answersWith("a.test", "v2", 10_000);
    return "the version that somebody went back to outlives the bad ones";
  },

  async "9b-rollback-crashes"() {
    await reset();
    await good("a", "v1");
    await good("a", "v2");
    let live = "v2";
    let n = 0;
    for (const victim of ["kill-hostd", "kill-docker", "power-loss"])
      for (const at of [
        "before:get-image",
        "after:get-image",
        "before:commit",
        "after:commit",
        "before:finish",
        "after:finish",
      ]) {
        const [bootBefore, other, key] = [await boot(), live === "v2" ? "v1" : "v2", `rollback-${++n}`];
        const target = (await api.call<AppStatus[]>("POST", "/apps/status", { ref: refOf("a") }))[0]!.kept[0]!.id;
        await failpoint(at, victim);
        const asked = rollback("a", target, key).catch(() => {});
        if (victim === "power-loss") await rebooted(bootBefore);
        else await happened();
        const s = await settled();
        await asked;
        const op = s.ops.at(-1)!;
        assert(op.key === key, "the rollback was not recorded");
        if (/after:commit|finish/.test(at) || op.phase === "succeeded") live = other;
        assert((op.phase === "succeeded") === (live === other), `${victim} ${at}: ${op.phase}`);
        await answersWith("a.test", live, 60_000);
        await assertContainers(["a"]);
        const now = (await api.call<AppStatus[]>("POST", "/apps/status", { ref: refOf("a") }))[0]!;
        assert(now.kept.length === 1, `${victim} ${at}: ${now.kept.length} kept releases`);
      }
    return { cases: n, containersStarted: await assertNeverTwo() };
  },

  async "10-download-an-image"() {
    await reset();
    const digest = (
      await vm('docker buildx imagetools inspect traefik/whoami:v1.11 --format "{{json .Manifest.Digest}}"')
    ).replaceAll('"', "");
    const whoami = {
      ...(await spec("a", "", { volume: false, seconds: 10 })),
      image: `traefik/whoami@${digest}`,
      port: 80,
    } as AppSpec;
    await vm(`docker rmi -f traefik/whoami@${digest} traefik/whoami:v1.11 2>/dev/null || true`);
    const op = await release("a", whoami);
    assert(op.phase === "succeeded", `${op.error}`);
    assert(/Hostname/.test((await ask("a.test")).body), "the downloaded app does not answer");
    assert(
      (await vm("docker images --digests traefik/whoami -q")) === "",
      "the download has a second name that nobody removes",
    );
    // Its container can be made again without the registry.
    await vm("docker ps -aq --filter label=avps.op | xargs docker rm -f; systemctl restart avps-hostd");
    await settled();
    await assertContainers(["a"]);
    const v = new Visitors("a.test", 20);
    const wrong = await release("a", { ...whoami, image: `traefik/whoami@sha256:${"1".repeat(64)}` });
    const nowhere = await release("a", { ...whoami, image: `registry.invalid/none@${digest}` });
    await v.stop();
    assert(wrong.phase === "failed" && nowhere.phase === "failed", "a broken download went live");
    assert(
      v.answers.every((x) => x.status === 200),
      "a broken download disturbed the live version",
    );
    await remove("a");
    assert(
      (await vm("docker images -q avps-keep; docker image ls --digests | grep -c whoami || true")) === "0",
      "the image was left behind",
    );
    return { wrongDigest: wrong.error, unknownRegistry: nowhere.error };
  },

  async "11-domains"() {
    await reset();
    await good("a", "v0");
    const v = new Visitors("a.test", 20);
    // Sites that the owner wrote by hand are never taken.
    for (const domain of ["plain.test", "x.wild.test"]) {
      const op = await release("a", await spec("a", "v1", { domain }));
      assert(op.phase === "failed" && /already served by a site/.test(op.error!), `${domain}: ${op.phase} ${op.error}`);
    }
    await v.stop();
    assert(
      v.answers.every((x) => x.version === "v0"),
      "a refused domain disturbed the site",
    );
    assert((await ask("plain.test")).body === "handwritten site", "the owner's site changed");
    // Moving to another domain frees the old one, after a failed attempt that keeps it.
    assert(
      (await release("a", await spec("a", "bad", { domain: "new.test", behavior: "crash" }))).phase === "failed",
      "bad went live",
    );
    await answersWith("a.test", "v0", 3000);
    assert((await settled()).domains.map((d) => d.domain).join() === "a.test", "the failed move kept a reservation");
    assert(
      (await release("a", await spec("a", "v2", { domain: "new.test" }))).phase === "succeeded",
      "the move failed",
    );
    await answersWith("new.test", "v2", 5000);
    assert((await ask("a.test")).app === null, "the old domain still answers");
    await good("b", "b0");
    assert(
      (await release("b", await spec("b", "b1", { domain: "a.test" }))).phase === "succeeded",
      "the old domain is not free",
    );
    await answersWith("a.test", "b1", 5000);
    // The owner breaks the Caddyfile: a release stops before it touches anything.
    await vm('cat /etc/caddy/Caddyfile > /root/good; echo "oops {" >> /etc/caddy/Caddyfile');
    try {
      const op = await release("a", await spec("a", "v3", { domain: "new.test" }));
      assert(op.phase === "failed" && /caddy/i.test(op.error!), `${op.phase} ${op.error}`);
      await answersWith("new.test", "v2", 3000);
    } finally {
      await vm("cat /root/good > /etc/caddy/Caddyfile");
    }
    return "handwritten sites are safe; moving, failing to move and a broken Caddyfile work";
  },

  async "12-refuses-bad-settings"() {
    await reset();
    const ok = await spec("a", "v0");
    const bad: [string, Partial<AppSpec>][] = [
      ["a domain with a Caddy block in it", { domain: "a.test {\n respond hacked\n}\nb.test" }],
      ["a wildcard", { domain: "*.test" }],
      ["an address", { domain: "127.0.0.1" }],
      ["a port in the domain", { domain: "a.test:80" }],
      ["a tag", { image: "oven/bun:1" }],
      ["a path upwards in the image", { image: "a/../../containers/b@sha256:" + "a".repeat(64) }],
      ["options as image", { image: "--privileged@sha256:" + "a".repeat(64) }],
      ["a relative path", { volumes: [{ name: "data", path: "data" }] }],
      ["a path upwards", { volumes: [{ name: "data", path: "/data/../etc" }] }],
      ["a server folder as volume", { volumes: [{ name: "/etc", path: "/data" }] }],
      ["a strange variable", { env: { "A=B": "1" } }],
      ["a number as value", { env: { A: 1 as never } }],
      ["port 0", { port: 0 }],
      ["a full address as health", { health: "http://example.com" }],
      ["no time limit", { healthSeconds: 1e9 }],
      ["overlap", { strategy: "overlap" as never }],
    ];
    const accepted: string[] = [];
    for (const [what, change] of bad)
      await release("a", { ...ok, ...change }).then(
        () => accepted.push(what),
        (e) => {
          if (e.status !== 400) accepted.push(`${what} (${e.message})`);
        },
      );
    assert(!accepted.length, `accepted: ${accepted}`);
    assert(!(await settled()).ops.length, "a refused request was recorded");
    return { refused: bad.length };
  },

  async "13-one-broken-app"() {
    await reset();
    await good("a", "v0");
    const own = await image("only-x");
    assert((await release("x", await spec("x", "x0", { image: own }))).phase === "succeeded", "x0");
    // x cannot start at all: its container and its image are gone.
    await vm(
      `docker rm -f $(docker ps -aq --filter label=avps.app=${idOf("x")}); docker rmi -f ${own}; systemctl restart avps-hostd`,
    );
    assert(!(await vm("docker images -q --no-trunc avps-keep")).includes(own), "the image is still there");
    await settled();
    await answersWith("a.test", "v0", 20_000);
    const other = await spec("x", "x1", { image: await image("repair") });
    const op = await release("x", other);
    assert(op.phase === "succeeded", `the broken app cannot be repaired by a release: ${op.error}`);
    await answersWith("x.test", "x1", 5000);
    await answersWith("a.test", "v0", 5000);
    return "the other app keeps working, and a new release repairs the broken one";
  },

  async "15-slow-app"() {
    // Longer than Bun lets a request wait, so the client has to ask again.
    await reset();
    const op = await release("a", await spec("a", "v0", { startMs: 20_000, seconds: 40 }));
    assert(op.phase === "succeeded", `${op.error}`);
    assert(
      !(await vm("journalctl -u avps-hostd -n 20 --no-pager -o cat")).includes("timed out"),
      "a request was cut off",
    );
    return "a release of 20 seconds";
  },

  async "16-upgrade-during-release"() {
    // `init` restarts hostd. A release that is running finishes first; a new one waits for the new hostd.
    await reset();
    await good("a", "v0");
    await good("b", "b0");
    const running = release("a", await spec("a", "v1", { startMs: 5000, seconds: 15 }));
    await sleep(1500);
    const restarted = vm("systemctl restart avps-hostd").then(() => performance.now());
    await sleep(500);
    const next = release("b", await spec("b", "b1"));
    const [first, , second] = await Promise.all([running, restarted, next]);
    assert(first.phase === "succeeded" && second.phase === "succeeded", JSON.stringify([first, second]));
    await answersWith("a.test", "v1", 3000);
    await answersWith("b.test", "b1", 3000);
    return "the release finished, the next one waited";
  },

  async "17-disk-full"() {
    await reset();
    await good("a", "v0");
    const volume = (await settled()).volumes[0]!.docker_name;
    await vm(`head -c 100M /dev/zero > /var/lib/docker/volumes/${volume}/_data/photos.bin; sync`);
    const v = new Visitors("a.test", 30);
    try {
      await vm(`fallocate -l $(( $(df -k --output=avail /var/lib/avps | tail -1) - 300000 ))K /var/filler`);
      const op = await release("a", await spec("a", "v1"));
      assert(
        op.phase === "failed" && /not enough disk space for a snapshot/.test(op.error!),
        `${op.phase} ${op.error}`,
      );
    } finally {
      await vm("rm -f /var/filler");
    }
    await v.stop();
    assert(
      v.answers.every((x) => x.status === 200 && x.version === "v0"),
      "the live version was disturbed",
    );
    await good("a", "v1");
    return "refused before anything was stopped";
  },

  async "14-secrets"() {
    await reset();
    await good("a", "v0");
    await good("a", "v1");
    await rollback("a");
    await release("a", await spec("a", "bad", { behavior: "crash" }));
    const seen: string[] = [];
    const status = JSON.stringify([
      await api.call("POST", "/apps/status", {}),
      await api.call("POST", "/apps/compare", { ref: refOf("a"), spec: await spec("a", "v0") }),
      await api.call("GET", "/ops/1"),
    ]);
    if (status.includes("planted-secret")) seen.push("the API");
    for (const where of [
      "journalctl -u avps-hostd --no-pager",
      "journalctl -u caddy --no-pager",
      "cat /etc/caddy/avps/managed.caddy",
      "ps auxww",
    ])
      if ((await vm(where)).includes("planted-secret")) seen.push(where);
    assert(!seen.length, `the secret shows up in ${seen}`);
    assert(
      (await vm(
        'sqlite3 /var/lib/avps/hostd.sqlite "SELECT count(*) FROM ops WHERE phase=\\"failed\\" AND secrets IS NOT NULL"',
      )) === "0",
      "a failed release keeps its secrets",
    );
    assert(
      (
        await vm('stat -c %a /var/lib/avps /var/lib/avps/hostd.sqlite /etc/avps/config.json | sort -u | tr "\\n" " "')
      ).trim() === "600 700",
      "other users can read hostd's files",
    );
    return "only in root-only files and in the app itself";
  },

  async "18-failed-releases-leave-nothing"() {
    await reset();
    await image();
    // The first version has an empty volume. A later image brings a file for that folder.
    await vm(
      "printf 'FROM avps-test:one\\nRUN mkdir /uploads && echo new > /uploads/from-image.txt\\n' | docker build -q -t avps-test:files -",
    );
    const files = await vm("docker inspect -f '{{.Id}}' --type image avps-test:files");

    const at = async (version: string, o: Parameters<typeof spec>[2]) => ({
      ...(await spec("a", version, o)),
      volumes: [{ name: "uploads", path: "/uploads" }],
    });

    assert((await release("a", await at("v0", { image: await image() }))).phase === "succeeded", "v0");
    const volume = (await settled()).volumes[0]!.docker_name;
    const inside = () => vm(`ls -A /var/lib/docker/volumes/${volume}/_data`);
    assert(
      (await release("a", await at("bad", { image: files, behavior: "crash" }))).phase === "failed",
      "bad went live",
    );
    assert((await inside()) === "", `a version that failed left files in the volume: ${await inside()}`);
    // A new volume does get them.
    assert(
      (
        await release("b", {
          ...(await at("b0", { image: files })),
          domain: "b.test",
          env: { ...(await at("b0", {})).env, APP: "b" },
        })
      ).phase === "succeeded",
      "b0",
    );
    assert(
      (await vm(`docker exec $(docker ps -q --filter label=avps.app=${idOf("b")}) cat /uploads/from-image.txt`)) ===
        "new",
      "a new volume did not get the files of the image",
    );
    // Copies of the data do not pile up, and go away with the app.
    for (let i = 0; i < 5; i++) await release("a", await at(`bad${i}`, { behavior: "crash" }));
    assert(
      (await vm("ls /var/lib/avps/snapshots/* | wc -l")) === "3",
      `snapshots: ${await vm("ls /var/lib/avps/snapshots/*")}`,
    );
    await remove("a");
    assert((await vm("ls /var/lib/avps/snapshots")) === "", "snapshots of an app that is gone");
    return "volumes stay as they were";
  },

  async "19-database-cannot-be-written"() {
    // hostd cannot record that a release failed, for longer than SQLite waits. The old version is stopped at that moment.
    await reset();
    await good("a", "v0");
    await failpoint("before:check-new", "pause");
    const running = release("a", await spec("a", "bad", { behavior: "unhealthy", seconds: 1 }));
    await pausedAt("before:check-new");
    await vm(
      'python3 -c \'import sqlite3, time; d = sqlite3.connect("/var/lib/avps/hostd.sqlite", isolation_level=None); d.execute("BEGIN IMMEDIATE"); open("/tmp/locked", "w"); time.sleep(12)\' >/dev/null 2>&1 & until [ -e /tmp/locked ]; do sleep 0.05; done; rm /tmp/locked',
    );
    await resume();
    const op = await running;
    assert(op.phase === "failed" && /not healthy/.test(op.error!), `${op.phase} ${op.error}`);
    await answersWith("a.test", "v0", 5000);
    assert(
      (await vm("journalctl -u avps-hostd -n 30 --no-pager -o cat")).includes("recording why"),
      "the database was never locked",
    );
    return "the old version came back";
  },

  async "20-apps-are-apart"() {
    await reset();
    await good("a", "v0");
    await good("b", "b0");
    const id = (app: string) => vm(`docker ps -q --filter label=avps.app=${idOf(app)}`);
    const address = await vm(
      `docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' ${await id("b")}`,
    );

    const from = async (app: string, url: string) =>
      vm(
        `docker exec ${await id(app)} bun -e 'const r = await fetch("${url}", { redirect: "manual", signal: AbortSignal.timeout(3000), tls: { rejectUnauthorized: false } }).then((r) => r.status, () => 0); console.log(r)'`,
      );

    assert(
      (await from("b", `http://${address}:3000/health`)) === "200",
      "the address of b is wrong, so this test proves nothing",
    );
    assert((await from("a", `http://${address}:3000/health`)) === "0", "one app reaches the private port of another");
    const server = await vm(
      `docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' ${await id("a")}`,
    );
    assert(
      (await from("a", `http://${server}:80/`)) !== "0",
      "the address of the server is wrong, so the next line proves nothing",
    );
    for (const port of [2019, 2020])
      assert((await from("a", `http://${server}:${port}/`)) === "0", `an app reaches port ${port} of the server`);
    assert((await from("a", "https://registry.npmjs.org/")) === "200", "an app cannot reach the internet");
    assert(
      (await vm(
        `docker exec ${await id("a")} sh -c 'grep CapEff /proc/1/status | cut -f2; cat /sys/fs/cgroup/pids.max'`,
      )) === "00000000a80405fb\n4096",
      "the limits of the container",
    );
    // Somebody cleans up networks while the app is down.
    await vm(
      `systemctl stop avps-hostd; docker update --restart no ${await id("a")}; docker stop -t 2 ${await id("a")}; docker network prune -f; systemctl start avps-hostd`,
    );
    await settled();
    await answersWith("a.test", "v0", 20_000);
    await good("a", "v1");
    await remove("a");
    await remove("b");
    assert((await vm("docker network ls -q --filter label=avps.app")) === "", "networks were left behind");
    return "each app has its own network";
  },

  async "21-docker-forgets-a-container"() {
    // Docker is killed in the few milliseconds in which it starts the new version, and hostd too. Docker then says that the
    // new version does not run, although it does. It shares its volume with the old one, so it must end before that one starts.
    await reset();
    await good("a", "v0");
    let forgotten = 0,
      tries = 0;
    for (; forgotten < 3 && tries < 25; tries++) {
      await failpoint("before:start-new", "pause");
      const s = await spec("a", `v${tries + 1}`);
      void api
        .call("POST", "/apps/release", { key: `forget-${tries}`, ref: refOf("a"), spec: s }, { retry: false })
        .catch(() => {});
      await pausedAt("before:start-new");
      const since = await vm("date +%s.%N");
      const kill =
        vm(`group=/sys/fs/cgroup/system.slice/docker-$(docker ps -aq --no-trunc --latest).scope; docker=$(pidof dockerd) hostd=$(systemctl show -P MainPID avps-hostd); touch /tmp/watching
        for ((i = 0; i < 2000000; i++)); do [ -e $group ] && break; done; sleep 0.0${tries % 5}; kill -9 $docker $hostd; rm -f /tmp/watching`);
      await vm("until [ -e /tmp/watching ]; do sleep 0.05; done");
      await resume().catch(() => {});
      await kill;
      const op = (await settled()).ops.find((o) => o.key === `forget-${tries}`)!;
      assert(["failed", "succeeded"].includes(op.phase), `the release is ${op.phase}`);
      if ((await vm(`journalctl -u avps-hostd --since @${since} --no-pager -o cat`)).includes("had forgotten"))
        forgotten++;
      await assertNeverTwo();
      if (op.phase === "failed") await answersWith("a.test", "v0", 10_000);
      else await good("a", "v0");
      await assertContainers(["a"]);
    }
    assert(
      forgotten === 3,
      `Docker forgot a container ${forgotten} times in ${tries} tries, so this proves too little`,
    );
    return { forgotten, tries };
  },

  async "22-image-cleanup"() {
    await reset();

    const build = (label: string, extra = "") =>
      vm(
        `cd $(mktemp -d) && printf 'FROM avps-test:one\nENV LABEL=${label}\n${extra}' > Dockerfile && docker build -q . && sync`,
      );

    await image();
    const images: string[] = [];

    const deploy = async (version: string, extra?: string) => {
      const id = (await build(version, extra)).split("\n").at(-1)!;
      images.push(id);
      const op = await release("a", await spec("a", version, { image: id }));
      assert(op.phase === "succeeded", `releasing ${version}: ${op.phase} ${op.error}`);
      return op;
    };

    const cleanup = async (command = "docker image prune --all --force") => {
      await vm(command);
      imageIsGone();
    };

    const lives = async (version: string, imageId: string) => {
      await answersWith("a.test", version, 10_000);
      assert(
        (await vm("docker inspect -f '{{.Image}}' $(docker ps -q --filter label=avps.op)")) === imageId,
        `${version} runs with another image`,
      );
      await assertContainers(["a"]);
    };

    const unnamed = async () =>
      (await vm("docker volume ls -q")).split("\n").filter((v) => /^[0-9a-f]{64}$/.test(v)).length;
    const v1 = await deploy("v1", "RUN mkdir /cache && touch /cache/file\\nVOLUME /cache\\n");
    assert((await unnamed()) === 1, "holding the image made a volume"); // the one of the app itself
    const v2 = await deploy("v2");
    await deploy("v3");
    await cleanup();
    await lives("v3", images[2]!);
    // The nightly cleanup of a server, and then a rollback.
    const back = await rollback("a", v2.id);
    assert(back.phase === "succeeded", `no rollback after a cleanup: ${back.error}`);
    await lives("v2", images[1]!);
    await cleanup();
    const further = await rollback("a", v1.id);
    assert(further.phase === "succeeded", `no second rollback after a cleanup: ${further.error}`);
    await lives("v1", images[0]!);
    // Our containers are removed: hostd makes them again when it starts. An older hostd had none.
    await vm("docker container prune --force; systemctl restart avps-hostd");
    await settled();
    await assertContainers(["a"]);
    // Somebody else's container with our name: left alone, and the release goes on.
    const next = further.id + 1;
    await vm(`docker create --name avps-t-a-a-r${next}-image --label mine=yes avps-keep:r${further.id}`);
    await image();
    await deploy("v4");
    assert((await vm("docker ps -aq --filter label=mine=yes | wc -l")) === "1", "a foreign container was removed");
    await vm("docker rm $(docker ps -aq --filter label=mine=yes); systemctl restart avps-hostd");
    await settled();
    await lives("v4", images[3]!);
    // Everything that does not run is removed: no rollback, but the live version stays up.
    await cleanup("docker system prune --all --force");
    const v = new Visitors("a.test", 40);
    const gone = await rollback("a", v2.id);
    await v.stop();
    assert(
      gone.phase === "failed" && /release \d+ is no longer on the server/.test(gone.error!),
      `${gone.phase} ${gone.error}`,
    );
    assertVersions(v.answers, "a", ["v4"]);
    await vm("systemctl restart avps-hostd");
    await settled();
    await lives("v4", images[3]!);
    await remove("a");
    await assertContainers([]);
    assert(
      (await vm("docker images -q avps-keep; docker ps -aq --filter label=avps.image")) === "",
      "the deleted app left something",
    );
    return "rollbacks work after a cleanup";
  },

  async "23-image-holders"() {
    await reset();
    await image();
    const build = async (lines: string) =>
      (await vm(`printf 'FROM avps-test:one\\n${lines}' | docker build -q - && sync`)).split("\n").at(-1)!;
    const source = "ab".repeat(32),
      shared = await build("ENV LABEL=shared\\n"); // without a name of its own
    const name = (id: number) => `avps-t-a-a-r${id}-image`;

    const restart = async () => {
      await vm("systemctl restart avps-hostd");
      await settled();
    };

    /** All from one image that was built here, as after a change of nothing but a setting. */
    const deploy = async (version: string, id = shared) => {
      await vm(`docker tag ${id} avps-build:${source}`);
      const op = await release("a", await spec("a", version, { image: `source:${source}` }));
      assert(op.phase === "succeeded", `releasing ${version}: ${op.phase} ${op.error}`);
      return op.id;
    };

    const ids: number[] = [];
    for (let i = 1; i <= 5; i++) ids.push(await deploy(`v${i}`));
    await assertContainers(["a"]);
    // What a cleanup does to a shared image with Docker's older image store.
    await vm(`docker rmi avps-build:${source} avps-keep:r${ids[1]}`);
    const back = await rollback("a", ids[1]);
    assert(back.phase === "succeeded", `no rollback after the image lost a name: ${back.error}`);
    await answersWith("a.test", "v2", 10_000);
    await vm(`docker rmi avps-keep:r${ids[3]}`);
    await restart();
    await assertContainers(["a"]);
    // Docker cannot remove the container of a release that has to go. Everything else goes on.
    const folder = `/var/lib/docker/containers/${await vm(`docker inspect -f '{{.Id}}' ${name(ids[2]!)}`)}`;
    await vm(`chattr +i ${folder}/* ${folder}`);
    try {
      await deploy("v6");
      assert(
        (await vm(`docker ps -aq --filter name=${name(ids[2]!)}`)) !== "",
        "Docker could remove it, so this test proves nothing",
      );
      await restart();
      await deploy("v7");
      await answersWith("a.test", "v7", 10_000);
    } finally {
      await vm(`chattr -i ${folder} ${folder}/*`);
    }
    await restart();
    await assertContainers(["a"]);
    // One that came back after a power loss.
    await vm(
      `docker tag ${shared} avps-keep:r${ids[0]}; docker create --name ${name(ids[0]!)} --label avps.image=${ids[0]} avps-keep:r${ids[0]}`,
    );
    await restart();
    await assertContainers(["a"]);
    // Names of folders that Docker allows in an image, but not for a container.
    await deploy("v8", await build("VOLUME /cache /cache/\\nVOLUME cache\\n"));
    await assertContainers(["a"]);
    // The live version lost its image's name and its network, and has to come back from a release that fails.
    const live = await deploy("v9");
    const key = "bad-one";
    await failpoint("before:start-new", "pause");
    const bad = release("a", await spec("a", "bad", { behavior: "crash" }), key).catch(() => {});
    await pausedAt("before:start-new");
    await vm(
      `docker rmi avps-build:${source} avps-keep:r${live}; docker network rm $(docker network ls -q --filter label=avps.app)`,
    );
    await resume();
    await bad;
    await settled();
    await answersWith("a.test", "v9", 10_000);
    await assertContainers(["a"]);
    // Its image has one name left, that of the first release to go. Docker keeps that one while the others hold the image.
    await remove("a");
    const again = await build("ENV LABEL=again\\n");
    const [first, ...others] = [await deploy("w1", again), await deploy("w2", again), await deploy("w3", again)];
    await vm(`docker rmi avps-build:${source} ${others.map((id) => `avps-keep:r${id}`).join(" ")}`);
    assert((await vm("docker images avps-keep --format '{{.Tag}}'")) === `r${first}`, "the image has other names");
    await remove("a");
    assert(
      (await vm("docker images -q avps-keep; docker ps -aq --filter label=avps.image")) === "",
      "the deleted app left an image",
    );
    return "shared images, one that cannot be removed, a leftover, odd folders, a failed release and a deletion";
  },

  "5-crash-matrix": () => matrix(),
  "5b-random-crashes": () => random(),
};

async function assertHasRows(domain: string, acked: Set<string>) {
  const rows = new Set((JSON.parse((await ask(domain, "/rows", {}, 5000)).body) as { rows: string[] }).rows);
  for (const id of acked) assert(rows.has(id), "lost a confirmed write");
}

/** Waits until the injected failure really happened, or the test proves nothing. */
async function happened() {
  for (let i = 0; ; i++) {
    const armed = await point()
      .then((p) => p.armed)
      .catch(() => null);
    if (!armed) return;
    assert(i < 800, "step never reached");
    await sleep(25);
  }
}

const GOOD = [
  "check-domain",
  "get-image",
  "create",
  "maintenance",
  "stop-old",
  "snapshot",
  "start-new",
  "check-new",
  "commit",
  "open",
  "retire-old",
  "restart-policy",
  "finish",
];

const UNDO = ["undo-remove-new", "undo-restore", "undo-start-old", "undo-settle", "undo-open"];
const DELETE = ["delete-route", "delete-container", "delete-free"];
const VICTIMS = (process.env.VICTIMS ?? "client,kill-hostd,kill-caddy,kill-docker,power-loss").split(",");

async function matrix() {
  const results: {
    victim: string;
    at: string;
    flow: string;
    ok: boolean;
    expected: string;
    recoveryMs?: number;
    error?: string;
  }[] = [];
  let live = "v0";
  let schema = 1;
  let n = 0;
  let resets = 0;
  let asked = 0;
  await reset();
  await good("a", live, schema);
  await good("b", "b0");
  const rows = { acked: new Set<string>(), unsure: new Set<string>() };

  for (const victim of VICTIMS) {
    const cases = [
      ...GOOD.flatMap((s) => [
        ["good", `before:${s}`],
        ["good", `after:${s}`],
      ]),
      ...UNDO.flatMap((s) => [
        ["bad", `before:${s}`],
        ["bad", `after:${s}`],
      ]),
      ...["before:undo-new-volumes", "after:undo-new-volumes"].map((s) => ["first-bad", s]),
      ...DELETE.flatMap((s) => [
        ["delete", `before:${s}`],
        ["delete", `after:${s}`],
      ]),
    ] as [string, string][];
    for (const [flow, at] of cases) {
      n++;
      const app = flow === "good" || flow === "bad" ? "a" : "x";
      const previous = live;
      const version = flow === "good" ? `v${n}` : flow === "bad" ? `bad${n}` : `x${n}`;
      const key = `case-${n}`;
      if (flow === "delete") await good("x", "x-live");
      const behavior: Behavior = flow === "good" ? "good" : "migrate-then-unhealthy";
      const s = await spec(app, version, {
        behavior,
        schema: flow === "first-bad" ? 1 : schema + 1,
        seconds: flow === "good" ? 6 : 2,
      });
      const a = new Visitors("a.test", 25, 5);
      const b = new Visitors("b.test", 20);
      const x = new Visitors("x.test", 10);
      const result: (typeof results)[number] = { victim, at, flow, ok: false, expected: "" };
      try {
        await sleep(150);
        const held = await lease(app);
        const bootBefore = victim === "power-loss" ? await boot() : "";
        await failpoint(at, victim === "client" ? "pause" : victim);
        const [path, body] =
          flow === "delete"
            ? ["/apps/delete", { key, ref: refOf(app) }]
            : ["/apps/release", { key, ref: refOf(app), spec: s }];
        const client = Bun.spawn(
          [
            "bun",
            `${import.meta.dir}/client.ts`,
            JSON.stringify(api.target),
            JSON.stringify(held),
            path as string,
            JSON.stringify(body),
          ],
          { stdout: "ignore", stderr: "ignore" },
        );
        if (victim === "client") {
          await pausedAt(at);
          client.kill("SIGKILL");
          await client.exited;
          await resume();
        } else if (victim === "power-loss") {
          await rebooted(bootBefore);
          client.kill("SIGKILL");
        } else await happened();
        const crashed = performance.now();
        const state = await settled();
        client.kill("SIGKILL");
        const op = state.ops.at(-1)!;
        assert(op.key === key, "the request was not recorded");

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
          resets += b.answers.filter(isReset).length;
          asked += b.answers.length;
          const bad = b.answers.filter((r) => r.status !== 200 && !isReset(r));
          assert(!bad.length, `app B had ${bad.length} errors: ${JSON.stringify(bad[0])}`);
        }
        await assertRows("a.test", rows);
        await assertContainers(["a", "b"]);
        // Only x's kept volume may remain, and a failed first release leaves none.
        assert(
          !state.apps.some((r) => r.app === idOf("x")) && !state.domains.some((d) => d.app === idOf("x")),
          "app x was left behind",
        );
        assert(
          state.volumes.filter((v) => v.app === idOf("x")).length === (flow === "delete" ? 1 : 0),
          "x's volume is wrong",
        );
        // The same request again: the same single operation.
        const again = await (flow === "delete" ? remove(app, key) : release(app, s, key));
        assert(again.id === op.id && again.phase === op.phase, "a repeated request did something new");
        assert((await ask("a.test")).version === live, "a repeated request changed the live version");
        if (flow === "delete") {
          await vm(`docker volume rm ${state.volumes.find((v) => v.app === idOf("x"))!.docker_name}`);
          await sql(`DELETE FROM volumes WHERE app='${idOf("x")}'`);
        }
        if (victim === "kill-caddy") await calmCaddy();
        result.ok = true;
      } catch (e) {
        result.error = (e as Error).message;
        await Promise.all([a.stop(), b.stop(), x.stop()]);
      }
      results.push(result);
      console.log(
        `  ${result.ok ? "ok  " : "FAIL"} ${victim.padEnd(11)} ${flow.padEnd(9)} ${at.padEnd(26)} ${result.expected.padEnd(6)} ${result.recoveryMs ?? ""}ms ${result.error ?? ""}`,
      );
      if (!result.ok) {
        // Keep the evidence, then start the next case from a clean server.
        await failpoint().catch(() => {});
        await resume().catch(() => {});
        await vm("journalctl -u avps-hostd -n 25 --no-pager -o cat")
          .then((l) => console.log(l.replace(/^/gm, "      ")))
          .catch(() => {});
        await reset();
        live = "v0";
        schema = 1;
        rows.acked.clear();
        rows.unsure.clear();
        await good("a", live, schema);
        await good("b", "b0");
      }
    }
  }
  let starts: unknown;
  try {
    starts = await assertNeverTwo();
  } catch (e) {
    results.push({
      victim: "any",
      at: "whole run",
      flow: "never two writers",
      ok: false,
      expected: "",
      error: (e as Error).message,
    });
  }
  const failed = results.filter((r) => !r.ok);
  const slowest = Object.fromEntries(
    VICTIMS.map((v) => [v, Math.max(...results.filter((r) => r.victim === v).map((r) => r.recoveryMs ?? 0))]),
  );
  if (failed.length)
    throw Object.assign(new Error(`${failed.length} of ${results.length} cases failed`), { details: failed });
  return {
    cases: results.length,
    slowestRecoveryMs: slowest,
    appBWhenOnlyClientOrHostdDied: { requests: asked, resetsByCaddyReload: resets },
    containersStarted: starts,
  };
}

/** Kill things at random moments, not only between steps. Several crashes can hit one release and its recovery. */
async function random() {
  await reset();
  let live = "v0";
  let schema = 1;
  await good("a", live, schema);
  await good("b", "b0");
  const rows = { acked: new Set<string>(), unsure: new Set<string>() };
  const rounds = Number(process.env.ROUNDS ?? 60);
  const outcome = { old: 0, new: 0, neverAccepted: 0, crashes: 0 };
  for (let i = 1; i <= rounds; i++) {
    const isGood = Math.random() < 0.6;
    const version = `r${i}`;
    const s = await spec("a", version, {
      behavior: isGood ? "good" : "migrate-then-unhealthy",
      schema: schema + 1,
      seconds: isGood ? 6 : 1,
    });
    const v = new Visitors("a.test", 25, 5);
    const bootBefore = await boot();
    const held = await lease("a");
    const client = Bun.spawn(
      [
        "bun",
        `${import.meta.dir}/client.ts`,
        JSON.stringify(api.target),
        JSON.stringify(held),
        "/apps/release",
        JSON.stringify({ key: `random-${i}`, ref: refOf("a"), spec: s }),
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    let rebooting = false;
    for (let c = 0, max = 1 + Math.floor(Math.random() * 3); c < max && !rebooting; c++) {
      const wait = Math.random() * 1.2;
      const what = ["hostd", "hostd", "hostd", "caddy", "docker", "power"][Math.floor(Math.random() * 6)]!;
      outcome.crashes++;
      if (what === "power") {
        rebooting = true;
        await vm(`echo 1 > /proc/sys/kernel/sysrq; (sleep ${wait}; echo b > /proc/sysrq-trigger) >/dev/null 2>&1 &`);
      } else await vm(`sleep ${wait}; systemctl kill -s KILL ${what === "hostd" ? "avps-hostd" : what} || true`);
    }
    if (rebooting) await rebooted(bootBefore);
    client.kill("SIGKILL");
    await client.exited;
    await sleep(200);
    const op = (await settled()).ops.find((o) => o.key === `random-${i}`);
    const previous = live;
    if (!op)
      outcome.neverAccepted++; // the crash came before the request was accepted
    else if (op.phase === "succeeded") {
      assert(isGood, "a bad version went live");
      live = version;
      schema++;
      outcome.new++;
    } else outcome.old++;
    try {
      await answersWith("a.test", live, 60_000);
      await answersWith("b.test", "b0", 60_000);
      await sleep(150);
      await v.stop();
      for (const id of v.acked) rows.acked.add(id);
      for (const id of v.unsure) rows.unsure.add(id);
      assertVersions(v.answers, "a", live === previous ? [previous] : [previous, live]);
      await assertRows("a.test", rows);
      await assertContainers(["a", "b"]);
      await calmCaddy();
    } catch (e) {
      await v.stop();
      throw Object.assign(new Error(`round ${i}: ${(e as Error).message}`), {
        details: await vm("journalctl -u avps-hostd -n 40 --no-pager -o cat"),
      });
    }
    if (i % 10 === 0) console.log(`  ${i} rounds ok`, JSON.stringify(outcome));
  }
  return { rounds, ...outcome, rows: rows.acked.size, containersStarted: await assertNeverTwo() };
}

await suite("releases", tests);
