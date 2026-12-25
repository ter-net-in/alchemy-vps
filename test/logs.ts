// test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && bun test/logs.ts'
import { readFileSync } from "node:fs";
import { Cli, deploy, ok } from "./cli.ts";
import {
  api,
  ask,
  assert,
  assertContainers,
  calmCaddy,
  cli,
  failpoint,
  lease,
  pausedAt,
  point,
  refOf,
  release,
  remove,
  reset,
  resume,
  run,
  settled,
  sleep,
  spec,
  sql,
  suite,
  target,
  Visitors,
  vm,
} from "./lib.ts";

// cli.ts has built avps-test:one, using the same Bun as the regular test app.
const image = await vm(
  `mkdir -p /opt/avps-test/logs && cd /opt/avps-test/logs && cat > server.ts &&
  printf 'FROM avps-test:one\\nCOPY server.ts .\\n' > Dockerfile && docker build -qt avps-test:logs . && sync`,
  readFileSync(`${import.meta.dir}/log-app.ts`, "utf8"),
);

// A secret of several lines, where some lines are only a bracket.
const KEY = `{\n  "key": "planted-secret-in-json"\n}`;

const settings = async (v: string, app = "a") => {
  const s = await spec(app, v, { image, volume: false, seconds: 2 });
  return { ...s, secrets: { ...s.secrets, KEY } };
};

const mainPid = () => vm("systemctl show avps-hostd -p MainPID --value");

const launch = async (v: string, app = "a") => {
  const op = await release(app, await settings(v, app));
  assert(op.phase === (v.startsWith("bad") ? "failed" : "succeeded"), `release ${v}: ${op.phase} ${op.error}`);
  return op.id;
};

const args = (app: string) => ["--stack", "T", "--stage", app, app];

const show = async (...extra: string[]) => {
  const r = await cli("logs", ...args("a"), ...extra);
  assert(!r.code, `logs failed: ${r.text.slice(-300)}`);
  return r.text;
};

const path = "/logs?stack=T&stage=a&app=a";

const emit = async (data: string | Buffer<ArrayBuffer>, port = "stdout", app = "a") => {
  const r = await ask(`${app}.test`, `/${port}`, { method: "POST", body: data });
  assert(r.status === 200, `writing a test line: ${r.status} ${r.error}`);
};

const clean = (text: string) => {
  assert(!/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/.test(text), "control characters reached the reader");
  assert(!/planted-secret|secret-4242/.test(text), "a secret reached the reader");
};

async function waitFor(what: string, check: () => boolean | Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert(Date.now() < end, `timed out waiting for ${what}`);
    await sleep(50);
  }
}

