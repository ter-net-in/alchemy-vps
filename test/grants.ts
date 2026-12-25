import { readFileSync, rmSync } from "node:fs";
import { ensureBuilt } from "../src/build.ts";
import { Connection } from "../src/connection.ts";
import { BUN } from "../src/cli/server-files.ts";
import { readLogs } from "../src/logs.ts";
import { hashSource } from "../src/context.ts";
import type { Stage } from "../src/hostd/grant-policy.ts";
import type { AppSpec, Comparison, HeldLease, OpView } from "../src/protocol.ts";
import { MAX_FILES, siteHash } from "../src/site-files.ts";
import { Cli, ok } from "./cli.ts";
import * as db from "./database-lib.ts";
import {
  a,
  b,
  clean,
  env,
  file,
  folder,
  granted,
  grants,
  other,
  owner,
  policy,
  refused,
  secret,
  set,
  until,
} from "./grant-lib.ts";
import {
  api,
  ask,
  assert,
  cli,
  failpoint,
  finished,
  image,
  IP,
  lease,
  pausedAt,
  refOf,
  release,
  resume,
  rollback,
  run,
  settled,
  sleep,
  spec,
  sql,
  suite,
  target,
  vm,
  WORK,
} from "./lib.ts";

const common = {
  readOnly: true,
  dropCapabilities: true,
  tmpfs: { "/tmp": { size: "16m" }, "/exec": { size: "1m", exec: true } },
  command: ["bun", "server.ts"],
  envFrom: ["notes"],
  externalNetworks: ["owner-db"],
};

const route = { maxBody: "1KB", compress: true, headers: { Server: null, "Strict-Transport-Security": "max-age=123" } };

const settings = async (image: string, version: string): Promise<AppSpec> => ({
  ...(await spec("a", version, { image, seconds: 10 })),
  ...common,
  ...route,
});

const live = (v: string) => until(async () => (await ask("a.test")).version === v, `a.test never served ${v}`);

const good = (op: OpView) => {
  clean(JSON.stringify(op));
  assert(op.phase === "succeeded", `release ${op.id}: ${op.error}`);
  return op;
};

const container = "$(docker ps -q --filter label=avps.app=T/a/a)";

const hasVersion = async (version: number) =>
  assert(
    (await vm(`docker exec ${container} sh -c 'test "\${SECRET##*-}" = ${version} && echo yes'`)) === "yes",
    "wrong saved secret",
  );

const key = () => crypto.randomUUID();

