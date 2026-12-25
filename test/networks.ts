// bun test/networks.ts [number ...], after test/prepare.sh 3600000
import { toSpec } from "../src/app.ts";
import type { AppRef, AppSpec, AppStatus, HeldLease, OpView } from "../src/protocol.ts";
import {
  api,
  ask,
  assert,
  cli,
  failpoint,
  finished,
  image,
  pausedAt,
  point,
  reset,
  resume,
  settled,
  sleep,
  spec,
  suite,
  vm,
} from "./lib.ts";

// Unlike test/lib.ts's release(), these apps can belong to the same stage.
const ref = (app: string, stage = "prod", stack = "T"): AppRef => ({ stack, stage, app });

const server = ref("api"),
  client = ref("client");

const backend = { networks: ["backend"] };

async function setup() {
  await reset();
  await image();
  for (const { stack, stage } of [server, ref("x", "dev"), ref("x", "prod", "U")]) {
    const { number, token } = await api.call<HeldLease>("POST", "/lease", { stack, stage });
    api.leases.set(`${stack}/${stage}`, { number, token });
  }
}

async function request(r: AppRef, version: string, settings: Partial<AppSpec> = {}) {
  const name = r.app.split("/").at(-1)!.toLowerCase();
  const s = await spec(name, version, { volume: false });
  return api.call<OpView>("POST", "/apps/release", { ref: r, key: crypto.randomUUID(), spec: { ...s, ...settings } });
}

async function put(r: AppRef, version: string, settings: Partial<AppSpec> = backend) {
  const op = await finished(await request(r, version, settings));
  assert(op.phase === "succeeded", `${r.app} ${version}: ${op.phase} ${op.error}`);
  return op;
}

async function change(r: AppRef, what: "delete" | "rollback", to?: number) {
  const op = await finished(await api.call<OpView>("POST", `/apps/${what}`, { ref: r, to, key: crypto.randomUUID() }));
  assert(op.phase === (what === "delete" ? "deleted" : "succeeded"), `${what} ${r.app}: ${op.phase} ${op.error}`);
  return op;
}

const status = async (r: AppRef) => (await api.call<AppStatus[]>("POST", "/apps/status", { ref: r }))[0]!;

const container = (op: OpView) => `$(docker ps -q --filter label=avps.op=${op.id})`;

const shared = async () =>
  (await vm("docker network ls --filter label=avps.network --format '{{.Name}}'")).split("\n").filter(Boolean);

const version = async (from: OpView, host = "api", port = 3000) =>
  vm(
    `docker exec -i ${container(from)} bun -`,
    `console.log(await fetch("http://${host}:${port}/", { signal: AbortSignal.timeout(800) }).then(r => r.headers.get("x-version"), () => "unreachable"))`,
  );

async function eventually(check: () => Promise<boolean>, why: string) {
  for (let n = 0; n < 60; n++) {
    if (await check().catch(() => false)) return;
    await sleep(250);
  }
  throw new Error(why);
}

async function refused(p: Promise<unknown>, code: number, reason: RegExp) {
  const error = await p.then(
    () => undefined,
    (e) => e,
  );
  assert(
    error?.status === code && reason.test(error.message),
    `expected ${code} ${reason}, got ${error?.message ?? "accepted"}`,
  );
}

