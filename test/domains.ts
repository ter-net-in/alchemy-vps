// Public and private releases, through the real hostd, Docker and Caddy. bun test/domains.ts [number ...]
import { readFileSync } from "node:fs";
import { connect } from "node:tls";
import * as Redacted from "effect/Redacted";
import { toSpec } from "../src/app.ts";
import type { AppSpec, AppStatus, OpView } from "../src/protocol.ts";
import {
  api,
  ask,
  assert,
  assertContainers,
  cli,
  failpoint,
  idOf,
  image,
  IP,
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
  vm,
} from "./lib.ts";

const names = { domain: "main.test", alsoAt: ["alias.test"], redirectFrom: ["www.test"] };
const before = ["alias.test", "main.test", "www.test"];
const changed = { domain: "alias.test", alsoAt: ["www.test"], redirectFrom: ["next.test"] };
const after = ["alias.test", "next.test", "www.test"];

const live = async (app: string) => (await api.call<AppStatus[]>("POST", "/apps/status", { ref: refOf(app) }))[0]!;

async function held(app: string, expected: string[]) {
  const all = await sql<{ domain: string }>(`SELECT domain FROM domains WHERE app='${idOf(app)}' ORDER BY domain`);
  const got = all.map((r) => r.domain).join();
  assert(got === expected.join(), `${app} holds [${got}], expected [${expected}]`);
}

async function ok(run: Promise<OpView>) {
  const op = await run;
  assert(op.phase === "succeeded", `release ${op.id} ${op.phase} ${op.error}`);
  return op;
}

async function refused(run: Promise<unknown>, status: number, why: RegExp) {
  const e = await run.then(
    () => undefined,
    (e: Error & { status: number }) => e,
  );
  assert(e?.status === status && why.test(e.message), `expected ${status} ${why}, got ${e?.status} ${e?.message}`);
}

async function serves(domain: string, version: string) {
  for (let i = 0; ; i++) {
    const a = await ask(domain, "/", { redirect: "manual" });
    if (a.status === 200 && a.version === version && JSON.parse(a.body).version === version) return;
    assert(i < 60, `${domain} should serve ${version}, got ${a.status} ${a.version} ${a.error ?? ""}`);
    await sleep(100);
  }
}

async function redirects(domain: string, target: string) {
  const path = "/a%2Fb/some%20thing?x=1&x=2&next=%2Fthere";
  const r = await fetch(`https://${IP}${path}`, {
    headers: { host: domain },
    redirect: "manual",
    tls: { rejectUnauthorized: false },
    signal: AbortSignal.timeout(5000),
  } as RequestInit);
  assert(
    r.status === 301 && r.headers.get("location") === `https://${target}${path}`,
    `${domain} gave ${r.status} ${r.headers.get("location")}`,
  );
}

async function hidden(op: OpView) {
  const [row] = await sql<{ port: number }>(`SELECT port FROM ops WHERE id=${op.id}`);
  const routes = await vm("cat /etc/caddy/avps/managed.caddy");
  assert(
    !routes.includes(`:${row!.port}\n`) && !routes.includes(`@r${op.id} `) && !routes.includes("undefined"),
    "a private app has a Caddy route",
  );
  assert(!(await vm(`docker port $(docker ps -q --filter label=avps.op=${op.id})`)), "a private app published a port");
  const response = await fetch(`http://${IP}:${row!.port}/`, {
    redirect: "manual",
    signal: AbortSignal.timeout(1000),
  }).catch(() => undefined);
  assert(!response, "a private app is reachable from outside");
  const status = await live(op.app.app);
  assert(
    status.running &&
      !("domain" in status.live) &&
      !("certificate" in status) &&
      !Object.keys(status.certificates ?? {}).length,
    "private status has a domain or certificate",
  );
}