function follow(...extra: string[]) {
  const p = Bun.spawn(
    [
      "bun",
      "bin/alchemy-vps.ts",
      "logs",
      target.destination,
      "-i",
      target.identityFile,
      "--known-hosts",
      target.knownHostsFile,
      ...args("a"),
      "--follow",
      ...extra,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  let text = "";
  for (const stream of [p.stdout, p.stderr])
    void (async () => {
      for await (const chunk of stream) text += Buffer.from(chunk).toString();
    })();
  return {
    p,
    text: () => text,

    sees: (s: string) =>
      waitFor(s, () => {
        assert(text.includes(s) || p.exitCode === null, `log ended before ${s}: ${text.slice(-300)}`);
        return text.includes(s);
      }),
  };
}

await suite("logs", {
  async "1-live"() {
    await reset();
    const id = await launch("live");
    await launch("another", "b");
    await emit("from stdout\n");
    await emit("\x1b[31mfrom stderr\x1b[0m\r\x07\u009b\u202e planted-secret-4242\n", "stderr");
    await emit(`{"level":"info"} port 3001\nname\tsize\n${KEY}\n`);
    await sleep(100);
    const text = await show("--since", "1h", "--release", String(id));
    clean(text);
    assert(
      text.includes('{"level":"info"} port 3001') && text.includes("name  size") && !text.includes("[31m"),
      `damaged lines: ${text.slice(-600)}`,
    );
    assert(
      text.includes("from stdout") &&
        text.includes("from stderr") &&
        text.includes("starting a live") &&
        !text.includes("another"),
      "wrong streams or app",
    );
    await sleep(2100);
    await emit("one\ntwo\nthree\n");
    const recent = await show("--since", "2s");
    assert(recent.includes("one") && !recent.includes("starting"), "--since ignored");
    const last = await show("--lines", "2");
    assert(last.split("\n").length === 3 && last.includes("two") && last.includes("three"), `wrong tail: ${last}`);
    assert(!(await show("--lines", "0")), "asked for zero lines");
    await emit(Buffer.concat([Buffer.from([0, 0xff, 0x9b]), Buffer.from("binary\n")]));
    await emit("a".repeat(16380) + "planted-secret-4242" + "b".repeat(512 * 1024) + "end-of-long-line\n");
    const big = await show();
    clean(big);
    assert(
      big.length > 500_000 && big.includes("binary") && big.includes("end-of-long-line"),
      `lost long or binary output (${big.length} bytes)`,
    );
    return { bytes: big.length };
  },

  async "2-failures"() {
    await reset();
    const first = await launch("bad-big");
    await assertContainers([]);
    const archived = (id: number, ...extra: string[]) => show("--release", String(id), ...extra);
    const text = await archived(first, "--lines", "10000");
    clean(text);
    assert(
      !text.includes("discard this prefix") && text.includes("last bytes bad-big") && text.length > 220_000,
      `wrong end kept: ${text.length}, ${text.slice(-100)}`,
    );
    const size = (await sql("SELECT length(CAST(lines AS BLOB)) AS bytes FROM failed_logs"))[0].bytes;
    assert(size <= 256 * 1024, `kept ${size} bytes`);
    assert((await vm("stat -c '%U %a' /var/lib/avps/hostd.sqlite")) === "root 600", "other users can read saved logs");
    const wrong = await cli("logs", ...args("b"), "--release", String(first));
    assert(wrong.code !== 0 && !wrong.text.includes("bad-big"), "another app read the log");
    const b = await launch("bad-b", "b");
    await launch("live");
    const second = await launch("bad-health");
    assert(
      (await archived(second, "--lines", "1")).includes("last bytes bad-health"),
      "lost unterminated output when stopped",
    );
    await launch("bad-third");
    await launch("bad-fourth");
    const kept = (await sql("SELECT op FROM failed_logs ORDER BY op")).map((r) => r.op);
    assert(kept.length === 4 && kept[0] === b && kept[1] === second, `wrong history: ${kept}`);
    assert((await cli("logs", ...args("a"), "--release", String(first))).code !== 0, "expired log was returned");
    assert((await ask("a.test")).version === "live", "old release was disturbed");
    await remove("a");
    assert(
      (await sql("SELECT op FROM failed_logs")).map((r) => r.op).join() === String(b),
      "deleting an app did not clear just its own logs",
    );
    const gone = await remove("b").then(() => "", String);
    assert(
      /does not exist/.test(gone) && !(await sql("SELECT op FROM failed_logs")).length,
      `an app that was never live kept its logs: ${gone}`,
    );
    return { size, kept };
  },

  async "3-follow"() {
    await reset();
    const first = await launch("old");
    await launch("other", "b");
    const visitors = new Visitors("b.test", 15);
    const live = follow();
    const pinned = follow("--release", String(first));
    try {
      await live.sees("starting a old");
      await pinned.sees("starting a old");
      await sleep(14_000); // longer than Bun's idle timeout
      await emit("still awake\n");
      await live.sees("still awake");
      await failpoint("before:commit", "pause");
      const next = launch("new");
      await pausedAt("before:commit");
      await sleep(600);
      assert(!live.text().includes("starting a new"), "showed a release before commit");
      await resume();
      await next;
      await live.sees("starting a new");
      await waitFor("pinned follower to stop", () => pinned.p.exitCode !== null);
      assert(
        !pinned.text().includes("starting a new") && pinned.p.exitCode === 0,
        "pinned follower switched releases or failed",
      );
      await launch("bad-undo");
      await emit("after undo\n");
      await live.sees("after undo");
      assert(
        !live.text().includes("bad-undo") && live.text().split("still awake").length === 2,
        "wrong release or replayed logs",
      );
      live.p.kill("SIGINT");
      await waitFor("Ctrl-C", () => live.p.exitCode !== null);
    } finally {
      live.p.kill();
      pinned.p.kill();
      await resume();
      await visitors.stop();
    }
    assert(
      visitors.answers.length > 100 && visitors.answers.every((a) => a.version === "other" && a.status === 200),
      "visitors to b were disturbed",
    );
    return { requests: visitors.answers.length };
  },

  async "4-limits"() {
    await reset();
    await launch("live");
    const slots: AbortController[] = [];

    async function open() {
      const stop = new AbortController();
      slots.push(stop);
      const stream = api.stream(path + "&follow=true", stop.signal);
      const result = await stream.next();
      assert(!result.done, "follow ended early");
      // Keep reading until disconnected, including when there are no new lines.
      void (async () => {
        for await (const _ of stream) {
        }
      })().catch(() => {});
    }

    const full = async () => {
      const r = await api
        .fetch("http://x" + path + "&follow=true", { signal: AbortSignal.timeout(2000) })
        .catch(() => undefined);
      assert(r?.status === 429, `a ninth follower got ${r?.status ?? "a stream"}`);
    };

    const dockerSockets = async () => Number(await vm("ss -Hxnp | grep '/docker.sock' | grep -c ESTAB || true"));
    let active = 0;
    const killed = follow();
    try {
      await killed.sees("starting a live");
      for (let i = 0; i < 7; i++) await open();
      await full();
      assert((await show()).includes("starting a live"), "followers blocked a normal log read");
      killed.p.kill("SIGKILL");
      await killed.p.exited;
      await sleep(600);
      await open();
      await full();
      slots[0]!.abort();
      await sleep(600);
      await open();
      await full();
      await sleep(200);
      active = await dockerSockets();
    } finally {
      killed.p.kill();
      for (const stop of slots) stop.abort();
    }
    await waitFor("all eight Docker streams to close", async () => active - (await dockerSockets()) >= 8);
    return { followers: 8, closed: active - (await dockerSockets()) };
  },

  async "5-alchemy"() {
    await reset();
    await ok(deploy("deploy", "good", "prod", { IMAGE: image }));
    await emit("earlier\nlast historical\n", "stdout", "prod");
    api.project = (await sql("SELECT project FROM stack_owners"))[0].project;
    const lock = await api.call("POST", "/lease", { stack: "Test", stage: "prod" });
    const logs = (...extra: string[]) => new Cli("reader", ["logs", "--stage", "prod", "--resource", "api", ...extra]);
    try {
      const history = await ok(logs("--since", "1h", "--limit", "1"));
      assert(
        history.text.includes("[api] last historical") && !history.text.includes("earlier"),
        `wrong history: ${history.text.slice(-400)}`,
      );
      const future = await ok(logs("--since", "2999-01-01T00:00:00Z"));
      assert(!future.text.includes("last historical"), "Alchemy ignored --since");
      const tail = logs("--tail");
      try {
        await waitFor(
          "Alchemy tail to open",
          async () =>
            (await api.call<any[]>("POST", "/debug/requests", {})).filter(
              (r) => r.client === "reader" && r.path === "/logs",
            ).length >= 3,
          10_000,
        );
        await sleep(200);
        await emit("alchemy live planted-secret-4242\n", "stderr", "prod");
        await tail.sees(/\[api\] alchemy live/);
        assert(
          !tail.text.includes("planted-secret") && !tail.text.includes("earlier"),
          "tail leaked secrets or replayed history",
        );
        tail.signal("SIGINT");
        await tail.exit(5000);
      } finally {
        tail.signal("SIGKILL");
      }
      const requests = await api.call<any[]>("POST", "/debug/requests", {});
      assert(!requests.some((r) => r.client === "reader" && r.path.startsWith("/lease")), "Alchemy asked for a lease");
    } finally {
      await api.call("POST", "/lease/release", lock);
      api.project = undefined;
    }
    const bad = deploy("deploy", "bad-alchemy", "prod", { IMAGE: image });
    assert((await bad.exit()) !== 0, "bad deploy succeeded");
    const id = (await sql("SELECT op FROM failed_logs"))[0]?.op;
    assert(
      id && bad.text.includes("alchemy-vps logs") && bad.text.includes(`--release ${id}`),
      `no log command: ${bad.text.slice(-900)}`,
    );
    const result = await cli("logs", "--stack", "Test", "--stage", "prod", "api", "--release", String(id));
    assert(result.code === 0 && result.text.includes("bad-alchemy"), "the command does not find the failed release");
    clean(result.text);
    return "history, tail under a lease, failed deployment";
  },

  async "6-input"() {
    await reset();
    await launch("live");
    const bad = [
      "&lines=-1",
      "&lines=10001",
      "&lines=1e2",
      "&since=no",
      "&release=0",
      "&release=1%26x",
      "&follow=1",
      "&app=b",
      "&container=other",
      "&since=-1",
    ];
    for (const suffix of bad) {
      const r = await api.fetch("http://x" + path + suffix, { signal: AbortSignal.timeout(1000) });
      assert(r.status === 400, `${suffix} gave ${r.status}`);
    }
    for (const q of ["stack=T&stage=a", "stack=T&stage=a&app=%1B", "stack=&stage=a&app=a"]) {
      assert((await api.fetch("http://x/logs?" + q)).status === 400, "accepted a bad name");
    }
    for (const arg of ["--since=1w", "--lines=-1", "--release=1.5"]) {
      assert((await cli("logs", ...args("a"), arg)).code !== 0, `accepted ${arg}`);
    }
    const name = "avps-t-a-a-r1";
    await vm(
      `docker rename ${name} renamed && docker run -d --name ${name} --label avps.op=1 --label avps.app=T/b/b avps-test:one echo foreign-log`,
    );
    try {
      const r = await cli("logs", ...args("a"));
      assert(
        r.code !== 0 && /no longer matches/.test(r.text) && !r.text.includes("foreign-log"),
        `read the wrong container: ${r.text}`,
      );
    } finally {
      await vm(`docker rm -f ${name}; docker rename renamed ${name}`);
    }
    assert((await ask("a.test")).version === "live", "the app stopped");
    return "bad CLI and hostd inputs, foreign labels";
  },

  async "7-crashes"() {
    await reset();
    await launch("live");
    await launch("other", "b");
    let cases = 0;
    for (const victim of ["client", "kill-hostd", "kill-docker", "kill-caddy", "power-loss"])
      for (const at of ["before:undo-log", "after:undo-log"]) {
        const key = `bad-${victim}-${at.split(":")[0]}`;
        const boot = () => vm("cat /proc/sys/kernel/random/boot_id");
        const before = victim === "power-loss" ? await boot() : "";
        const body = { key, ref: refOf("a"), spec: await settings(key) };
        await failpoint(at, victim === "client" ? "pause" : victim);
        const client = Bun.spawn(
          [
            "bun",
            "test/client.ts",
            JSON.stringify(target),
            JSON.stringify(await lease("a")),
            "/apps/release",
            JSON.stringify(body),
          ],
          { stdout: "ignore", stderr: "ignore" },
        );
        try {
          if (victim === "client") {
            await pausedAt(at);
            client.kill("SIGKILL");
            await client.exited;
            await resume();
          } else if (victim === "power-loss") {
            await waitFor(
              "reboot",
              () =>
                boot().then(
                  (id) => id !== before,
                  () => false,
                ),
              90_000,
            );
          } else {
            await waitFor(
              at,
              () =>
                point().then(
                  (p) => !p.armed,
                  () => true,
                ),
              20_000,
            );
          }
          const state = await settled();
          const op = state.ops.at(-1)!;
          assert(op.key === key && op.phase === "failed", `${key}: wrong release`);
          assert((await show("--release", String(op.id))).includes(`last bytes ${key}`), `${key}: log lost`);
          await assertContainers(["a", "b"]);
          await waitFor(
            "both sites",
            async () => (await ask("a.test")).version === "live" && (await ask("b.test")).version === "other",
            30_000,
          );
          if (victim === "kill-caddy") await calmCaddy();
          cases++;
        } finally {
          client.kill("SIGKILL");
        }
      }
    return { cases };
  },

  async "8-slow-client"() {
    await reset();
    await launch("live");
    const rss = async () =>
      Number(await vm(`awk '/VmRSS/ { print $2 }' /proc/$(systemctl show avps-hostd -p MainPID --value)/status`));
    const before = await rss();
    const reader = await vm(
      `curl --unix-socket /run/avps/hostd.sock -sN --limit-rate 1 -H 'x-avps-protocol: 1' -H 'x-avps-client: slow' 'http://hostd${path}&follow=true' </dev/null >/dev/null 2>&1 & echo $!`,
    );
    try {
      await waitFor("slow follower", async () =>
        (await api.call<any[]>("POST", "/debug/requests", {})).some((r) => r.client === "slow" && r.status === 200),
      );
      await sleep(200);
      const r = await ask("a.test", "/flood", {}, 30_000);
      assert(r.version === "live", `busy app stopped: ${r.status} ${r.error}`);
      await sleep(500);
      await vm(`kill -0 ${reader}`);
      const growth = (await rss()) - before;
      assert(growth < 64 * 1024, `hostd grew by ${growth} KiB for 128 MiB of unread output`);
      await launch("new");
      assert((await ask("a.test")).version === "new", "slow reader blocked release");
      return { growthKiB: growth };
    } finally {
      await vm(`kill ${reader} || true`);
    }
  },

  async "9-readers-that-leave"() {
    await reset();
    await launch("live");
    const pid = await mainPid();
    const flood = ask("a.test", "/flood", {}, 60_000);
    for (let i = 0; i < 12; i++) {
      await vm(
        `curl --unix-socket /run/avps/hostd.sock -sN --limit-rate 1 -m 0.${3 + (i % 6)} -H 'x-avps-protocol: 1' 'http://hostd${path}&lines=10000${i % 2 ? "&follow=true" : ""}' </dev/null >/dev/null 2>&1 || true`,
      );
      assert((await mainPid()) === pid, `hostd stopped after reader ${i + 1} left`);
    }
    await flood;
    for (let i = 0; i < 3; i++) {
      const r = await run([
        "bash",
        "-c",
        `bun bin/alchemy-vps.ts logs ${target.destination} -i ${target.identityFile} --known-hosts ${target.knownHostsFile} ${args("a").join(" ")} --lines 10000 | head -3; exit \${PIPESTATUS[0]}`,
      ]);
      assert(!/EPIPE|rror/.test(r.text) && r.code === 0, `logs | head: ${r.code} ${r.text.slice(-200)}`);
    }
    await sleep(500);
    assert((await mainPid()) === pid, "hostd stopped after `logs | head`");
    return "15 readers left, hostd stayed";
  },

  async "10-a-container-of-somebody-else"() {
    await reset();
    await launch("live");
    await failpoint("before:undo-log", "pause");
    const failing = launch("bad-swapped");
    await pausedAt("before:undo-log");
    const name = await vm("docker ps -a --filter label=avps.op=2 --format '{{.Names}}'");
    assert(name, "no container of the failed release");
    await vm(`docker rename ${name} moved-away && docker run -d --name ${name} avps-test:one echo foreign`);
    try {
      await resume();
      await failing;
    } finally {
      await vm(`docker rm -f ${name} moved-away 2>/dev/null || true`);
    }
    assert((await ask("a.test")).version === "live", "the undo did not bring the old version back");
    return "the undo goes on without the log";
  },
});