const tests = {
  async "1-live-name"() {
    await setup();
    const [a, b] = await Promise.all([put(server, "one"), put(client, "peer")]);
    assert(
      (await version(b)) === "one" && (await version(a, "client")) === "peer",
      "DNS did not work in both directions",
    );
    await vm(
      `docker exec -d ${container(a)} bun -e 'Bun.serve({ port: 3901, fetch: () => new Response("ok", { headers: { "x-version": "extra" } }) })'`,
    );
    await eventually(
      async () => (await version(b, "api", 3901)) === "extra",
      "a peer could not reach an unpublished port",
    );
    const ports = JSON.parse(await vm(`docker inspect -f '{{json .NetworkSettings.Ports}}' ${container(a)}`));
    assert(
      Object.keys(ports).join() === "3000/tcp" && ports["3000/tcp"][0].HostIp === "127.0.0.1",
      "a port was published outside loopback",
    );
    const address = await vm(
      `docker inspect -f '{{(index .NetworkSettings.Networks "${(await shared())[0]}").IPAddress}}' ${container(a)}`,
    );
    assert((await version(b, address)) === "one", "the shared address was wrong");
    const isolated = await Promise.all([
      put(ref("alone"), "none", {}),
      put(ref("dev", "dev"), "dev"),
      put(ref("outside", "prod", "U"), "outside"),
    ]);
    for (const other of isolated) {
      assert((await version(other, address)) === "unreachable", `${other.app.app} could reach a private address`);
      assert((await version(other)) === "unreachable", `${other.app.app} could resolve api`);
    }
    assert((await shared()).length === 3, "the stack or stage was ignored");
    for (const at of ["after:create", "before:commit", "before:check-new"]) {
      await failpoint(at, "pause");
      const bad = at === "before:check-new";
      const op = await request(
        server,
        at,
        bad
          ? { ...backend, ...(await spec("api", at, { behavior: "unhealthy", seconds: 1, volume: false })) }
          : backend,
      );
      await pausedAt(at);
      try {
        const expected = at === "after:create" ? "one" : "unreachable";
        assert((await version(b)) === expected, `a peer reached an uncommitted candidate at ${at}`);
        if (at !== "after:create")
          assert((await version(op, "client")) === "peer", "the candidate cannot call a peer at startup");
      } finally {
        await resume();
      }
      const done = await finished(op);
      assert(done.phase === (bad ? "failed" : "succeeded"), `${at}: ${done.error}`);
      const live = bad ? "before:commit" : at;
      assert((await version(b)) === live && (await ask("api.test")).version === live, `wrong winner at ${at}`);
    }
    assert((await ask("client.test")).version === "peer", "the other app stopped answering");
    return "scope, both directions, a second port, startup, commit and undo";
  },

  async "2-settings"() {
    await setup();
    const props = {
      source: { image: await image() },
      port: 3000,
      domain: "api.test",
      strategy: "replace" as const,
      env: (await spec("api", "one")).env,
    };
    const plain = toSpec(props, props.source.image);
    assert(!("networks" in plain || "memory" in plain || "cpus" in plain), "the settings of existing apps changed");
    const settings = toSpec({ ...props, ...backend, memory: "128m", cpus: 0.5 }, props.source.image);
    assert(
      settings.networks?.[0] === "backend" && settings.memory === "128m" && settings.cpus === 0.5,
      "toSpec lost a setting",
    );
    let count = 0;
    for (const [field, values] of Object.entries({
      networks: [
        null,
        1,
        "backend",
        {},
        [null],
        [[]],
        ["one", "one"],
        ["a\nb"],
        ["a/.."],
        [""],
        ["a_"],
        ["A"],
        ["-a"],
        ["a-"],
        ["a".repeat(64)],
        Array.from({ length: 17 }, (_, i) => `n${i}`),
      ],
      memory: [null, 0, 512, ["512m"], "", "1", "5m", "1.5g", "-6m", "0m", "05g", "99999999g", "2G", "10m\n", "1e2m"],
      cpus: [null, "0.5", true, 0, -1, 0.009, 1.2345],
    }))
      for (const value of values) {
        await refused(
          request(server, "bad", { [field]: value }),
          400,
          field === "networks" ? /network/ : new RegExp(field),
        );
        count++;
      }
    for (const app of [
      "localhost",
      "abc/",
      "123",
      "0x7f000001",
      "0123456789ab",
      "avps-backend",
      "_wrong",
      "two words",
      "a".repeat(64),
    ])
      await refused(request(ref(app), "bad", { ...backend, domain: "a.test" }), 400, /DNS name/);
    assert(!(await settled()).ops.length, "invalid settings reserved an app");
    await failpoint("before:networks", "pause");
    const op = await request(ref("team/API"), "one", settings);
    await pausedAt("before:networks");
    try {
      await refused(request(ref("other/api"), "two", { ...backend, domain: "two.test" }), 409, /already reserves/);
    } finally {
      await resume();
    }
    assert((await finished(op)).phase === "succeeded", "valid settings failed");
    const same = (await api.call<{ same: boolean }>("POST", "/apps/compare", { ref: op.app, spec: settings })).same;
    assert(same && (await put(op.app, "one", settings)).id === op.id, "identical settings redeployed");
    const over = await finished(await request(op.app, "huge", { ...backend, cpus: 100000 }));
    assert(over.phase === "failed" && /cpus/.test(over.error!), "too many CPUs accepted");
    return { invalidSettings: count, pendingNameReserved: true };
  },

  async "3-retention"() {
    await setup();
    const first = await put(server, "one", { networks: ["backend", "extra"], memory: "128m", cpus: 0.5 });
    const peer = await put(client, "peer");
    await put(server, "two", { networks: ["other"] });
    assert(
      (await shared()).length === 3 && (await version(peer)) === "unreachable",
      "wrong networks after leaving backend",
    );
    await refused(
      request(ref("child/API"), "clash", { networks: ["extra"], domain: "clash.test" }),
      409,
      /already reserves/,
    );
    const back = await change(server, "rollback", first.id);
    assert(
      (await version(peer)) === "one" &&
        (await vm(`docker exec ${container(back)} cat /sys/fs/cgroup/memory.max`)) === String(128 * 1024 ** 2),
      "rollback lost DNS or the memory limit",
    );
    await change(client, "delete");
    for (let i = 0; i < 4; i++) {
      await put(server, `clear-${i}`, {});
      const expected = [3, 3, 2, 0][i]; // the release that somebody went back to outlives the one before it
      assert((await shared()).length === expected, `expected ${expected} networks after release clear-${i}`);
    }
    assert(!(await shared()).length, "an expired release kept its networks");
    const next = await put(ref("child/API"), "new", { ...backend, domain: "new.test" });
    const other = await put(client, "peer");
    assert((await version(other)) === "new", "a freed name could not be reused");
    await Promise.all([change(next.app, "delete"), change(client, "delete")]);
    assert(!(await shared()).length, "concurrent deletions left a bridge");
    const failed = await finished(
      await request(ref("first"), "bad", {
        ...backend,
        ...(await spec("first", "bad", { behavior: "crash", volume: false })),
      }),
    );
    assert(failed.phase === "failed" && !(await shared()).length, "a failed first release left a network");
    assert((await ask("api.test")).version === "clear-3", "the other app changed");
    return "rollback, expiry, concurrent deletion and failed first release";
  },

  async "4-limits-and-oom"() {
    await setup();
    const peer = await put(client, "peer");
    // Make the main process touch more memory than the cgroup has, exactly once.
    const script = `import "./server.ts"; import { existsSync, unlinkSync } from "node:fs";
      setInterval(() => { if (!existsSync("/tmp/grow")) return; unlinkSync("/tmp/grow");
        globalThis.big = Buffer.alloc(160 * 1024 * 1024, 1); }, 50);`;
    const hungry = await vm(
      "docker build -q -t avps-test:memory -",
      `FROM avps-test:one\nCMD ${JSON.stringify(["bun", "-e", script])}\n`,
    );
    const op = await put(server, "small", { ...backend, image: hungry, memory: "96m", cpus: 0.5 });
    const limits = await vm(
      `docker exec ${container(op)} cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max /sys/fs/cgroup/cpu.max`,
    );
    assert(limits === `${96 * 1024 ** 2}\n0\n50000 100000`, `wrong limits in the kernel: ${limits}`);
    assert(!(await status(server)).oomKilled, "reported a kill that never happened");
    const id = await vm(`docker ps -q --filter label=avps.op=${op.id}`);
    await vm(`docker exec ${id} touch /tmp/grow`);
    await eventually(
      async () =>
        Number(await vm(`docker inspect -f '{{.RestartCount}}' ${id}`)) > 0 && (await version(peer)) === "small",
      "Docker never restarted the app",
    );
    await eventually(
      async () => !!(await status(server)).oomKilled,
      "status lost the memory kill after automatic restart",
    );
    await vm("systemctl restart avps-hostd");
    await settled();
    const report = await cli("status");
    assert(
      report.code === 0 && report.text.includes("ran out of memory") && !(await status(client)).oomKilled,
      "status omitted or misattributed the memory kill",
    );
    assert((await ask("client.test")).version === "peer", "the other app went down");
    await put(server, "next", { ...backend, memory: "128m" });
    assert(!(await status(server)).oomKilled, "the next release inherited the warning");
    const greedy = await vm(
      "docker build -q -t avps-test:greedy -",
      `FROM avps-test:one\nCMD ${JSON.stringify(["bun", "-e", "globalThis.big = Buffer.alloc(400 * 1024 * 1024, 1); await Bun.sleep(1e9)"])}\n`,
    );
    const died = await finished(await request(server, "greedy", { ...backend, image: greedy, memory: "64m" }));
    assert(
      died.phase === "failed" && /ran out of memory: its limit is 64m/.test(died.error!),
      `the reason is missing: ${died.error}`,
    );
    assert((await ask("api.test")).version === "next", "the version before it is not back");
    return "96 MiB, zero swap, half a CPU, a real kill, restart, CLI and a limit that is too low to start";
  },

  async "5-prune-and-ownership"() {
    await setup();
    const live = await put(server, "one");
    const network = (await shared())[0]!;
    const bridgeId = () => vm(`docker network inspect -f '{{.Id}}' ${network}`);
    const before = await bridgeId();
    const id = await vm(`docker ps -q --filter label=avps.op=${live.id}`);
    await vm(
      `systemctl stop avps-hostd; docker update --restart no ${id}; docker stop -t 2 ${id}; docker network prune -f --filter label=avps.network; systemctl start avps-hostd`,
    );
    await settled();
    await eventually(
      async () => (await ask("api.test")).version === "one",
      "the stopped app could not recover from prune",
    );
    assert((await bridgeId()) !== before, "the bridge was never pruned");
    const peer = await put(client, "peer");
    assert((await version(peer)) === "one", "the name was missing after prune");
    await change(server, "delete");
    assert((await shared()).length === 1, "deleting one member dropped the network");
    await change(client, "delete");
    const foreign = await vm(`docker network create --internal --label avps.network=somebody-else ${network}`);
    try {
      await put(client, "plain", {});
      const rejected = await finished(await request(client, "bad", backend));
      assert(rejected.phase === "failed" && /does not belong/.test(rejected.error!), "joined somebody else's bridge");
      assert((await ask("client.test")).version === "plain", "ownership failure disturbed the live app");
      assert(
        (await vm(`docker network inspect -f '{{.Id}}' ${network}`)) === foreign,
        "removed somebody else's bridge",
      );
    } finally {
      await vm(`docker network rm ${foreign} || true`);
    }
    return "one bridge pruned and recreated, a foreign bridge left alone";
  },

  async "6-address-pools"() {
    await setup();
    const major = parseInt(await vm("docker version --format '{{.Server.Version}}'"));
    if (major >= 29) {
      // More than Docker's entire default supply of large networks.
      for (let i = 0; i < 7; i++)
        await put(ref(`app${i}`), "ok", { networks: Array.from({ length: 4 }, (_, n) => `net-${i}-${n}`) });
      const subnets = (
        await vm(
          `{ docker network ls -q --filter label=avps.app; docker network ls -q --filter label=avps.network; } | xargs docker network inspect -f '{{(index .IPAM.Config 0).Subnet}}'`,
        )
      ).split("\n");
      assert(
        new Set(subnets).size === 35 && subnets.every((s) => s.endsWith("/24") && !s.startsWith("0.")),
        `wrong address allocation: ${subnets}`,
      );
      assert((await ask("app0.test")).version === "ok", "the first app stopped answering");
      await setup();
    }
    // Consume the normal pools, then any smaller gaps left by the VM's own routes.
    try {
      await vm(`for n in $(seq 1 48); do docker network create --label avps.pool=test avps-pool-$n || break; done
        ${major >= 29 ? "for n in $(seq 1 48); do docker network create --subnet=0.0.0.0/24 --label avps.pool=test avps-gap-$n || break; done" : "true"}`);
      const op = await finished(await request(server, "full", backend));
      assert(
        op.phase === "failed" && /free address range/.test(op.error!),
        `address exhaustion was not explained: ${op.phase} ${op.error}`,
      );
      assert(!(await shared()).length && !(await settled()).apps.length, "an exhausted pool left an app");
      assert((await ask("plain.test")).body === "handwritten site", "address exhaustion changed an existing site");
    } finally {
      await vm("docker network ls -q --filter label=avps.pool=test | xargs -r docker network rm");
    }
    return { major, smallNetworks: major >= 29 ? 35 : 0, exhaustion: true };
  },

  "7-crashes": () => crashes(),

  async "8-another-address"() {
    // An app that remembers which addresses it had when it started.
    const script = `import { networkInterfaces } from "node:os"; import "./server.ts";
      Bun.write("/tmp/at-start", Object.values(networkInterfaces()).flat().map((i) => i.address).join(" "));`;
    const seen = [];
    for (const crash of [undefined, "before:restart-app", "after:restart-app"]) {
      await setup();
      const watcher = await vm(
        "docker build -q -t avps-test:addresses -",
        `FROM avps-test:one\nCMD ${JSON.stringify(["bun", "-e", script])}\n`,
      );
      const first = await put(ref("first"), "first"),
        peer = await put(client, "peer");
      if (crash) await failpoint(crash, "kill-hostd");
      const op = await request(server, "one", {
        ...backend,
        ...(await spec("api", "one", { image: watcher, startMs: 5000, seconds: 20, volume: false })),
      });
      const address = () =>
        vm(`docker inspect -f '{{(index .NetworkSettings.Networks "${network}").IPAddress}}' ${container(op)}`);
      const network = (await shared())[0]!;
      let before = "";
      await eventually(async () => !!(before = await address()), "the candidate never started");
      await vm(`docker stop -t 1 ${container(first)}`); // its lower address is free now
      await finished(op).catch(() => undefined);
      const state = await settled();
      assert(
        state.ops.at(-1)!.phase === "succeeded" && !(await point()).armed,
        `the release failed or never restarted the app: ${JSON.stringify(state.ops.at(-1))}`,
      );
      await eventually(async () => (await version(peer)) === "one", "the name does not work");
      const now = await address();
      assert(now !== before, "the address did not change, so this tests nothing");
      assert(
        (await vm(`docker exec ${container(op)} cat /tmp/at-start`)).split(" ").includes(now),
        `the app still runs with connections from ${before}`,
      );
      seen.push(`${before} to ${now}`);
    }
    return seen;
  },

  async "9-crashing-after-the-commit"() {
    await setup();
    const script = `import { existsSync } from "node:fs"; const check = () => { if (existsSync("/broken")) process.exit(1); };
      check(); setInterval(check, 50); await import("./server.ts");`;
    const fragile = await vm(
      "docker build -q -t avps-test:fragile -",
      `FROM avps-test:one\nCMD ${JSON.stringify(["bun", "-e", script])}\n`,
    );
    const peer = await put(client, "peer");
    await failpoint("before:disconnect-network", "pause");
    const op = await request(server, "one", { ...backend, image: fragile });
    await pausedAt("before:disconnect-network");
    try {
      const id = await vm(`docker ps -q --filter label=avps.op=${op.id}`);
      await vm(`docker exec ${id} touch /broken`);
      await eventually(
        async () => Number(await vm(`docker inspect -f '{{.RestartCount}}' ${id}`)) > 5,
        "the app does not keep crashing",
      ); // Docker waits longer each time
    } finally {
      await resume();
    }
    const done = await finished(op);
    assert(done.phase === "succeeded", `${done.phase} ${done.error}`);
    await eventually(async () => (await version(peer)) === "one", "the name does not work");
    await put(server, "two");
    await change(server, "delete");
    return "a new container, and the app can be released and deleted again";
  },

  async "10-own-address-pools"() {
    await setup();

    const docker = async (edit: string) => {
      await vm(`${edit}; systemctl restart docker`);
      await settled();
      await eventually(async () => (await ask("plain.test")).body === "handwritten site", "Caddy did not come back");
    };

    await docker(`cp /etc/docker/daemon.json /root/daemon.json 2>/dev/null || echo '{}' > /root/daemon.json; mkdir -p /etc/docker
      python3 -c 'import json; c = json.load(open("/root/daemon.json")); c["default-address-pools"] = [{"base": "10.99.0.0/22", "size": 27}]; json.dump(c, open("/etc/docker/daemon.json", "w"))'`);
    try {
      const op = await put(server, "one", { networks: ["one", "two", "three", "four", "five"] });
      const subnets = (
        await vm(
          "{ docker network ls -q --filter label=avps.app; docker network ls -q --filter label=avps.network; } | xargs docker network inspect -f '{{(index .IPAM.Config 0).Subnet}}'",
        )
      ).split("\n");
      assert(
        op.id > 0 && subnets.length === 6 && subnets.every((s) => s.startsWith("10.99.") && s.endsWith("/27")),
        `did not use the owner's sizes: ${subnets}`,
      );
    } finally {
      await docker("cp /root/daemon.json /etc/docker/daemon.json");
    }
    return "six networks of the size that the owner chose";
  },
};