await suite("domains", {
  async "1-settings"() {
    await reset();
    const old = await spec("a", "one");
    const current = toSpec(
      {
        source: { image: old.image },
        domain: "A.test",
        port: 3000,
        strategy: "replace",
        volumes: [...old.volumes],
        health: old.health,
        healthSeconds: old.healthSeconds,
        env: { ...old.env, TOKEN: Redacted.make(old.secrets.TOKEN!) },
      },
      old.image,
    );
    assert(Bun.deepEquals(old, current), `single-domain settings changed: ${JSON.stringify(current)}`); // hostd ignores their order
    const op = await ok(release("a", old));
    assert((await ok(release("a", current))).id === op.id, "an unchanged app was deployed again");
    const invalid = [
      { domain: ["a.test"] },
      { domain: null },
      { domain: "" },
      { port: undefined },
      { domain: undefined, port: 0 },
      { domain: undefined, alsoAt: ["x.test"] },
      { domain: undefined, redirectFrom: ["x.test"] },
      { alsoAt: "x.test" },
      { redirectFrom: null },
      { alsoAt: [null] },
      { redirectFrom: [["a.test"]] },
      { redirectFrom: ["A.test"] },
      { alsoAt: ["x.test {\n respond bad\n}"] },
      { redirectFrom: ["*.test"] },
      { alsoAt: ["a.test"] },
      { alsoAt: ["x.test", "x.test"] },
      { alsoAt: ["x.test"], redirectFrom: ["x.test"] },
      { alsoAt: Array.from({ length: 99 }, (_, i) => `h${i}.test`), redirectFrom: ["one.test"] },
      { domain: undefined, port: undefined, healthSeconds: "60" },
      { domain: undefined, health: ["/health"] },
    ];
    for (const change of invalid)
      await refused(release("a", { ...old, ...change } as AppSpec), 400, /domain|port|health|alsoAt/i);
    assert((await settled()).ops.length === 1, "bad settings were recorded");
    await held("a", ["a.test"]);
    return { refused: invalid.length };
  },

  async "2-names"() {
    await reset();
    const a = {
      ...(await spec("a", "one")),
      ...names,
      alsoAt: ["alias.test", "more.test"],
      redirectFrom: ["www.test", "old.test"],
    };
    await ok(release("a", a));
    for (const name of [a.domain, ...a.alsoAt]) await serves(name, "one");
    for (const name of a.redirectFrom) await redirects(name, a.domain);
    const all = [...before, "more.test", "old.test"].sort();
    await held("a", all);
    for (let i = 0; ; i++) {
      const status = await live("a");
      if (status.certificate === "ready" && all.every((d) => status.certificates?.[d] === "ready")) break;
      assert(i < 30, `missing certificates: ${JSON.stringify(status.certificates)}`);
      await sleep(200);
    }
    const result = await cli("status");
    assert(
      result.code === 0 &&
        all.every((d) => result.text.includes(d)) &&
        result.text.match(/certificate +ready/g)?.length === all.length,
      result.text,
    );
    // A request line that browsers never send must not redirect to somebody else.
    const raw = await new Promise<string>((done, no) => {
      let text = "";
      const s = connect({ host: IP, port: 443, servername: "www.test", rejectUnauthorized: false }, () =>
        s.write("GET foo:@evil.test/ HTTP/1.1\r\nhost: www.test\r\nconnection: close\r\n\r\n"),
      );
      s.on("data", (d) => {
        text += d;
      })
        .on("close", () => done(text))
        .on("error", no);
    });
    assert(/^HTTP/.test(raw) && !/evil/.test(raw), `open redirect: ${raw.slice(0, 200)}`);
    const plain = await fetch(`http://${IP}/a?b=1`, { headers: { host: "www.test" }, redirect: "manual" });
    assert(
      plain.status === 308 && plain.headers.get("location") === "https://www.test/a?b=1",
      `HTTP gave ${plain.status} ${plain.headers.get("location")}`,
    );
    const b = await spec("b", "other");
    for (const name of all)
      await refused(
        release("b", { ...b, alsoAt: ["free.test"], redirectFrom: [name] }),
        409,
        /already used by T\/a\/a/,
      );
    await held("b", []);
    // Same resource ID, different owner kind.
    await sql(`INSERT INTO domains VALUES ('files.test','site:${idOf("b")}')`);
    await refused(release("b", { ...b, alsoAt: ["files.test"] }), 409, /already used by site T\/b\/b/);
    await refused(release("b", { ...b, alsoAt: ["Not Good"] }), 400, /"Not Good" is not a domain name/);
    await ok(release("b", b));
    for (const conflict of [{ alsoAt: ["plain.test"] }, { redirectFrom: ["x.wild.test"] }]) {
      const op = await release("a", { ...a, ...conflict });
      assert(op.phase === "failed" && /already served/.test(op.error!), `handwritten site: ${op.phase} ${op.error}`);
    }
    await held("a", all);
    await serves("b.test", "other");
    await serves("more.test", "one");
    await redirects("old.test", a.domain);
    await remove("a");
    await held("a", []);
    await ok(release("b", { ...b, alsoAt: all }));
    for (const d of all) await serves(d, "other");
    await refused(release("a", { ...a, domain: "files.test" }), 409, /already used by site T\/b\/b/);
    return { names: all.length };
  },

  async "3-reservations"() {
    await reset();
    const a = { ...(await spec("a", "one")), ...names },
      next = { ...(await spec("a", "two")), ...changed };
    const first = await ok(release("a", a));
    const b = await spec("b", "other");
    await ok(release("b", b));
    const both = ["alias.test", "main.test", "next.test", "www.test"];
    // Even just before an undo settles, neither set is available to another app.
    await failpoint("before:undo-settle", "pause");
    const bad = release("a", { ...(await spec("a", "bad", { behavior: "crash" })), ...changed });
    await pausedAt("before:undo-settle");
    try {
      await held("a", both);
      for (const domain of both) await refused(release("b", { ...b, domain }), 409, /already used/);
      await serves("b.test", "other");
    } finally {
      await resume();
    }
    assert((await bad).phase === "failed", "the broken release went live");
    await held("a", before);
    await serves("alias.test", "one");
    await redirects("www.test", "main.test");
    await failpoint("before:commit", "pause");
    const moving = release("a", next);
    await pausedAt("before:commit");
    try {
      await held("a", both);
      for (const domain of before) {
        const response = await ask(domain, "/", { redirect: "manual" });
        assert(response.status === 503 && /maintenance/.test(response.body), `${domain} bypassed maintenance`);
      }
      await failpoint("after:commit", "pause");
    } finally {
      await resume();
    }
    await pausedAt("after:commit");
    try {
      await held("a", after);
      // Caddy still has the old names. Only the new redirect needs a certificate.
      const { certificates } = await live("a");
      assert(
        certificates?.["alias.test"] === "ready" && certificates["next.test"] === "pending",
        `certificates before opening: ${JSON.stringify(certificates)}`,
      );
      await ok(release("b", { ...b, alsoAt: ["main.test"] }));
      await serves("main.test", "other");
    } finally {
      await resume();
    }
    await ok(moving);
    await refused(rollback("a", first.id), 409, /main.test is already used by T\/b\/b/);
    await held("a", after);
    await serves("www.test", "two");
    await redirects("next.test", "alias.test");
    await ok(release("b", b));
    await ok(rollback("a", first.id));
    await held("a", before);
    await redirects("www.test", "main.test");
    await serves("alias.test", "one");
    await ok(release("b", { ...b, domain: "next.test" }));
    await serves("next.test", "other");
    return "both sets held until commit or undo, released names reusable, rollback checks again";
  },

  async "4-private-port"() {
    await reset();
    const pub = { ...(await spec("a", "public")), ...names };
    const first = await ok(release("a", pub));
    const privateSpec = { ...(await spec("a", "private")), domain: undefined };
    const op = await ok(release("a", privateSpec));
    await held("a", []);
    await hidden(op);
    await ok(release("b", await spec("b", "neighbour")));
    const address = await vm(
      `docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' $(docker ps -q --filter label=avps.op=${op.id})`,
    );

    const reach = (from: string) =>
      vm(
        `docker exec $(docker ps -q --filter label=avps.app=${idOf(from)}) bun -e 'fetch("http://${address}:3000/health",{signal:AbortSignal.timeout(2000)}).then((r)=>console.log(r.status),()=>console.log("closed"))'`,
      );

    assert((await reach("a")) === "200" && (await reach("b")) === "closed", "another app reaches a private app");
    await remove("b");
    for (const name of before) {
      const r = await ask(name, "/", { redirect: "manual" });
      assert(!r.app && !r.body && !r.status, `the old route ${name} still answers`);
    }
    const result = await cli("status");
    assert(
      result.code === 0 && result.text.includes("private") && !/certificate|https:/.test(result.text),
      result.text,
    );
    const bad = await release("a", {
      ...(await spec("a", "bad", { behavior: "unhealthy", seconds: 1 })),
      domain: undefined,
    });
    assert(
      bad.phase === "failed" && /health gives status 500/.test(bad.error!),
      `private health check: ${bad.phase} ${bad.error}`,
    );
    await hidden(op);
    await ok(rollback("a", first.id));
    await serves("alias.test", "public");
    await redirects("www.test", "main.test");
    await hidden(await ok(rollback("a", op.id)));
    await held("a", []);
    await ok(release("a", pub));
    await held("a", before);
    await serves("alias.test", "public");
    return "public to private and back, including rollback";
  },

  async "5-worker"() {
    await reset();
    const base = {
      ...(await spec("worker", "worker", { volume: false })),
      domain: undefined,
      port: undefined,
      healthSeconds: 10,
    };
    const worker = {
      ...base,
      image: await vm(
        'printf \'FROM avps-test:one\\nCMD ["sleep", "600"]\\n\' | docker build -q -t avps-test:sleeper -',
      ),
    };
    const crash = await release("worker", { ...base, env: { ...base.env, BEHAVIOR: "crash" } });
    assert(crash.phase === "failed" && /stopped by itself/.test(crash.error!), "a stopped worker passed");
    const start = performance.now();
    await refused(release("worker", { ...worker, healthSeconds: 9 }), 400, /at least 10/);
    assert(performance.now() - start < 2000, "an impossible deadline was tried");
    await failpoint("before:check-new", "pause");
    const running = release("worker", worker);
    await pausedAt("before:check-new");
    const began = performance.now();
    await resume();
    const op = await ok(running);
    const ms = Math.round(performance.now() - began);
    assert(ms >= 10_000 && ms < 19_000, `worker check took ${ms} ms`);
    await hidden(op);
    await held("worker", []);
    await remove("worker");
    await assertContainers([]);
    // Let a complete restart fit between two inspections. Both inspections see a running container.
    await failpoint("before:check-new", "pause");
    const restarted = release("worker", worker);
    await pausedAt("before:check-new");
    await resume();
    await sleep(1000);
    await vm(`set -e; pid=$(systemctl show avps-hostd -p MainPID --value); test "$pid" -gt 1
      trap 'kill -CONT "$pid"' EXIT
      kill -STOP "$pid"
      docker restart -t 1 $(docker ps -q --filter label=avps.app=${idOf("worker")})`);
    const interrupted = await restarted;
    assert(
      interrupted.phase === "failed" && /10 seconds/.test(interrupted.error!),
      "a restart counted as uninterrupted time",
    );
    await assertContainers([]);
    return { workerMs: ms };
  },

  async "6-crashes"() {
    await reset();
    const a = { ...(await spec("a", "one", { volume: false })), ...names };
    const next = { ...(await spec("a", "two", { volume: false })), ...changed };
    const bad = { ...(await spec("a", "bad", { volume: false, behavior: "crash" })), ...changed };
    await ok(release("b", await spec("b", "other")));
    let n = 0;
    for (const step of [
      "check-domain",
      "maintenance",
      "check-new",
      "commit",
      "open",
      "undo-start-old",
      "undo-settle",
      "undo-open",
      "delete-route",
      "delete-free",
    ]) {
      for (const when of ["before", "after"]) {
        await ok(release("a", a));
        const key = `domains-${++n}`,
          at = `${when}:${step}`;
        const deleting = step.startsWith("delete");
        const won = step === "open" || at === "after:commit";
        const pid = () => vm("systemctl show avps-hostd -p MainPID --value");
        const was = await pid();
        await failpoint(at, "kill-hostd");
        const run = (deleting ? remove("a", key) : release("a", step.startsWith("undo") ? bad : next, key)).catch(
          () => undefined,
        );
        for (let i = 0; (await point().catch(() => null))?.armed; i++) {
          assert(i < 400, `${at} was never reached`);
          await sleep(50);
        }
        const state = await settled();
        await run;
        assert((await pid()) !== was && state.ops.at(-1)?.key === key, `hostd did not crash at ${at}`);
        await held("a", deleting ? [] : won ? after : before);
        await serves("b.test", "other");
        await assertContainers(deleting ? ["b"] : ["a", "b"]);
        if (deleting) continue;
        await serves("alias.test", won ? "two" : "one");
        await redirects(won ? "next.test" : "www.test", won ? "alias.test" : "main.test");
      }
    }
    // A public-to-private switch that loses power before the new Caddyfile reaches disk.
    await ok(release("a", a));
    const boot = () => vm("cat /proc/sys/kernel/random/boot_id");
    const was = await boot();
    await failpoint("after:commit", "power-loss");
    const run = release("a", { ...(await spec("a", "private")), domain: undefined }).catch(() => undefined);
    for (let i = 0; ; i++) {
      if ((await boot().catch(() => was)) !== was) break;
      assert(i < 100, "no reboot");
      await sleep(300);
    }
    await settled();
    await run;
    await assertContainers(["a", "b"]);
    await serves("b.test", "other");
    await held("a", []);
    await hidden((await live("a")).live);
    await ok(release("b", { ...(await spec("b", "new")), ...names }));
    await serves("alias.test", "new");
    return { killed: n, powerLoss: 1 };
  },

  async "7-take-over"() {
    await reset();
    await image();
    await vm(readFileSync(`${import.meta.dir}/old-site.sh`, "utf8"));

    const command = async (...args: string[]) => {
      const lease = api.leases.get("shop");
      if (lease) {
        await api.call("POST", "/lease/release", lease);
        api.leases.delete("shop");
      }
      return cli("take-over", "shop.test", "--yes", ...args);
    };

    const start = await command();
    assert(start.code === 0, start.text);
    const shop = await spec("shop", "moved");
    for (const change of [{ alsoAt: ["alias.test"] }, { domain: "alias.test", redirectFrom: ["shop.test"] }])
      await refused(release("shop", { ...shop, ...change }), 409, /only that domain/);
    await held("shop", []);
    await serves("shop.test", "old");
    await ok(release("shop", shop));
    await ok(release("shop", { ...(await spec("shop", "new", { schema: 2 })), ...names }));
    await held("shop", before);
    await serves("alias.test", "new");
    const b = await spec("b", "other", { domain: "shop.test" });
    await ok(release("b", b));
    const busy = await command("--undo", "--old-data");
    assert(busy.code !== 0 && busy.text.includes("already used by T/b/b"), busy.text);
    await serves("shop.test", "other");
    await remove("b");

    const crash = async (at: string, ...args: string[]) => {
      const pid = () => vm("systemctl show avps-hostd -p MainPID --value");
      const was = await pid();
      await failpoint(at, "kill-hostd");
      const result = await command("--undo", ...args);
      assert(was !== (await pid()), `hostd did not crash at ${at}: ${result.text}`);
      return result;
    };

    for (const at of ["before:keep-settle", "after:keep-settle", "before:return-commit"]) {
      const failed = at.endsWith("keep-settle") ? await crash(at) : await crash(at, "--old-data");
      assert(failed.code !== 0 && failed.text.includes("Going back failed"), failed.text);
      await held("shop", before);
      await serves("alias.test", "new");
      await redirects("www.test", "main.test");
    }
    await vm(
      "cp /etc/caddy/Caddyfile /root/Caddyfile.keep && printf '\n*.test {\n\trespond wildcard\n}\n' >> /etc/caddy/Caddyfile",
    );
    const back = await crash("after:return-commit", "--old-data").finally(() =>
      vm("sed -i '/^\\*\\.test {$/,/^}$/d' /etc/caddy/Caddyfile"),
    );
    assert(back.code === 0, back.text);
    await held("shop", []);
    await serves("shop.test", "old");
    await ok(release("b", { ...b, ...names }));
    await serves("alias.test", "other");
    return "one name for the move, several afterwards, refused and successful returns";
  },

  async "9-undo-while-caddy-refuses"() {
    await reset();
    const b = await spec("b", "other");
    await ok(release("b", b));
    for (const earlier of [true, false]) {
      // with a live version, and with a first release that fails
      const a = await spec("a", "one");
      if (earlier) await ok(release("a", a));
      await failpoint("before:undo-settle", "pause");
      const bad = release("a", await spec("a", "bad", { behavior: "crash" }));
      await pausedAt("before:undo-settle");
      await vm("echo 'typo {' >> /etc/caddy/Caddyfile");
      let next: Promise<OpView>;
      try {
        await resume();
        assert((await bad).phase === "failed", "the broken release went live");
        next = release("a", { ...(await spec("a", "next")), alsoAt: ["extra.test"] });
        await sleep(40_000); // hostd gives Caddy 30 seconds and then starts again
        await held("a", ["a.test", "extra.test"]);
        await refused(release("b", { ...b, alsoAt: ["extra.test"] }), 409, /already used/);
      } finally {
        await vm("sed -i '/^typo {$/d' /etc/caddy/Caddyfile");
      }
      await ok(next);
      await serves("extra.test", "next");
      await held("a", ["a.test", "extra.test"]);
      assert((await vm("grep -c '^extra.test {' /etc/caddy/avps/managed.caddy")) === "1", "two sites with one name");
      await remove("a");
    }
    return "what the next release reserved stays reserved";
  },

  // cli.ts rebuilds avps-test:one with a different tag target, so run it after the tests using image().
  async "8-alchemy"() {
    await reset();
    const { Cli, ok: done } = await import("./cli.ts");

    const deploy = async (privateApp: boolean) => {
      const env: Record<string, string> = privateApp ? { PRIVATE: "yes" } : {};
      await done(
        new Cli("names", ["deploy", "--stage", "prod", "--yes"], { folder: `${import.meta.dir}/domains-stack`, env }),
      );
      const [row] = await sql<{ value: string }>(
        "SELECT value FROM state WHERE stack='Names' AND stage='prod' AND fqn='app'",
      );
      const attrs = JSON.parse(row!.value).attr;
      assert(typeof attrs?.release === "number", `no release in the attributes: ${JSON.stringify(attrs)}`);
      if (privateApp) assert(!("domain" in attrs) && !("url" in attrs), "a private app kept its old attributes");
      else assert(attrs.domain === "main.test" && attrs.url === "https://main.test", "public attributes are missing");
      return attrs.release;
    };

    for (const privateApp of [false, true, false]) {
      const id = await deploy(privateApp);
      assert((await deploy(privateApp)) === id, "deploying the same app made another release");
      if (!privateApp) {
        await serves("alias.test", "one");
        await redirects("www.test", "main.test");
      }
    }
    assert((await settled()).ops.length === 3, "unexpected releases");
    return "three changes and three repeats";
  },
});