await suite("grants", {
  "1-release": granted(async (img) => {
    const s = await settings(img.replace("@", ":release-1@"), "one");
    const first = good(await release("a", s));
    await live("one");
    await hasVersion(1);
    assert((await vm(`test -e ${folder}/used && echo yes`)) === "yes", "the registry did not receive its login");
    const desc = JSON.parse(await vm(`docker inspect ${container} -f '{{json .HostConfig}}'`));
    assert(
      desc.ReadonlyRootfs && desc.CapDrop.join() === "ALL" && desc.LogConfig.Type === "json-file",
      "root, capabilities or logging",
    );
    const mounts = await vm(`docker exec ${container} cat /proc/mounts | grep ' tmpfs '`);
    assert(
      / \/tmp tmpfs [^ ]*nosuid,nodev,noexec[^ ]*size=16384k/.test(mounts) && !/ \/exec tmpfs [^ ]*noexec/.test(mounts),
      "tmpfs options",
    );
    const aliases = await vm(
      `docker inspect ${container} -f '{{json (index .NetworkSettings.Networks "owner-db").Aliases}}'`,
    );
    assert(!(JSON.parse(aliases) ?? []).length, "the app got a network alias");

    const check = (body?: string) =>
      fetch(`https://${IP}/rows`, {
        method: body ? "POST" : "GET",
        headers: { host: "a.test" },
        body,
        tls: { rejectUnauthorized: false },
      } as RequestInit);

    const response = await check();
    assert(
      response.headers.get("strict-transport-security") === "max-age=123" && !response.headers.get("server"),
      "headers missing or server visible",
    );
    const row = await ask("a.test", "/rows?id=" + "a".repeat(900), { method: "POST" });
    assert(row.status === 201, "could not add a large row");
    for (const encoding of ["gzip", "zstd"]) {
      const encoded = await fetch(`https://${IP}/rows`, {
        headers: { host: "a.test", "accept-encoding": encoding },
        decompress: false,
        tls: { rejectUnauthorized: false },
      } as RequestInit);
      assert(encoded.headers.get("content-encoding") === encoding, `missing ${encoding} compression`);
      await encoded.arrayBuffer();
    }
    assert((await check("x".repeat(2048))).status === 413, "Caddy did not limit the request");
    const compare = () => api.call<Comparison>("POST", "/apps/compare", { ref: refOf("a"), spec: s });
    const was = await compare();
    assert(was.same && was.envVersion, "unchanged file gave an update");
    const guess = { ...s, secrets: { ...s.secrets, HIDDEN: "guess" } };
    const compared = await api.call<Comparison>("POST", "/apps/compare", { ref: refOf("a"), spec: guess });
    assert(!compared.same, "an explicit override disclosed that a guess matched a file key");
    await env(2);
    const now = await compare();
    clean(JSON.stringify([was, now]));
    assert(!now.same && now.envVersion !== was.envVersion, "a file edit was missed");
    await refused(
      api.call("POST", "/apps/release", { key: key(), ref: refOf("a"), spec: s, envVersion: was.envVersion }),
      /changed after planning/,
    );
    await failpoint("after:maintenance", "pause");
    const deploying = release("a", s);
    await pausedAt("after:maintenance");
    try {
      assert((await ask("a.test")).status === 503, "maintenance route missing");
    } finally {
      await resume();
    }
    const second = good(await deploying);
    await hasVersion(2);
    await vm(`rm ${file}`);
    await set({ stages: [{ ...owner, registries: [], envFrom: { notes: "/etc/avps/moved.conf" } }, other] });
    good(await rollback("a", first.id));
    await hasVersion(1);
    await env(3);
    await set({ stages: [{ ...owner, externalNetworks: [...owner.externalNetworks, "absent"] }, other] });
    const before = await vm(`docker inspect ${container} -f '{{.State.StartedAt}}'`);
    const missing = await release("a", { ...s, externalNetworks: ["absent"] });
    assert(missing.phase === "failed" && /missing/.test(missing.error!), "an absent bridge was accepted");
    await set({ stages: [{ ...owner, envFrom: {} }, other] });
    await refused(rollback("a", second.id), /envFrom/);
    await set({ stages: [{ ...owner, externalNetworks: [] }, other] });
    await refused(rollback("a", second.id), /network/);
    assert(
      (await vm(`docker inspect ${container} -f '{{.State.StartedAt}}'`)) === before,
      "a refusal restarted the live app",
    );
    await vm(
      `docker stop ${container} >/dev/null; docker network prune -f --filter label=test-grants=true; systemctl restart avps-hostd`,
    );
    await sleep(2000);
    assert((await vm("docker network ls -q --filter name=owner-db")) === "", "hostd created an external network");
    await vm("docker network create owner-db");
    await live("one");
    await hasVersion(1);
    clean(await vm("journalctl -u avps-hostd -o cat -n 200"));
    return "private pull, mount flags, maintenance, env rotation, rollback, revocation and restart";
  }),

  "2-isolation": granted(async (img) => {
    await lease("a");
    await db.apply();
    await vm(`docker --config ${folder} pull -q ${img} >/dev/null`);
    const s = { ...(await settings(img, "one")), databases: { DATABASE_URL: "notes" } };
    const first = good(await release("a", s));
    await vm(`docker exec ${container} touch /data/only-a`);
    const job = { ...refOf("a"), app: "task" };
    const jobSpec = {
      ...common,
      image: img,
      command: [
        "bun",
        "-e",
        "if (!process.env.SECRET?.endsWith('-1')) process.exit(1); console.log(process.env.SECRET)",
      ],
      env: {},
      secrets: {},
      volumes: [],
      schedule: "0 0 1 1 *",
    };
    const firstJob = good(
      await finished(await api.call("POST", "/jobs/release", { ref: job, spec: jobSpec, key: key() })),
    );
    const run = await api.call<{ id: number }>("POST", "/jobs/run", { ref: job, key: key() });
    await until(
      async () =>
        (await sql(`SELECT result FROM job_runs WHERE id=${run.id} AND phase='done'`))[0]?.result === "succeeded",
      "job failed",
    );
    const [printed] = await sql(`SELECT lines FROM job_runs WHERE id=${run.id}`);
    clean(JSON.stringify(printed));
    assert(printed.lines.includes("…"), "the job's log is missing, or shows what it printed in another way");
    const ref = { stack: other.stack, stage: other.stage, app: "a" };
    const wanted = { ...s, domain: "b.test", envFrom: undefined, externalNetworks: undefined, databases: undefined };
    const upload = key(),
      source = "e".repeat(64);
    await api.call("PUT", `/builds/upload?stack=T&stage=a&upload=${upload}&at=0`, new Uint8Array([0]));
    process.env.ALCHEMY_VPS_TOKEN = b;
    api.leases.set("other", await api.call<HeldLease>("POST", "/lease", ref));
    const post = (path: string, spec?: unknown, r = ref) => api.call("POST", path, { key: key(), ref: r, spec });
    const publicImage = `127.0.0.1:5001/public/test@${await vm(`cat ${folder}/public`)}`;
    await refused(post("/apps/release", { ...wanted, image: `avps-keep@${img.split("@")[1]}` }), /reserved/);
    for (const bad of [
      { image: await image() },
      { image: publicImage, externalNetworks: ["owner-db"] },
      { image: publicImage, envFrom: ["notes"] },
    ]) {
      await refused(post("/apps/release", { ...wanted, ...bad }), /grant|Local image/);
      await refused(
        post("/jobs/release", { ...jobSpec, envFrom: undefined, externalNetworks: undefined, ...bad }),
        /grant|Local image/,
      );
    }
    await refused(post("/apps/release", { ...wanted, image: publicImage, databases: s.databases }), /not active/);
    await refused(db.keep(), /denied/);
    assert(!(await db.inventory()).length, "another stack's database appeared");
    await refused(api.call("POST", "/apps/rollback", { ref, to: first.id, key: key() }), /kept releases/);
    await refused(post("/apps/rollback", undefined, refOf("a")), /denied/);
    await refused(post("/apps/rollback"), /no earlier/);
    for (const path of ["/jobs/rollback", "/jobs/run", "/jobs/delete"])
      await refused(post(path, undefined, job), /denied/);
    for (const path of [
      "/logs?stack=T&stage=a&app=a",
      "/logs?stack=T&stage=a&app=task",
      "/state/stacks/T/stages/a/resources",
      `/ops/${first.id}`,
    ])
      await refused(api.call("GET", path), /denied/);
    for (const path of ["/apps/release", "/apps/delete", "/apps/return"])
      await refused(post(path, s, refOf("a")), /denied/);
    await refused(api.call("POST", "/lease", job), /denied/);
    await refused(api.call("POST", "/stacks/transfer", { ...job, from: "p", to: "other", registration: 1 }), /denied/);
    const build = { upload, source, args: { SECRET: "notes" }, dockerfile: "Dockerfile" };
    await refused(api.call("POST", "/builds/start?stack=T&stage=a", build), /denied/);
    await refused(api.call("POST", "/builds/start?stack=Other&stage=prod", build), /no longer has this upload/);
    assert(
      JSON.stringify(await api.call("POST", "/apps/status", {})) === "[]",
      "another stage's history appeared in status",
    );
    assert((await sql("SELECT 1 FROM volumes WHERE app!='T/a/a'")).length === 0, "another volume was created");
    // A cached digest is shared. A login never is, including when a release uses a different digest of that repository.
    await vm(`rm -f ${folder}/used`);
    good(await finished(await api.call("POST", "/apps/release", { ref, spec: wanted, key: key() })));
    const unknown = { ...wanted, image: img.replace(/@.*/, "@sha256:" + "1".repeat(64)) };
    const denied = await finished(await api.call("POST", "/apps/release", { ref, spec: unknown, key: key() }));
    clean(JSON.stringify(denied));
    assert(
      denied.phase === "failed" && (await vm(`test ! -e ${folder}/used && echo yes`)) === "yes",
      "borrowed a registry login",
    );
    const second = await api.call<OpView>("POST", "/apps/release", {
      ref,
      spec: { ...wanted, image: publicImage },
      key: key(),
    });
    good(await finished(second));
    const otherContainer = "$(docker ps -q --filter label=avps.app=Other/prod/a)";
    assert(
      (await vm(
        `docker exec ${otherContainer} sh -c 'test ! -f /data/only-a && test -z "$SECRET$DATABASE_URL" && echo yes'`,
      )) === "yes",
      "file, login or volume crossed stages",
    );
    assert(
      (await vm(
        `test ! -e ${folder}/leaked && docker inspect ${otherContainer} -f '{{json .NetworkSettings.Networks}}' | grep -vc owner-db`,
      )) === "1",
      "bridge or registry login crossed stages",
    );
    delete process.env.ALCHEMY_VPS_TOKEN;
    await refused(api.call("POST", "/lease", job), /denied/);
    process.env.ALCHEMY_VPS_TOKEN = a;
    good(
      await finished(
        await api.call("POST", "/jobs/release", {
          ref: job,
          spec: { ...jobSpec, env: { UPDATED: "yes" } },
          key: key(),
        }),
      ),
    );
    await set({ stages: [{ ...owner, envFrom: {} }, other] });
    await refused(post("/jobs/run", undefined, job), /envFrom/);
    await refused(api.call("POST", "/jobs/rollback", { ref: job, key: key(), to: firstJob.id }), /envFrom/);
    await vm(`rm ${file}`);

    const scheduled = async () => {
      const after = (await sql("SELECT max(id) AS id FROM job_runs"))[0].id;
      await api.call("POST", "/debug/job-clock", { time: (await sql("SELECT next FROM jobs"))[0].next });
      await until(
        async () =>
          (await sql(`SELECT result FROM job_runs WHERE id>${after} AND key IS NULL`))[0]?.result === "succeeded",
        "schedule lost its saved grant",
        15_000,
      );
    };

    await scheduled();
    await set({ stages: [other] });
    await scheduled();
    await vm(`echo broken > ${grants}`);
    await scheduled();
    await vm(`rm ${grants}`);
    await set({ stages: [{ ...owner, envFrom: { notes: "/etc/avps/moved.conf" }, registries: [] }, other] });
    const manual = await api.call<{ id: number }>("POST", "/jobs/run", { ref: job, key: key() });
    await until(
      async () => (await sql(`SELECT result FROM job_runs WHERE id=${manual.id}`))[0]?.result === "succeeded",
      "new path blocked manual run",
    );
    good(await finished(await api.call("POST", "/jobs/rollback", { ref: job, key: key(), to: firstJob.id })));
    await live("one");
    return "separate client using a real lease and the same socket, including saved jobs and build uploads";
  }),

  "3-owner-files": granted(async (img) => {
    const check = async () => release("a", await settings(img, "one"));
    for (const [why, command] of [
      ["mode", `chmod 0660 ${file}`],
      ["owner", `chown deploy ${file}`],
      ["hard link", `ln ${file} ${folder}/hard`],
      ["symbolic link", `mv ${file} ${folder}/original; ln -s ${folder}/original ${file}`],
      ["fifo", `rm ${file}; mkfifo ${file}`],
      ["size", `truncate -s 131073 ${file}`],
    ] as const) {
      await vm(command);
      await refused(check(), /regular root-owned file/).catch(() => {
        throw new Error(`envFrom accepted unsafe ${why}`);
      });
      await vm(`rm ${file}`);
      await env(1);
    }
    const parent = `${folder}/sub`;
    await vm(`mkdir -m 700 ${parent}; cp -p ${file} ${parent}/env`);
    await set({ stages: [{ ...owner, envFrom: { notes: `${parent}/env` } }] });
    for (const command of ["chmod 0770", "chmod 0700", "chown deploy"]) {
      await vm(`${command} ${parent}`);
      if (command === "chmod 0700") good(await check());
      else
        await refused(check(), /regular root-owned file/).catch(() => {
          throw new Error(`unsafe parent accepted after ${command}`);
        });
    }
    await set(policy);
    good(await check());
    // Both environments stay on the VM. Even a failed comparison must not print them.
    await vm(
      "python3 -",
      `import json, subprocess
def values(command):
    out = subprocess.check_output(command.split(), stderr=subprocess.DEVNULL)
    return dict(pair.split(b"=", 1) for pair in out.split(b"\\0") if pair)
with open("${folder}/compose.json", "w") as f:
    json.dump({"services":{"example":{"image":"avps-test:one","network_mode":"none","env_file":["${file}"]}}}, f)
expected = values("docker compose -p avps-grant -f ${folder}/compose.json run --rm --no-deps -T --entrypoint env example -0")
cid = subprocess.check_output("docker ps -q --filter label=avps.app=T/a/a".split()).decode().strip()
actual = values("docker exec " + cid + " env -0")
for key in [b"ONE", b"TWO", b"THREE", b"FOUR", b"EMPTY"]:
    assert expected[key] == actual[key]
`,
    );
    // A mount below an ordinary file fails in Docker, before the entrypoint runs.
    const broken = await release("a", {
      ...(await settings(img, "broken")),
      tmpfs: { [`/app/server.ts/${secret}-1`]: { size: "1m" } },
    });
    clean(JSON.stringify(broken));
    assert(
      broken.phase === "failed" && /not a directory|server\.ts|mkdir/i.test(broken.error!),
      `Docker's error was lost: ${broken.error}`,
    );
    assert(broken.error!.includes("***"), "the error should have named the hidden value");
    const unknown = await settings(img.replace(/@.*/, "@sha256:" + "1".repeat(64)), "bad");
    await vm(`chmod 0660 ${folder}/config.json`);
    assert((await release("a", unknown)).error?.includes("Docker config"), "an unsafe Docker login was read");
    await vm(`chmod 0600 ${folder}/config.json`);
    const bad = await release("a", unknown);
    clean(JSON.stringify(bad));
    assert(bad.phase === "failed" && /digest/.test(bad.error!), `missing registry error category: ${bad.error}`);
    const journal = await vm("journalctl -u avps-hostd -o cat -n 100");
    clean(journal);
    assert(journal.includes("Registry pull failed:"), "missing diagnostic in the journal");
    await vm(`cp ${grants} ${grants}.save; chmod 0660 ${grants}`);
    await refused(check(), /grants.json/);
    await vm(`chmod 0600 ${grants}; echo broken > ${grants}; systemctl restart avps-hostd`);
    await refused(check(), /Invalid JSON/);
    await live("one");
    await vm(`rm ${grants}`);
    await refused(check(), /missing/);
    await vm(`mv ${grants}.save ${grants}`);
    good(await check());
    return "unsafe files and missing grants fail closed, including after hostd restarts";
  }),

  "4-plan": granted(async (img) => {
    const command = async (cmd: string) => {
      const c = await ok(
        new Cli("granted", [cmd, "--stage", "prod", ...(cmd === "deploy" ? ["--yes"] : [])], {
          folder: `${import.meta.dir}/grant-stack`,
          env: { IMAGE: img, ALCHEMY_VPS_TOKEN: a },
        }),
      );
      clean(c.text);
      return c.text;
    };

    await command("deploy");
    assert(/no changes/i.test(await command("plan")), "not an empty plan");
    await env(2);
    assert(/2 to update/.test(await command("plan")), "alchemy plan missed a file change");
    await command("deploy");
    assert(/no changes/i.test(await command("plan")), "file change did not settle");
    clean(JSON.stringify(await sql("SELECT value FROM state UNION SELECT value FROM outputs")));
    return "a file edit updates both the app and job, then an empty plan";
  }),

  "5-take-over": granted(async (img) => {
    const shop = { ...owner, stage: "shop" };
    await set({ stages: [shop] });
    const script = readFileSync(`${import.meta.dir}/old-site.sh`, "utf8").replace(
      "\timport common\n\tencode gzip",
      '\trequest_body {\n\t\tmax_size 1KB\n\t}\n\tencode zstd gzip\n\theader {\n\t\tStrict-Transport-Security "max-age=123"\n\t\t-Server\n\t}',
    );
    await vm(script);
    const command = (...args: string[]) => cli("take-over", "shop.test", "--yes", ...args);
    const original = await vm("cat /etc/caddy/Caddyfile");
    for (const [from, to] of [
      ["max_size 1KB", "max_size 1.5MB"],
      ['"max-age=123"', '"{host}"'],
      ['"max-age=123"', '`{"a":1}`'],
    ] as const) {
      await vm("cat > /etc/caddy/Caddyfile", original.replace(from, to) + "\n");
      const bad = await command();
      assert(bad.code !== 0 && /Unsupported.*Caddyfile/.test(bad.text), bad.text);
    }
    await vm("cat > /etc/caddy/Caddyfile", original + "\n");
    const hand = await command();
    assert(hand.code === 0 && hand.text.includes("maxBody"), hand.text);
    const s = { ...(await spec("shop", "new", { image: img })), ...route };
    const denied = await release("shop", s);
    assert(
      denied.phase === "failed" && denied.error?.includes("takeOver"),
      "this deploy could take somebody else's site",
    );
    await set({ stages: [{ ...shop, takeOver: ["shop.test"] }] });
    for (const k of Object.keys(route)) {
      const op = await release("shop", { ...s, [k]: undefined });
      assert(
        op.phase === "failed" && op.error?.includes(k) && (await ask("shop.test")).version === "old",
        `forgot ${k}`,
      );
    }
    good(await release("shop", s));
    assert((await ask("shop.test")).version === "new", "could not move the site");
    const finish = await command("--finish");
    assert(finish.code === 0, finish.text);
    return "handover checks all three settings before stopping the old site";
  }),

  "6-crashes": granted(async (img) => {
    const run = `/opt/avps/bun-${BUN} /opt/avps/hostd.js grants`;
    const revoked = { stages: [{ ...owner, envFrom: {} }, other] };
    const show = async () => JSON.parse(await vm(run, "{}"));
    for (const step of ["reserve-grants", "write-grants"])
      for (const edge of ["before", "after"]) {
        const { version } = await show();
        const at = `${edge}:${step}`;
        await sql("DELETE FROM meta WHERE name='server-grants'");
        const change = revoked;
        const result = await vm(
          `AVPS_TESTING=1 AVPS_FAIL_AT=${at} ${run}; echo $?`,
          JSON.stringify({ text: JSON.stringify(change), expected: version }),
        );
        assert(result === "137", `${at} did not kill the owner command`);
        const next = await show();
        assert(
          JSON.stringify(next.before) === JSON.stringify(at === "after:write-grants" ? change : policy),
          `torn grants at ${at}`,
        );
        const saved = await sql("SELECT 1 FROM meta WHERE name='server-grants'");
        assert(!!saved.length === (at !== "before:reserve-grants"), `missing enforcement marker at ${at}`);
        await set(policy);
      }
    const s = await settings(img, "committed");
    good(await release("a", s));
    await live("committed");
    await set(revoked);
    await vm(`rm ${file}`);
    for (const edge of ["before", "after"]) {
      const pid = () => vm("systemctl show avps-hostd -p MainPID --value");
      const before = await pid();
      await failpoint(`${edge}:repair-external`, "kill-hostd");
      const remove = edge === "before" ? "docker stop" : "docker network disconnect owner-db";
      await vm(`set -e; ${remove} ${container} >/dev/null; docker network rm owner-db; docker network create owner-db`);
      await until(async () => (await pid()) !== before, `missed ${edge}:repair-external`);
      await settled();
      await live("committed");
      await until(
        async () =>
          (await vm(`docker inspect ${container} -f '{{json .NetworkSettings.Networks}}'`)).includes("owner-db"),
        "bridge was not restored",
      );
      await hasVersion(1);
    }
    const boot = () => vm("cat /proc/sys/kernel/random/boot_id");
    const before = await boot();
    await vm("systemctl reboot").catch(() => {});
    await until(async () => (await boot()) !== before, "the VM did not reboot");
    await settled();
    await live("committed");
    await hasVersion(1);
    await refused(release("a", s), /envFrom/);
    return "six crashes and a reboot with access revoked";
  }),

  "7-build": granted(async (img) => {
    const context = `${WORK}/grant-build`,
      seen = new Set<string>(),
      quiet = { note: clean, warn: clean };
    await Bun.write(`${context}/.dockerignore`, ".git\n");
    // Docker sees this file first. Its name needs an extra header in the archive.
    await Bun.write(`${context}/.a/${"long".repeat(40)}-é`, "first\n");

    const send = async (ref: Stage, text: string, args?: Record<string, string>) => {
      await Bun.write(`${context}/Dockerfile`, text);
      const source = { context, args },
        hash = await hashSource(source);
      await ensureBuilt(api, { ...ref, app: "build" }, source, hash, quiet, AbortSignal.timeout(120_000));
      return hash;
    };

    /** Its image, and what its steps wrote: the value in the cache mount, one made by the step itself, and the proxy it saw. */
    const build = async (ref: Stage, text: string, args?: Record<string, string>) => {
      const hash = await send(ref, text, { SECRET: "notes", ...args });
      const tag = (await vm("docker images --format '{{.Tag}}' avps-build"))
        .split("\n")
        .find((t) => t.endsWith(hash) && !seen.has(t));
      assert(tag, "this stage did not get an image of its own");
      seen.add(tag);
      assert(
        (await vm(`docker inspect avps-build:${tag} -f '{{.Config.Labels.example}}'`)) === "notes",
        "a build argument read a file grant",
      );
      const [mount, step, proxy] = (await vm(`docker run --rm --entrypoint cat avps-build:${tag} /got`)).split("\n");
      return { hash, tag, mount, step, proxy };
    };

    const A = refOf("a"),
      B = { stack: other.stack, stage: other.stage };

    const as = (token: string) => {
      process.env.ALCHEMY_VPS_TOKEN = token;
    };

    await lease("a");
    for (const arg of ["BUILDKIT_CACHE_MOUNT_NS", "BUILDKIT_SANDBOX_HOSTNAME", "BUILDKIT_SYNTAX"]) {
      const bad = { upload: key(), source: "e".repeat(64), args: { [arg]: "spoof" }, dockerfile: "Dockerfile" };
      await refused(api.call("POST", "/builds/start?stack=T&stage=a", bad), /BUILDKIT_.*reserved/);
    }
    as(b);
    api.leases.set("other", await api.call<HeldLease>("POST", "/lease", other));

    // Both stages send the same Dockerfile, which asks for another front end.
    // The id is in the command too: Docker does not count the name of a cache mount as a part of the step.
    const same = (id: string) => `# syntax=example.invalid/not-there:1
FROM oven/bun:1.4.4-slim
ARG SECRET
LABEL example=$SECRET
RUN --mount=type=cache,id=${id},target=/c : ${id}; test -e /c/v || cat /proc/sys/kernel/random/uuid > /c/v; cp /c/v /got; cat /proc/sys/kernel/random/uuid >> /got; echo "proxy=$HTTP_PROXY" >> /got
`;

    const text = same(key());
    const planted = await build(B, text, { HTTP_PROXY: "http://planted.invalid" });
    assert(planted.proxy === "proxy=http://planted.invalid", "the test did not plant anything");
    as(a);
    const first = await build(A, text);
    assert(
      first.proxy === "proxy=" && first.step !== planted.step && first.mount !== planted.mount,
      "a step of another stage ended up in this image",
    );
    const again = await build(A, `${text}LABEL again=yes\n`);
    assert(again.step === first.step, "a stage must keep its own cache");
    as(b);
    // Now the other way around. This one also tries to choose the values that keep the caches apart. The first Dockerfile
    // must not name them: that alone makes the steps of two stages different.
    const read = same(key()).replace(
      "ARG SECRET",
      "ARG BUILDKIT_SANDBOX_HOSTNAME=mine\nARG BUILDKIT_CACHE_MOUNT_NS=mine\nARG SECRET",
    );
    as(a);
    const mine = await build(A, read);
    as(b);
    const theirs = await build(B, read);
    assert(theirs.step !== mine.step && theirs.mount !== mine.mount, "a stage read what a step of another one wrote");
    // A changed step runs again. Then the cache mount alone must keep them apart.
    const changed = await build(B, read.replace("RUN", "ENV CHANGED=yes\nRUN"));
    assert(changed.step !== theirs.step && changed.mount === theirs.mount, "a stage must keep its own cache mount");

    // Images that hostd keeps have names that are easy to guess.
    as(a);
    const app = good(await release("a", await settings(img, "one")));
    const only = await build(A, `${text}LABEL only=a\n`);
    const job = {
      ...common,
      image: `source:${only.hash}`,
      command: ["true"],
      env: {},
      secrets: {},
      volumes: [],
      schedule: "0 0 1 1 *",
    };
    good(
      await finished(await api.call("POST", "/jobs/release", { ref: { ...A, app: "task" }, spec: job, key: key() })),
    );

    const find = async (ref: Stage) =>
      (
        await api.call<{ state: string }>("POST", `/builds/find?stack=${ref.stack}&stage=${ref.stage}`, {
          source: only.hash,
        })
      ).state;

    assert(
      (await vm(`docker image inspect avps-keep:r${app.id} avps-build:${only.tag} >/dev/null && echo yes`)) === "yes",
      "the images to steal are missing",
    );
    as(b);
    for (const front of ["", "# syntax=docker/dockerfile:1\n"])
      for (const [i, use] of [
        `FROM avps-keep:r${app.id}`,
        `FROM oven/bun:1.4.4-slim\nCOPY --from=avps-keep:r${app.id} /app /stolen`,
        `FROM oven/bun:1.4.4-slim\nRUN --mount=from=avps-keep:r${app.id},target=/s cp -r /s/app /stolen`,
        `FROM avps-build:${only.tag}`,
      ].entries()) {
        const stolen = await send(B, `${front}${use}\nLABEL try=${key()}\n`).then(
          () => "it worked",
          (e: Error) => e.message,
        );
        assert(
          /avps-(keep|build)/.test(stolen) && /denied|not exist|not found|failed to resolve/.test(stolen),
          `way ${i + 1} to another project's image: ${stolen}`,
        );
      }
    // The job keeps this image without its tag. Only its own stage may hear of it, also after hostd forgot its builds.
    await vm(
      "docker images --format '{{.Repository}}:{{.Tag}}' avps-build | xargs docker rmi >/dev/null; systemctl restart avps-hostd",
    );
    as(a);
    await settled();
    as(b);
    assert((await find(B)) === "missing", "a different stack found this build");
    as(a);
    assert((await find(A)) === "ready", "the image that a job keeps was not found again");
    return "the same Dockerfile gives each stage its own steps and cache mounts, and no way to another project's image";
  }),

  "8-ci": granted(async () => {
    const home = `${WORK}/grant-ci`;

    const ci = (action: string) =>
      run(
        [
          "bun",
          "bin/alchemy-vps.ts",
          "ci",
          action,
          target.destination,
          "grants",
          "-i",
          target.identityFile,
          "--known-hosts",
          target.knownHostsFile,
          "--yes",
        ],
        { HOME: home },
      );

    const destination = `avps-ci@${IP}`,
      identityFile = `${home}/.ssh/alchemy-vps-grants`;
    const client = new Connection({ ...target, destination, identityFile });
    try {
      const added = await ci("add");
      assert(!added.code, added.text);
      process.env.ALCHEMY_VPS_TOKEN = b;
      const held = await client.call<HeldLease>("POST", "/lease", other);
      await refused(client.call("POST", "/lease", refOf("a")), /denied/);
      await client.call("POST", "/lease/release", held);
      for (const args of [["show"], ["set", `${WORK}/grants.json`, "--yes"]]) {
        const out = await run([
          "bun",
          "bin/alchemy-vps.ts",
          "grants",
          args[0]!,
          destination,
          "-i",
          identityFile,
          "--known-hosts",
          target.knownHostsFile,
          ...args.slice(1),
        ]);
        clean(out.text);
        assert(
          out.code !== 0 && /sudo/.test(out.text) && !out.text.includes(owner.tokenHash),
          "a CI key got an owner's answer",
        );
      }
      return "a restricted SSH key can reach its own stage and cannot show or set grants";
    } finally {
      client.close();
      await ci("remove");
      rmSync(home, { force: true, recursive: true });
    }
  }),

  "9-missing-bridge": granted(async (img) => {
    const saved = await settings(img, "committed");
    good(await release("a", saved));
    for (const crash of [false, true]) {
      await vm(`docker stop ${container} >/dev/null; docker network rm owner-db`);
      const bad = { ...saved, externalNetworks: [], healthSeconds: 2, env: { ...saved.env, BEHAVIOR: "unhealthy" } };
      if (crash) await failpoint("after:undo-start-old", "kill-hostd");
      const op = await api.call<OpView>("POST", "/apps/release", { ref: refOf("a"), key: key(), spec: bad });
      const result = (await settled(45_000)).ops.find((r) => r.id === op.id);
      assert(
        result?.phase === "failed" && /owner-db is missing/.test(result.error!),
        "undo lost the missing network reason",
      );
      if (!crash) {
        await vm("docker network create owner-db");
        await live("committed");
      }
    }
    const fixed = await settings(img, "fixed");
    good(await release("a", { ...fixed, externalNetworks: [] }));
    await live("fixed");
    return "a failed undo settles, even across a crash, and repair and deploy both work";
  }),

  "10-recover-create": granted(async (img) => {
    const action = async (command: string, name: string, fail = false) => {
      const c = new Cli("recover", [command, "--stage", "prod", "--yes"], {
        folder: `${import.meta.dir}/grant-stack`,
        env: { IMAGE: img, ENV_NAME: name, ALCHEMY_VPS_TOKEN: a },
      });
      const code = await c.exit();
      clean(c.text);
      assert(
        fail ? code !== 0 && /owner-db is missing/.test(c.text) : code === 0,
        `${command} ${name} (exit ${code}): ${c.text.slice(0, 1800)}`,
      );
    };

    for (const next of ["deploy", "destroy"]) {
      await set(policy);
      await vm("docker network rm owner-db");
      const before = (await sql("SELECT coalesce(max(id),0) AS id FROM ops"))[0].id;
      await action("deploy", "notes", true);
      assert(
        (await sql(`SELECT DISTINCT kind FROM ops WHERE phase='failed' AND id>${before}`)).length === 2,
        "both first deployments must fail",
      );
      await set({ stages: [{ ...owner, stack: "Notes", stage: "prod", envFrom: { moved: file } }] });
      await vm("docker network create owner-db");
      if (next === "deploy") {
        await action("deploy", "moved");
        await set({ stages: [{ ...owner, stack: "Notes", stage: "prod", externalNetworks: [], envFrom: {} }] });
      }
      await action("destroy", "notes");
      assert(!(await sql("SELECT current FROM apps UNION SELECT current FROM jobs")).length, "destroy left a release");
    }
    return "a grant rename after a failed first app and job allows correction and destroy";
  }),

  "11-access": granted(async () => {
    api.project = "notes";
    const held = await lease("a");
    await sql("DELETE FROM meta WHERE name='server-grants'");
    await api.call("PUT", "/state/stacks/T/stages/a/output", { answer: 42 });
    assert((await sql("SELECT 1 FROM meta WHERE name='server-grants'")).length === 1, "write forgot enforcement");
    await sql("INSERT INTO stack_owners VALUES ('Other','prod','second','now',2), ('T','hidden','second','now',3)");
    await sql("INSERT INTO outputs VALUES ('Other','prod','42'), ('T','hidden','42')");
    for (const dry of [true, false]) {
      const text = await set(policy, dry);
      assert(
        text.includes("T/hidden") && /keep running.*cannot deploy/.test(text),
        "omitted registered stage missing from grants set",
      );
    }
    const stacks = await api.call<{ stack: string; stage: string }[]>("GET", "/stacks");
    assert(stacks.length === 1 && stacks[0]?.stage === "a", "stack list leaked a stage");
    assert(JSON.stringify(await api.call("GET", "/state/stacks")) === '["T"]', "state stack list leaked a stack");
    assert(
      JSON.stringify(await api.call("GET", "/state/stacks/T/stages")) === '["a"]',
      "state stage list leaked a stage",
    );
    const id = key();
    const put = (stack: string, stage: string) =>
      api.call("PUT", `/builds/upload?stack=${stack}&stage=${stage}&upload=${id}&at=0`, new Uint8Array([5]));
    await put("T", "a");
    await api.call("POST", "/lease/renew", held);
    process.env.ALCHEMY_VPS_TOKEN = b;
    await refused(api.call("POST", "/apps/status", { ref: refOf("a") }), /denied/).catch(() => {
      throw new Error("direct status was not denied");
    });
    await refused(api.call("POST", "/lease/renew", held), /denied/).catch(() => {
      throw new Error("lease renewal was not denied");
    });
    await refused(api.call("POST", "/lease/release", held), /denied/).catch(() => {
      throw new Error("lease release was not denied");
    });
    api.project = "second";
    api.leases.set("other", await api.call("POST", "/lease", other));
    await refused(
      api.call("PUT", `/builds/upload?stack=Other&stage=prod&upload=${id}&at=1`, new Uint8Array([6])),
      /beginning/,
    );
    await put("Other", "prod");
    assert((await vm("ls /var/lib/avps/uploads | wc -l")) === "2", "uploads with the same id collided");
    for (const token of ["c".repeat(64), ""]) {
      process.env.ALCHEMY_VPS_TOKEN = token;
      await refused(api.call("POST", "/apps/status", {}), /ALCHEMY_VPS_TOKEN/);
      const status = await cli("status");
      assert(
        status.code !== 0 && status.text.includes("ALCHEMY_VPS_TOKEN") && !status.text.includes("No apps"),
        "status hid the need for a token",
      );
    }
    return "filtered lists, explicit status, warnings, saved enforcement, lease renewal and upload isolation";
  }),

  "12-follow": granted(async (img) => {
    good(await release("a", await settings(img, "live")));
    const stream = readLogs(api, refOf("a"), { lines: 0, follow: true }, AbortSignal.timeout(20_000));
    const send = (text: string) => vm(`docker exec ${container} sh -c 'echo ${text} > /proc/1/fd/1'`);
    try {
      const first = stream.next();
      await sleep(600);
      await send("allowed");
      assert((await first).value?.message.includes("allowed"), "log follow did not start");
      await set({ stages: [other] });
      await send("revoked");
      await refused(stream.next(), /denied/).catch(() => {
        throw new Error("continued following after revocation");
      });
    } finally {
      await stream.return(undefined);
    }
    return "a log follower loses access before the next record";
  }),

  "13-bodies": granted(async () => {
    const held = await lease("a");
    process.env.ALCHEMY_VPS_TOKEN = b;
    const second = await api.call<HeldLease>("POST", "/lease", other);
    process.env.ALCHEMY_VPS_TOKEN = a;
    const script = readFileSync(`${import.meta.dir}/unfinished.py`, "utf8");
    await vm("python3 -", `a, b, held = ${JSON.stringify([a, b, [held, second]])}\n${script}`);
    const put = (stack: string, stage: string) =>
      api.call("PUT", `/builds/upload?stack=${stack}&stage=${stage}&upload=${key()}&at=0`, new Uint8Array(4 << 20));
    await put("T", "a");
    // A client that is told to wait tries again by itself.
    const from = (await api.call<unknown[]>("GET", "/debug/requests")).length;
    const full = vm(
      "python3 -",
      `a, b, held = ${JSON.stringify([a, b, [held, second]])}\n${script.split("# --- what")[0]}flag = Path("/run/avps-test-held")
opened = [reading(begin()) for _ in range(5)]
flag.touch()
time.sleep(5)
flag.unlink()`,
    );
    await until(
      async () => (await vm("test -e /run/avps-test-held && echo yes")) === "yes",
      "the share was never used up",
    );
    // Meanwhile a deploy can still save its state.
    await api.call("PUT", "/state/stacks/T/stages/a/output", { text: "x".repeat(20e6) }, { retry: false });
    const waiting = Date.now();
    await put("T", "a");
    assert(Date.now() - waiting > 1000, "the client did not have to wait");
    const answers = (await api.call<{ path: string; status: number }[]>("GET", "/debug/requests"))
      .slice(from)
      .filter((r) => r.path === "/builds/upload")
      .map((r) => r.status);
    assert(answers.includes(503) && answers.at(-1) === 200, `the client was not told to wait: ${answers}`);
    await full;
    // State that was made is always worth saving. 40 MB is too much with grants, and the answer says so.
    const state = (mb: number) =>
      api.call("PUT", "/state/stacks/T/stages/a/output", { text: "x".repeat(mb * 1e6) }, { retry: false });
    await state(30);
    await refused(state(40), /too large: 40\d+ bytes, and the limit is 33554432/);
    // The largest list of files that a static site can have.
    const files = Array.from({ length: MAX_FILES }, (_, i) => ({
      path: `${"n".repeat(229)}${String(i).padStart(8, "0")}.js`,
      size: 10,
      hash: "f".repeat(64),
    }));
    const compared = await api.call<{ needed: string[] }>("POST", "/sites/compare", {
      ref: { ...refOf("a"), app: "site" },
      spec: { domain: "many.test", source: siteHash(files) },
      files,
    });
    assert(
      files[0]!.path.length === 240 && compared.needed.length === MAX_FILES,
      "the largest static site was refused",
    );
    return "refused before reading, a share for each token, retried by the client, and room for the largest static site";
  }),

  "14-late-revocation": granted(async (img) => {
    const s = await settings(img, "one"),
      next = { ...s, env: { ...s.env, VERSION: "two" } };
    good(await release("a", s));
    const started = () => vm(`docker inspect ${container} -f '{{.State.StartedAt}}'`),
      before = await started();

    /** Runs it up to that step, and then the owner takes the file away. */
    const revokeAt = async <T>(at: string, begin: () => Promise<T>) => {
      await set(policy);
      await failpoint(at, "pause");
      const going = begin();
      await pausedAt(at, 30_000);
      try {
        await set({ stages: [{ ...owner, envFrom: {} }, other] });
      } finally {
        await resume();
      }
      return going;
    };

    const late = await revokeAt("before:maintenance", () => release("a", next));
    assert(
      late.phase === "failed" && /envFrom/.test(late.error!),
      `the app was deployed without its grant: ${late.phase}`,
    );
    assert((await started()) === before, "a refusal restarted the live app");
    await live("one");

    await set(policy);
    const ref = { ...refOf("a"), app: "task" };
    const job = { ...common, image: img, command: ["true"], env: {}, secrets: {}, volumes: [], schedule: "0 0 1 1 *" };
    const deploy = async (spec: unknown) =>
      finished(await api.call("POST", "/jobs/release", { ref, spec, key: key() }));
    const first = good(await deploy(job));
    const second = await revokeAt("before:job-commit", () => deploy({ ...job, env: { NEW: "yes" } }));
    assert(
      second.phase === "failed" && /envFrom/.test(second.error!),
      `the job was deployed without its grant: ${second.phase}`,
    );
    assert((await sql("SELECT current FROM jobs"))[0].current === first.id, "the job changed");
    const run = await revokeAt("before:job-create", () =>
      api.call<{ id: number }>("POST", "/jobs/run", { ref, key: key() }),
    );
    const result = async () =>
      (await sql(`SELECT result FROM job_runs WHERE id=${run.id} AND phase='done'`))[0]?.result;
    await until(async () => !!(await result()), "the run never ended");
    assert(
      (await result()) === "could not start: check the owner's grants",
      `the job ran without its grant: ${await result()}`,
    );
    return "a grant that goes away during a release or before a run stops it";
  }),

  "15-late-network": granted(async (img) => {
    good(await release("a", await settings(img, "one")));
    // The new version is live already, so its release must end even when it cannot run at the moment.
    await failpoint("before:restart-policy", "pause");
    const going = release("a", await settings(img, "two"));
    await pausedAt("before:restart-policy", 40_000);
    try {
      await vm(`docker kill ${container} >/dev/null; docker network rm owner-db`);
    } finally {
      await resume();
    }
    good(await going);
    await vm("docker network create owner-db");
    await live("two");
    // The owner made a network of the wrong kind. An undo must end too, and say so.
    await vm(
      `docker stop ${container} >/dev/null; docker network rm owner-db; docker network create --internal -d macvlan owner-db`,
    );
    const s = await settings(img, "bad");
    const bad = await release("a", {
      ...s,
      externalNetworks: [],
      healthSeconds: 2,
      env: { ...s.env, BEHAVIOR: "unhealthy" },
    });
    assert(
      bad.phase === "failed" && /must be an existing Docker bridge/.test(bad.error!),
      `undo: ${bad.phase} ${bad.error}`,
    );
    // A bridge of the owner with room for one container, which then belongs to somebody else.
    await vm(
      `docker stop ${container} >/dev/null; docker network rm owner-db; docker network create --subnet 10.213.7.0/30 owner-db; docker run -d --name avps-test-guest --network owner-db ${await image()} sleep 300`,
    );
    try {
      const full = await release("a", {
        ...s,
        externalNetworks: [],
        healthSeconds: 2,
        env: { ...s.env, BEHAVIOR: "unhealthy" },
      });
      assert(
        full.phase === "failed" && /address/i.test(full.error!),
        `undo without an address: ${full.phase} ${full.error}`,
      );
    } finally {
      await vm("docker rm -f avps-test-guest");
    }
    await live("two");
    return "a missing network, one of the wrong kind and a full one never keep a release from ending";
  }),
});