async function crashes() {
  await setup();
  const peer = await put(client, "peer");
  let live = "start",
    cases = 0;
  await put(server, live);
  for (const victim of (process.env.VICTIMS || "kill-hostd,kill-docker,power-loss").split(",")) {
    for (const step of ["networks", "disconnect-network", "publish-network", "forget-networks"])
      for (const when of ["before", "after"]) {
        const at = `${when}:${step}`,
          next = `v${++cases}`;
        const deleting = step === "forget-networks";
        const other = ref("temp");
        if (deleting) await put(other, "temp", { networks: ["temp"] });
        const identity =
          victim === "power-loss"
            ? "cat /proc/sys/kernel/random/boot_id"
            : `systemctl show -p MainPID --value ${victim === "kill-docker" ? "docker" : "avps-hostd"}`;
        const before = await vm(identity);
        await failpoint(at, victim);
        const run = deleting
          ? change(other, "delete")
          : request(server, next, { ...backend, memory: "128m" }).then((op) => finished(op));
        const answer = run.catch(() => undefined);
        await eventually(async () => {
          const after = await vm(identity);
          return after !== "0" && after !== before;
        }, `${victim} never happened at ${at}`);
        const state = await settled();
        await answer;
        const op = state.ops.at(-1)!;
        assert(!(await point()).armed, `missed ${at}`);
        if (deleting) assert(op.phase === "deleted" && (await shared()).length === 1, `cleanup failed at ${at}`);
        else {
          const committed = step !== "networks" || (victim === "kill-docker" && op.phase === "succeeded");
          assert(op.phase === (committed ? "succeeded" : "failed"), `${victim} at ${at}: ${op.phase} ${op.error}`);
          if (committed) live = next;
        }
        try {
          await eventually(
            async () =>
              (await version(peer)) === live &&
              (await ask("api.test")).version === live &&
              (await ask("client.test")).version === "peer",
            `wrong live name or route after ${victim} at ${at}`,
          );
        } catch (e) {
          throw Object.assign(e as Error, {
            details: {
              live,
              private: await version(peer).catch(() => "down"),
              public: (await ask("api.test")).version,
              peer: (await ask("client.test")).version,
              containers: await vm(
                `docker ps -aq --filter label=avps.app | xargs docker inspect -f '{{.Name}} {{.State.Status}} {{.HostConfig.RestartPolicy.Name}} {{range .NetworkSettings.Networks}}{{.IPAddress}} {{.Aliases}} {{end}}'`,
              ),
            },
          });
        }
        console.log(`  ${victim} ${at}: ${live}`);
      }
  }
  return { cases };
}

await suite("networks", tests);
