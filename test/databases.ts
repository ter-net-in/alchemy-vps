// test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && bun test/databases.ts'
import type { DatabaseChange, DatabaseComparison } from "../src/protocol.ts";
import {
  api,
  ask,
  assert,
  cli as command,
  MODE,
  failpoint,
  image,
  imageIsGone,
  lease,
  pausedAt,
  point,
  refOf,
  release,
  remove,
  reset,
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
} from "./lib.ts";
import { previous } from "../src/hostd/engines/versions.ts";
import {
  bytes,
  data,
  defaults,
  engine,
  larger,
  largest,
  memory as defaultMB,
  minimum,
  pg,
  version,
} from "./database-settings.ts";
import { Cli } from "./cli.ts";

import {
  ref,
  inventory,
  current,
  admin,
  apply,
  keep,
  erase,
  change,
  refused,
  settings,
  success,
  name,
  appID,
  query,
  insert,
  violet,
  provision,
} from "./database-lib.ts";

const cli = (...args: string[]) => [
  "bun",
  "bin/alchemy-vps.ts",
  "db",
  args[0]!,
  target.destination,
  "-i",
  target.identityFile,
  "--known-hosts",
  target.knownHostsFile,
  ...args.slice(1),
];

await suite(pg ? "databases" : engine, {
  async "1-lifecycle"() {
    const server = await provision();
    const first = await release("a", await settings("v1"));
    success(first);
    await insert();
    const other = await release("b", await spec("b", "other", { volume: false }));
    success(other);
    if (pg)
      assert(
        (await query(
          "SELECT current_user || ':' || pg_get_userbyid(datdba) || ':' || current_setting('is_superuser') AS value FROM pg_database WHERE datname=current_database()",
        )) === "app:app:off",
        "wrong Postgres login or owner",
      );
    else {
      assert(
        (await query(
          "SELECT CONCAT(CURRENT_USER(), ':', DATABASE(), ':', @@character_set_database, ':', @@character_set_server) AS value",
        )) === "app@%:app:utf8mb4:utf8mb4",
        "wrong login, database or charset",
      );
      if (engine === "mysql")
        assert(
          /^TLS|AES/.test(await query("SHOW SESSION STATUS LIKE 'Ssl_cipher'")),
          "connection did not negotiate TLS",
        );
      await query("CREATE TABLE outside (id INT) DATA DIRECTORY='/tmp'").catch(() => {}); // refused, or made in the volume
      assert(
        !(await vm(`docker exec -u root ${server} find /tmp /var/tmp -name '*outside*'`)),
        "a table was made outside the volume",
      );
      await query("CREATE TABLE letters AS SELECT '🪻' AS flower");
      assert((await query("SELECT flower AS value FROM letters")) === "🪻", "lost four-byte character");
      for (const statement of [
        "SELECT * FROM mysql.user",
        "CREATE DATABASE other",
        "SET GLOBAL max_connections=50",
        "SELECT 1 INTO OUTFILE '/tmp/leak'",
      ])
        await refused(query(statement), /ERR_MYSQL_SERVER_ERROR (1044|1045|1142|1227|1290) /);
      assert(
        (await query("SELECT IF(LOAD_FILE('/etc/passwd') IS NULL, 'safe', 'bad') AS value")) === "safe",
        "app could read files",
      );
    }
    assert(!(await vm(`docker port ${server}`)), "the database publishes a port");
    assert(
      (await vm(
        `docker inspect -f '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.Config.StopTimeout}}' ${server}`,
      )) === `${defaultMB << 20} ${defaultMB << 20} 60`,
      "wrong memory, swap or stop timeout",
    );
    const inspect = await vm(`docker inspect -f '{{.Config.Image}}' ${server}`);
    assert(new RegExp(`^${engine}@sha256:[a-f0-9]{64}$`).test(inspect), "image is not pinned");
    await refused(keep(), /still used/);
    await refused(erase(), /remove the database/);
    success(await release("a", await settings("v2")));
    assert((await release("a", await settings("bad", "crash"))).phase === "failed", "broken release went live");
    await violet();
    success(await rollback("a", first.id));
    assert((await ask("a.test")).version === "v1", "rollback did not restore v1");
    await violet();

    await apply({ engine, version, memory: larger });
    assert(
      (await vm(`docker inspect -f '{{.HostConfig.Memory}}' ${server}`)) === bytes(larger),
      "memory change did not take effect",
    );
    await violet();
    await remove("a");
    await keep();
    const list = await run(cli("list"));
    assert(
      list.code === 0 && new RegExp(`T/a/notes  ${engine} ${version}  kept  [0-9.]+ MiB`).test(list.text),
      "db list missed kept database or size",
    );
    assert(
      (await vm(`docker inspect -f '{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}' ${server}`)) === "false no",
      "kept database would run again",
    );
    await vm("docker network prune -f && docker volume prune -af && systemctl restart avps-hostd");
    await settled();
    assert((await vm(`docker inspect -f '{{.State.Running}}' ${server}`)) === "false", "kept database restarted");
    await apply();
    success(await release("a", await settings("again")));
    await violet();
    assert((await ask("b.test")).version === "other", "other app was disturbed");
    return "one row survived failed release, rollback, restart, removal, pruning and re-add";
  },

  async "2-refusals"() {
    await reset();
    await refused(apply(), /do not hold/);
    await lease("a");
    await refused(change("apply", { spec: defaults, known: true }), /missing from the server inventory.*renamedFrom/);
    for (const bad of [
      null,
      [],
      {},
      { ...defaults, version: Number(version) },
      { ...defaults, image: "mine" },
      { ...defaults, memory: 512 },
      { ...defaults, memory: "128m --privileged" },
      { ...defaults, memory: "64m" },
      { ...defaults, memory: "65537m" },
      { ...defaults, memory: `${minimum - 1}m` },
      { ...defaults, memory: "512m\n" },
      { ...defaults, memory: ["1g"] },
      { ...defaults, ["__proto__"]: {} },
      { ...defaults, command: ["--skip-grant-tables"] },
      { ...defaults, password: "mine" },
      { engine: "mysql", version: 18 },
      { engine: null, version: 18 },
      { engine: "constructor", version: 18 },
    ])
      await refused(change("apply", { spec: bad }), /setting|supported|memory|engine/i);
    for (const bad of ["../db", "a//b", "", " a", "a ", "a\x1b[2J", "one;two", 42, ["a"]])
      await refused(change("apply", { spec: defaults }, undefined, { ...ref, name: bad as string }), /need a name/);
    assert(!(await inventory()).length, "a refused database appeared");
    await apply(defaults, "original");
    await refused(apply({ ...defaults, memory: larger }, "original"), /already used/);
    await refused(apply({ ...defaults, version: 17 }), /major version/);
    for (const [otherEngine, other] of Object.entries(previous))
      if (otherEngine !== engine)
        await refused(apply({ engine: otherEngine, version: other.version }), /engine or major version/);
    const good = await settings("ok");
    for (const bad of [
      null,
      [],
      { "NO-WAY": "notes" },
      { DB: 123 },
      { DB: "../notes" },
      { DB: { stage: "a" } },
      { TOKEN: "notes" },
      { APP: "notes" },
    ])
      await refused(
        release("a", { ...good, databases: bad as unknown as Record<string, string> }),
        /variable|set twice/,
      );
    await refused(release("b", good), /this stack and stage/);
    const other = { ...refOf("a"), stack: "Other" };
    const held = await api.call<{ number: number; token: string }>("POST", "/lease", {
      stack: other.stack,
      stage: other.stage,
    });
    api.leases.set("other", held);
    await refused(
      api.call("POST", "/apps/release", { key: "foreign", ref: other, spec: good }),
      /this stack and stage/,
    );

    await failpoint("before:create", "pause");
    const deploying = release("a", good);
    await pausedAt("before:create");
    try {
      await refused(keep(), /still used/);
    } finally {
      await resume();
    }
    const original = await deploying;
    success(original);
    await insert();
    success(await release("a", await spec("a", "new", { volume: false })));
    await keep();
    await refused(rollback("a", original.id), /not active/);
    await refused(change("delete", { id: (await current()).id, confirm: "other" }), /did not match/);
    await refused(change("delete", { id: crypto.randomUUID(), confirm: "notes" }), /did not match/);
    await refused(erase(), /kept releases/);
    assert((await ask("a.test")).version === "new", "refused rollback touched the live app");
    await apply();
    success(await rollback("a", original.id));
    await violet();
    return "bad inputs, lock, replay, ownership, pending release and rollback";
  },

  async "3-lost-volume"() {
    const server = await provision();
    await keep();
    await vm(`docker rm -f ${server} ${server}-pin && docker volume rm ${server}-data`);
    await refused(apply(), /volume .* is missing/);
    assert((await vm(`docker volume ls -q --filter name=${server}`)) === "", "a known volume was recreated");
    await vm(`docker volume create ${server}-data`);
    await refused(apply(), /belongs to somebody else/);
    await keep();
    await refused(erase(), /belongs to somebody else/);
    assert(
      (await vm(`docker volume ls -q --filter name=${server}`)) === `${server}-data`,
      "a foreign volume was deleted",
    );
    await vm(`docker volume rm ${server}-data`);
    await erase();
    const again = await provision();
    await keep();
    if (!pg) {
      const file = `/var/lib/docker/volumes/${again}-data/_data/data/ibdata1`;
      await vm(`mv ${file} ${file}.lost`);
      await refused(apply(), /missing or damaged/);
      assert(
        (await vm(`docker inspect -f '{{.State.Running}}' ${again}`)) === "false",
        "started without the system tablespace",
      );
      await vm(`mv ${file}.lost ${file}`);
    }
    await vm(
      `docker rm ${again} && mv /var/lib/docker/volumes/${again}-data/_data/${data} /var/lib/docker/volumes/${again}-data/_data/saved`,
    );
    await refused(apply(), /missing or damaged/);
    assert(!(await vm(`docker ps -aq --filter name=^/${again}$`)), "a known database was initialized again");
    const empty = await provision();
    if (pg) await vm(`docker exec -u postgres ${empty} dropdb app`);
    else await admin(empty, "DROP DATABASE app;");
    await refused(api.call("POST", "/databases/compare", { ref, spec: defaults }), /login is missing/);
    await refused(apply(), /login is missing/);
    return "missing volume, foreign volume, missing data and missing SQL database";
  },

  async "4-alchemy"() {
    await reset();
    const folder = `${import.meta.dir}/database-stack`;
    const app = "Notes/prod/api";
    const IMAGE = await image("database-cli");

    const command = async (what: string, memory = larger, NAME = "notes") => {
      const c = new Cli("db", [what, "--stage", "prod", ...(what === "plan" ? [] : ["--yes"])], {
        folder,
        env: { MEMORY: memory, IMAGE, NAME, DB_ENGINE: engine, DB_VERSION: version },
      });
      assert((await c.exit()) === 0, `${what} failed: ${c.text.slice(0, 1800)}`);
      return c;
    };

    const first = await command("plan");
    assert(!(await inventory()).length, "a plan created a database");
    const deploy = await command("deploy");
    await insert(app);
    const same = await command("plan");
    assert(/no changes/.test(same.text), `second plan was not empty: ${same.text.slice(-400)}`);
    const renamed = await command("plan", larger, "journal");
    assert(
      /journal is new and starts empty/.test(renamed.text) && /already has notes/.test(renamed.text),
      `no warning about a new name: ${renamed.text.slice(-600)}`,
    );
    const plan = await command("plan", largest);
    assert(
      /will restart/.test(plan.text) && /1 to update/.test(plan.text),
      `the plan missed the restart: ${plan.text.slice(-600)}`,
    );
    await command("deploy", largest);
    assert((await sql("SELECT id FROM ops")).length === 1, "changing database memory deployed the app again");
    await violet(app);
    const rows = await inventory();
    assert(rows.length === 1 && rows[0]!.state === "active", "wrong database inventory");
    const output = JSON.stringify([first.text, deploy.text, same.text, plan.text, rows])
      .replaceAll(IMAGE, "")
      .replaceAll(rows[0]!.image!, "");
    assert(!/(postgresql|mysql):\/\/|[0-9a-f]{64}/.test(output), "a credential appeared in a plan or answer");
    await assertPrivate(name(rows[0]!.id), app);
    await command("destroy");
    assert((await inventory())[0]?.state === "kept", "destroy did not keep data");
    const owners = () => api.call<unknown[]>("GET", "/stacks");
    assert((await owners()).length === 1, "destroy gave away the name of a stack that still has data");
    await refused(
      api.call("POST", "/databases/compare", { ref: { stack: "Notes", stage: "prod", name: "notes" }, spec: defaults }),
      /belongs to project/,
    );
    await command("deploy");
    await violet(app);
    await command("destroy");
    const args = cli("delete", "--stack", "Notes", "--stage", "prod", "notes", "--yes");
    assert((await run(args)).code !== 0, "non-interactive --yes permanently deleted data");
    const wrong = await confirmDelete(args, "wrong");
    assert(wrong !== 0 && (await inventory()).length === 1, "wrong name erased data");
    const right = await confirmDelete(args, "notes");
    assert(!right && !(await inventory()).length, "confirmed deletion failed");
    assert(!(await owners()).length, "the last data is gone, but its stack name is still taken");
    assert(
      !(await vm(
        "docker volume ls -q --filter label=avps.database; docker ps -aq --filter label=avps.database; docker network ls -q --filter label=avps.database",
      )),
      "database objects survived deletion",
    );
    return "plan, deploy, restart warning, state, secrets, destroy, re-add and typed deletion";
  },

  async "5-isolation"() {
    // Everything that runs on the server during the first start and a change, to look for the password in it.
    await vm(
      "rm -f /root/seen /root/enough; (until [ -e /root/enough ]; do cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' '; echo; done | sort -u > /root/seen) >/dev/null 2>&1 &",
    );
    const server = await provision();
    await apply({ ...defaults, memory: larger });
    await vm(
      "touch /root/enough; for i in $(seq 50); do [ -s /root/seen ] && break; sleep 0.2; done; [ -s /root/seen ]",
    );
    const specA = await settings("a");
    success(await release("a", { ...specA, databases: { DATABASE_URL: "notes", ALSO: "notes" } }));
    success(await release("b", await spec("b", "b", { volume: false })));
    await insert();
    assert((await query("SELECT value FROM notes", "T/a/a", "ALSO")) === "violet", "second binding failed");
    const ip = await vm(`docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' ${server}`);
    assert(/^\d+\.\d+\.\d+\.\d+$/.test(ip), "no private address");

    const reaches = (app: string) =>
      vm(
        `docker exec -i ${appID(app)} bun -`,
        `
      import net from "node:net";
      const s = net.createConnection({host:"${ip}", port:${pg ? 5432 : 3306}, timeout:1500}, () => { console.log("connected"); s.destroy(); });
      s.on("error", () => s.destroy()).on("timeout", () => s.destroy());`,
      );

    assert((await reaches("T/a/a")) === "connected" && !(await reaches("T/b/b")), "database port was not isolated");
    await assertPrivate(server, "T/a/a");
    return `only the bound app can reach ${engine}`;
  },

  async "9-older-hostd-database"() {
    await reset();
    const hostd = (what: string) => vm(`systemctl ${what} avps-hostd`);
    await hostd("stop");
    await vm("rm -rf /root/old && mkdir /root/old && cp -a /var/lib/avps/hostd.sqlite* /root/old/");
    await hostd("start");
    await settled();
    api.leases.clear();
    await lease("a");
    const other = { ...ref, name: "My notes" };
    await change("apply", { spec: defaults }, undefined, other); // spaces are fine
    await apply();
    success(await release("a", await settings("v1")));
    await insert();
    await vm("rm -rf /root/new && mkdir /root/new");
    await hostd("stop");
    await vm(
      "cp -a /var/lib/avps/hostd.sqlite* /root/new/; rm /var/lib/avps/hostd.sqlite*; cp -a /root/old/. /var/lib/avps/",
    );
    await hostd("start");
    await settled();
    api.leases.clear();
    await lease("a");
    assert(!(await inventory()).length, "the older copy knows the database");
    await refused(apply(), /still has data of a database notes .*avps-db-.*-data/);
    await refused(change("apply", { spec: defaults }, undefined, other), /still has data of a database My notes/);
    await change("apply", { spec: defaults }, undefined, { ...ref, name: "unrelated" });
    await change("keep", {}, undefined, { ...ref, name: "unrelated" });
    // With the newest copy everything is back.
    await hostd("stop");
    await vm("rm /var/lib/avps/hostd.sqlite*; cp -a /root/new/. /var/lib/avps/");
    await hostd("start");
    await settled();
    api.leases.clear();
    await lease("a");
    await apply();
    await query("SELECT 1");
    await violet();
    return "refused to start an empty database next to the data";
  },

  async "10-broken-server"() {
    const server = await provision();
    success(await release("a", await settings("v1")));
    await insert();
    const folder = `/var/lib/docker/volumes/${server}-data/_data/${data}`;

    const crash = () =>
      vm(
        pg
          ? `echo 'nonsense = 1' >> ${folder}/postgresql.conf; docker restart ${server}; sleep 3`
          : `docker stop ${server} && chmod 000 ${folder} && docker start ${server} && sleep 3`,
      );

    const repair = () => vm(pg ? `sed -i /nonsense/d ${folder}/postgresql.conf` : `chmod 700 ${folder}`);
    const compare = (spec: object) =>
      api.call<DatabaseComparison>("POST", "/databases/compare", { ref, spec, known: true });
    await crash();
    for (let i = 0; i < 6; i++) {
      const c = await compare(i % 2 ? defaults : { ...defaults, memory: larger });
      assert(c.active && !c.same && c.restart, `the plan does not repair a crash loop: ${JSON.stringify(c)}`);
      await sleep(500);
    }
    await repair();
    await apply({ ...defaults, memory: larger });
    await violet();
    // An app that comes back after a failed release does not wait for the database.
    await failpoint("before:undo-start-old", "pause");
    const bad = release("a", await settings("bad", "crash"));
    await pausedAt("before:undo-start-old");
    await crash();
    await resume();
    assert(
      (await bad).phase === "failed" && (await ask("a.test")).version === "v1",
      "the old app waited for a broken database",
    );
    const early = await release("a", await settings("v2"));
    assert(
      early.phase === "failed" && /not ready/.test(early.error!) && (await ask("a.test")).version === "v1",
      "a release went on without its database",
    );
    await repair();
    await apply({ ...defaults, memory: larger });
    await violet();
    // The app changes its own password.
    await query(
      pg
        ? "ALTER ROLE app PASSWORD 'made-up'"
        : engine === "mariadb"
          ? "SET PASSWORD = PASSWORD('made-up')"
          : "ALTER USER 'app'@'%' IDENTIFIED BY 'made-up'",
    );
    assert(!(await compare({ ...defaults, memory: larger })).same, "the plan missed a login that does not work");
    await apply({ ...defaults, memory: larger });
    await violet();
    assert((await compare({ ...defaults, memory: larger })).same, "the repaired database is not the same");
    return "crash loop, undo of an app and a changed password";
  },

  async "11-prune"() {
    const server = await provision();
    success(await release("a", await settings("v1")));
    await insert();
    // Keep the test client available through both prunes, even if its image loses its last tag.
    const client = await settings("v2");
    await vm(
      `docker run -d --pull=never --label avps.database=test-client --name uses-image --entrypoint sleep ${client.image} 600`,
    );
    imageIsGone();
    await failpoint("after:db-replace", "pause");
    const replacing = apply({ ...defaults, memory: largest }).then(() => "", String);
    await pausedAt("after:db-replace");
    try {
      await vm("docker system prune -af && docker volume prune -af && docker network prune -f");
    } finally {
      await resume();
    }
    const error = await replacing;
    assert(
      (await vm(`docker volume ls -q --filter name=${server}-data`)) === `${server}-data`,
      "prune erased the volume",
    );
    assert(!error, error);
    await violet();
    assert(!(await vm(`docker ps -aq --filter name=${server}-old`)), "the replaced container stayed");
    // Not even hostd is there to finish.
    await failpoint("after:db-replace", "kill-hostd");
    const again = apply({ ...defaults, memory: larger });
    await again;
    await settled();
    await violet();
    await remove("a");
    await keep();
    await vm(
      "docker system prune -af && docker volume prune -af && docker network prune -f && systemctl restart avps-hostd",
    );
    await settled();
    await waitFor(async () => !!(await vm(`docker ps -aq --filter name=${server}`)));
    await vm("docker volume prune -af");
    await apply();
    success(await release("a", client));
    await violet();
    await vm("docker rm -f uses-image");
    return "a replacement, a killed hostd and a kept database survive pruning";
  },

  async "12-registry-away"() {
    const server = await provision();
    success(await release("a", await settings("v1")));
    await insert();
    await failpoint("after:db-replace", "pause");
    const pin = (await current()).image!;
    const asked = apply({ ...defaults, memory: largest }).then(() => "", String);
    await pausedAt("after:db-replace");
    try {
      await vm(`systemctl kill -s KILL avps-hostd; systemctl stop avps-hostd
        for t in iptables ip6tables; do $t -I OUTPUT -p tcp --dport 443 -j REJECT; done # Docker may still have a connection open
        docker rm -f ${server}-old ${server}-pin >/dev/null; docker image rm ${pin} >/dev/null; systemctl start avps-hostd`);
      assert(/failed/.test(await asked), `the client was not told: ${(await asked) || "it succeeded"}`);
      await lease("a").then(() => api.call("POST", "/databases/compare", { ref, spec: defaults, known: true })); // the stage is free between attempts
    } finally {
      imageIsGone();
      await vm("for t in iptables ip6tables; do $t -D OUTPUT -p tcp --dport 443 -j REJECT; done");
    }
    await waitFor(violet, 90_000);
    assert(
      (await vm(`docker inspect -f '{{.HostConfig.Memory}}' ${server}`)) === bytes(largest),
      "wrong settings after the recovery",
    );
    return "the database came back by itself once the image could be downloaded";
  },

  async "17-other-clients"() {
    // mysql2 is what Drizzle, Sequelize, Knex and TypeORM use. It ignores ssl-mode, so it has to manage without encryption.
    if (pg) return "only for MySQL and MariaDB";
    const server = await provision();
    success(await release("a", await settings("v1")));
    await insert();
    const app = appID("T/a/a");
    await vm(`docker exec -w /tmp ${app} bun add mysql2@3.27.0 2>&1`);
    await vm(
      `docker exec -i ${app} tee /tmp/other.ts >/dev/null`,
      `
      import mysql from "mysql2/promise";
      const c = await mysql.createConnection(process.env.DATABASE_URL);
      console.log((await c.query("SELECT value FROM notes"))[0][0].value); await c.end();`,
    );

    const ready = () =>
      admin(server, "SELECT 1;").then(
        (x) => x === "1",
        () => false,
      );

    for (const client of ["other", "bun"]) {
      await vm(`docker restart ${server} >/dev/null`); // MySQL has not seen the password since then
      for (let i = 0; !(await ready()); i++) {
        assert(i < 200, "did not start again");
        await sleep(200);
      }
      if (client === "bun") await violet();
      else {
        const said = await vm(`docker exec -w /tmp ${app} bun other.ts 2>&1 | sed -E 's/[a-f0-9]{64}/(hidden)/g'`);
        assert(said.split("\n").at(-1) === "violet", said);
      }
    }
    return "both connect right after a restart";
  },

  async "18-image-never-came"() {
    await reset();
    await lease("a");
    const block = (how: "I" | "D") =>
      vm(`for t in iptables ip6tables; do $t -${how} OUTPUT -p tcp --dport 443 -j REJECT; done`);
    await failpoint("after:db-accept", "pause");
    const result = apply();
    await pausedAt("after:db-accept");
    try {
      const pin = (await current()).image!;
      assert(/^\w+@sha256:[a-f0-9]{64}$/.test(pin), "accepted without a pin");
      await vm(
        `docker image inspect ${pin} >/dev/null 2>&1 && docker image rm ${pin} || ! docker image inspect ${pin} >/dev/null 2>&1`,
      );
      await block("I");
      await resume();
      await refused(result, /download .* failed/);
      await keep();
      assert((await current())?.state === "kept", "the database is still active");
      await erase();
      assert(!(await inventory()).length, "it cannot be deleted");
    } finally {
      await resume();
      await block("D");
    }
    return "a failed download can be removed even without the registry";
  },

  async "13-load"() {
    const free = Number(await vm("df --output=avail -m / | tail -1"));
    assert(
      free > 2500,
      `this test needs 2.5 GB on the VM, and it has ${free} MB. Use another one: ONLY=avps test/with-vm.sh ...`,
    );
    const server = await provision();
    success(await release("a", await settings("v1")));
    await insert();
    assert(
      (await vm(`docker inspect -f '{{.HostConfig.ShmSize}}' ${server}`)) === String(64 << 20),
      "wrong shared memory",
    );
    const cgroup = `/sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' ${server}).scope`;
    const idle = Number(await vm(`awk '$1=="anon"{print $2}' ${cgroup}/memory.stat`));
    if (pg)
      await query(
        "CREATE TABLE big AS SELECT g AS id, md5(g::text) AS a, md5((g*7)::text) AS b FROM generate_series(1,1500000) g; ANALYZE big",
      );
    else {
      assert(
        (await query("SELECT CAST(@@max_connections AS CHAR) AS value")) === "20",
        "load must cover every app connection",
      );
      // MySQL 8.0 can fail to resolve the recursive CTE in CREATE TABLE ... AS.
      await query("CREATE TABLE seq (n INT PRIMARY KEY)");
      await query("INSERT INTO seq VALUES " + Array.from({ length: 500 }, (_, n) => `(${n})`).join(","));
      await query("CREATE TABLE big (id INT PRIMARY KEY, a CHAR(32), b CHAR(32))");
      await query(`INSERT INTO big SELECT x.n + 500*y.n, LEFT(SHA2(x.n + 500*y.n, 256), 32),
        LEFT(SHA2((x.n + 500*y.n)*7, 256), 32) FROM seq x CROSS JOIN seq y`);
      await query("DROP TABLE seq");
      assert((await query("SELECT CAST(COUNT(*) AS CHAR) AS value FROM big")) === "250000", "wrong load size");
    }
    const started = await vm(`docker inspect -f '{{.State.StartedAt}}' ${server}`);
    let peakAnon = idle;

    const load = async (n: number, sql: string) => {
      const out = await vm(
        `exec 3<&0; docker exec -i ${appID("T/a/a")} bun - <&3 &
        client=$!
        while kill -0 "$client" 2>/dev/null; do awk '$1=="anon"{print $2}' ${cgroup}/memory.stat; sleep 0.2; done
        wait "$client"`,
        `import { SQL } from "bun"; const out = {};
        await Promise.all(Array.from({length:${n}}, async () => {
          const c = new SQL(process.env.DATABASE_URL, {max:1});
          try { await c.unsafe(${JSON.stringify(sql)}); out.ok=(out.ok??0)+1; } catch (e) { out[e.code]=(out[e.code]??0)+1; }
          await c.close().catch(()=>{});
        })); console.log(JSON.stringify(out));`,
      );
      const lines = out.split("\n");
      const samples = lines.filter((s) => /^\d+$/.test(s)).map(Number);
      peakAnon = Math.max(peakAnon, ...samples);
      const result = lines.find((s) => s.startsWith("{"));
      assert(result === JSON.stringify({ ok: n }), `${n} times ${sql.slice(0, 40)}: ${result}, anon peak ${peakAnon}`);
    };

    const join = "SELECT count(*), max(x.a), max(y.b) FROM big x JOIN big y ON " + (pg ? "x.a=y.a" : "x.id=y.id");
    await load(4, join);
    await load(10, join);
    const grouped = load(20, "SELECT a, count(*) FROM big GROUP BY a ORDER BY 2 DESC LIMIT 1");

    // A plan or status request also runs clients inside the same memory limit. Root has a reserved connection.
    const probes = async () => {
      if (pg) return;
      for (let i = 0; i < 3; i++) {
        await sleep(2000);
        const info = await current();
        assert(!info.error, `all connections busy: ${info.error}`);
      }
    };

    for (const result of await Promise.allSettled([grouped, probes()]))
      if (result.status === "rejected") throw result.reason;
    await query(pg ? "CREATE INDEX ON big(a)" : "CREATE INDEX by_a ON big(a)");
    assert(
      (await vm(`awk '$1=="oom_kill"{print $2}' ${cgroup}/memory.events`)) === "0",
      "the kernel killed a database process",
    );
    assert((await vm(`docker logs ${server} 2>&1 | grep -c 'signal 9' || true`)) === "0", "database lost a process");
    assert((await vm(`docker inspect -f '{{.State.StartedAt}}' ${server}`)) === started, "database restarted");
    await violet();
    const limit = Number(await vm(`cat ${cgroup}/memory.max`));
    assert(limit === defaultMB * 1048576, "load used the wrong limit");
    const result = { version, limit, idle, peakAnon, peakBytes: Number(await vm(`cat ${cgroup}/memory.peak`)) };
    if (!pg) await values(server);
    return result;
  },

  ...(!pg ? { "14-first-login": firstLogin, "15-first-power-loss": firstPowerLoss } : {}),
  ...(pg && process.env.PG_UPGRADE_FROM ? { "16-postgres-upgrade": upgrade } : {}),
  "6-crash-matrix": matrix,

  async "7-reboot"() {
    const server = await provision();
    success(await release("a", await settings("survivor")));
    success(await release("b", await spec("b", "other", { volume: false })));
    await insert();
    const boot = await vm("cat /proc/sys/kernel/random/boot_id");
    await failpoint("after:db-replace", "power-loss");
    await apply({ ...defaults, memory: largest });
    assert((await vm("cat /proc/sys/kernel/random/boot_id")) !== boot, "the VM never rebooted");
    await healthy();
    assert(
      (await vm(`docker inspect -f '{{.HostConfig.Memory}}' ${server}`)) === bytes(largest),
      "restart lost accepted settings",
    );
    await failpoint("before:db-start", "kill-docker");
    await apply();
    await healthy();
    assert(!(await point()).armed, "Docker crash never fired");
    return "a power loss between containers and a Docker crash before start";
  },

  async "8-lost-client"() {
    await reset();
    const held = await lease("a");
    const request = { ref, key: "accepted", spec: defaults };
    await failpoint("before:db-initialized", "pause");
    const first = api.call<DatabaseChange>("POST", "/databases/apply", request);
    await pausedAt("before:db-initialized");
    try {
      await api.call("POST", "/lease/release", held);
      api.leases.delete("a");
      await refused(
        api.call("POST", "/lease", { stack: ref.stack, stage: ref.stage }, { retry: false }),
        /still finishing/,
      );
    } finally {
      await resume();
    }
    await first;
    await lease("a");
    await apply({ memory: `${defaultMB}m`, engine, version }, request.key);
    const id = (await current()).id;
    assert(
      (await sql("SELECT * FROM database_changes WHERE key='accepted' AND done=1")).length === 1,
      "request was recorded twice",
    );
    const deletion = { confirm: ref.name, id };
    await keep();
    await change("delete", deletion, "erase");
    await apply({ ...defaults, memory: `${minimum}m` });
    const replacement = (await current()).id;
    assert(replacement !== id, "the erased database identity was reused");
    await change("delete", deletion, "erase");
    assert((await current()).id === replacement, "a repeated deletion erased a different database");
    return "stage locked until settlement, replay safe across deletion and re-creation";
  },
});

async function waitFor(check: () => Promise<unknown>, ms = 30_000) {
  for (const until = Date.now() + ms; ; await sleep(500)) {
    const result = await check().then(
      (r) => r !== false,
      () => false,
    );
    if (result) return;
    assert(Date.now() < until, "it never happened");
  }
}

async function healthy() {
  for (const until = Date.now() + 60_000; ; await sleep(250)) {
    try {
      assert((await ask("a.test")).version === "survivor", "app did not recover");
      assert((await ask("b.test")).version === "other", "other app did not recover");
      await violet();
      return;
    } catch (e) {
      if (Date.now() > until) throw e;
    }
  }
}

async function matrix() {
  await provision();
  success(await release("a", await settings("survivor")));
  success(await release("b", await spec("b", "other", { volume: false })));
  await insert();
  const scratch = { ...ref, name: "scratch" };
  const create = () => change("apply", { spec: defaults }, undefined, scratch);
  const stop = () => change("keep", {}, undefined, scratch);

  const drop = async () => {
    const { id } = (await inventory()).find((r) => r.name === scratch.name)!;
    await change("delete", { id, confirm: scratch.name }, undefined, scratch);
    assert(!(await inventory()).some((r) => r.id === id), "deletion was not finished");
  };

  let memory = larger;

  const restart = () => {
    memory = memory === larger ? largest : larger;
    return apply({ ...defaults, memory });
  };

  let cases = 0;
  for (const victim of (process.env.DB_VICTIMS ?? "kill-hostd").split(",")) {
    for (const [run, steps] of [
      [
        restart,
        ["accept", "volume", "image", "network", "replace", "create", "retire", "start", "ready", "password", "finish"],
      ],
      [
        create,
        ["volume", "network", "prepare", "login", "initialized", "pin", "owner", "bootstrap", "publish", "unpin"],
      ],
      [stop, ["stop"]],
      [drop, ["drop-network", "drop-volume"]],
    ] as const) {
      if (
        process.env.DB_GROUP &&
        process.env.DB_GROUP !== (run === restart ? "restart" : run === create ? "create" : "remove")
      )
        continue;
      for (const step of steps)
        for (const when of ["before", "after"]) {
          const at = `${when}:db-${step}`;
          if (run === stop || run === drop) await create();
          if (run === drop) await stop();
          const pid = () => vm("systemctl show avps-hostd -p MainPID --value");
          const before = await pid();
          await failpoint(at, victim);
          try {
            await run();
            await settled();
            assert(!(await point()).armed, "step never reached");
            if (victim === "kill-hostd") assert(before !== (await pid()), "hostd never died");
            await healthy();
            const scratchDb = (await inventory()).find((r) => r.name === scratch.name);
            if (run === create)
              assert(scratchDb?.state === "active" && !scratchDb.error, "initialization was not finished");
            if (run === stop) assert(scratchDb?.state === "kept", "database was not kept");
            if (run === restart) {
              const server = name((await current()).id);
              assert(
                (await vm(`docker inspect -f '{{.HostConfig.Memory}}' ${server}`)) === bytes(memory),
                "wrong settings after restart",
              );
            }
            if (run === create) await stop();
            if (run === stop || run === create) await drop();
          } catch (e) {
            await failpoint();
            throw new Error(`${victim} ${at}: ${(e as Error).message}`);
          }
          cases++;
          console.log("  ok", victim, at);
        }
    }
  }
  assert(cases, "no crash cases selected");
  return { cases };
}

async function confirmDelete(args: string[], answer: string) {
  let text = "";
  const p = Bun.spawn(args, {
    terminal: {
      data: (_, data) => {
        text += new TextDecoder().decode(data);
      },
    },
  });
  try {
    for (let i = 0; !text.includes("Type notes to delete it"); i++) {
      assert(i < 200, "delete did not ask for the name");
      await sleep(50);
    }
    p.terminal!.write(answer + "\r");
    return await Promise.race([
      p.exited,
      sleep(15_000).then(() => {
        throw new Error("delete did not end");
      }),
    ]);
  } finally {
    p.kill();
    p.terminal!.close();
  }
}

/** Large values and many prepared statements, on every connection. At the smallest memory they may be refused, but nothing may stop. */
async function values(server: string) {
  const app = appID("T/a/a");

  const run = (code: string) =>
    vm(
      `timeout 60 docker exec -i ${app} bun -`,
      `import { SQL } from "bun"; const out = {};
    const blob = (mb) => "INSERT INTO blobs(b) VALUES (x'" + "ab".repeat(mb << 20) + "')";
    const each = (n, f) => Promise.all(Array.from({ length: n }, async () => {
      const c = new SQL(process.env.DATABASE_URL, { max: 1 });
      try { await f(c); out.ok = (out.ok ?? 0) + 1; } catch (e) { out.refused = (out.refused ?? 0) + 1; }
      await c.close().catch(() => {});
    }));
    ${code}; console.log(JSON.stringify(out)); process.exit(0);`,
    );

  for (const mb of new Set<number>([defaultMB, minimum])) {
    if (mb !== defaultMB) await apply({ ...defaults, memory: `${mb}m` });
    await query("CREATE TABLE IF NOT EXISTS blobs (id INT AUTO_INCREMENT PRIMARY KEY, b LONGBLOB)");
    for (const [what, code] of Object.entries({
      "one of 10 MB": "await each(1, (c) => c.unsafe(blob(10)))",
      "20 of 1 MB": "await each(20, (c) => c.unsafe(blob(1)))",
      "300 statements each":
        'await each(20, async (c) => { for (let k = 0; k < 300; k++) await c.unsafe("SELECT id, " + k + " FROM blobs WHERE id = ? AND id > ? LIMIT 3", [k, k]); })',
    })) {
      await vm(`docker restart ${server} >/dev/null`);
      await waitFor(violet, 60_000);
      const started = await vm(`docker inspect -f '{{.State.StartedAt}}' ${server}`);
      const out = await run(code).catch((e: Error) => e.message);
      await sleep(500);
      console.log(`  ${mb}m, ${what}: ${out}`);
      assert(
        (await vm(`docker inspect -f '{{.State.StartedAt}}' ${server}`)) === started,
        `${mb}m, ${what}: the database stopped: ${out}`,
      );
      if (mb === defaultMB) assert(!out.includes("refused") && out.includes("ok"), `${mb}m, ${what}: ${out}`);
    }
  }
  await violet();
}

async function assertPrivate(server: string, app: string) {
  // Do the comparison inside the VM. Even the test process on the laptop must not see the password.
  const result = await vm(
    "/opt/avps/bun-* -",
    `
    import { Database } from "bun:sqlite";
    const db = new Database("/var/lib/avps/hostd.sqlite", { readonly: true });
    const {password} = db.query("SELECT password FROM databases WHERE name='notes'").get();
    if (password.length !== 64) process.exit(1);
    const run = (...args) => {
      const r = Bun.spawnSync(args);
      if (r.exitCode) process.exit(1);
      return r.stdout.toString() + r.stderr.toString();
    };
    const id = run("docker", "ps", "-q", "--filter", "label=avps.app=${app}").trim();
    if (!run("docker","inspect",id).includes(password)) process.exit(1);
    const places = [
      ...["state","outputs","ops","database_changes"].map(t => JSON.stringify(db.query("SELECT * FROM " + t).all())),
      run("docker","inspect","${server}"), run("docker","inspect","-f","{{json .Config.Labels}}",id),
      run("docker","logs","${server}"), run("docker","logs",id), run("ps","-eo","args"), run("sh","-c","cat /root/seen 2>/dev/null || true"),
      run("journalctl","-u","avps-hostd","-u","docker","--no-pager","-n","300"),
    ];
    console.log(places.findIndex(x=>x.includes(password)));
  `,
  );
  assert(result === "-1", `database login leaked at index ${result}`);
}

async function firstLogin() {
  await reset();
  await lease("a");
  await failpoint("before:db-login", "pause");
  const work = apply();
  await waitFor(async () => (await point()).at === "before:db-login", 90_000);
  const server = name((await current()).id);
  try {
    assert(
      (await vm(`docker inspect -f '{{.HostConfig.NetworkMode}}' ${server}-init`)) === "none",
      "first login has a network",
    );
    assert((await admin(`${server}-init`, "SELECT @@skip_networking;")) === "1", "temporary server has a TCP listener");
    await failpoint("before:db-password", "pause");
  } finally {
    await resume();
  }
  await pausedAt("before:db-password");
  try {
    assert(
      (await admin(server, "SELECT COUNT(*) FROM mysql.user WHERE User='' OR (User='root' AND Host!='localhost');")) ===
        "0",
      "anonymous or remote root login",
    );
    await refused(
      vm(
        `docker exec -u mysql ${server} ${engine} --no-defaults --socket=/tmp/avps.sock -uroot --skip-password -e 'SELECT 1'`,
      ),
      /Access denied/,
    );
    for (const user of ["root", "app"]) {
      await refused(
        vm(
          `docker exec ${server} ${engine} --no-defaults --host=127.0.0.1 --protocol=tcp -u${user} --skip-password -e 'SELECT 1'`,
        ),
        /Access denied/,
      );
    }
    // Prove the final password works before hostd can change it. Nothing secret crosses SSH.
    const login = await vm(
      "/opt/avps/bun-* -",
      `
      import { Database } from "bun:sqlite";
      const { password } = new Database("/var/lib/avps/hostd.sqlite", { readonly: true }).query("SELECT password FROM databases").get();
      const p = Bun.spawn(["docker", "exec", "-i", "${server}", "${engine}", "--no-defaults", "--host=127.0.0.1", "--protocol=tcp", "-uapp", "-p", "-N", "-B", "app", "-e", "SELECT 1"],
        { stdin: new Blob([password+"\\n"]), stdout: "pipe", stderr: "ignore" });
      if (!await p.exited) console.log((await new Response(p.stdout).text()).trim());
    `,
    );
    assert(login === "1", "the final app login was not ready at first listen");
  } finally {
    await resume();
  }
  await work;
  success(await release("a", await settings("reader")));
  await insert();
  await vm(`docker restart ${server}`);
  await waitFor(violet); // Cold authentication cache, with no admin check in between.
  await admin(server, "DROP USER 'app'@'%';");
  await refused(api.call("POST", "/databases/compare", { ref, spec: defaults }), /login is missing/);
  await refused(apply(), /login app still exists/);
  assert(
    (await admin(server, "SELECT COUNT(*) FROM mysql.user WHERE User='app';")) === "0",
    "hostd recreated a missing login",
  );
  return "local root, final password on first listen, cold client and missing login";
}

async function firstPowerLoss() {
  for (const at of ["after:db-bootstrap", "after:db-login", "before:db-initialized"]) {
    await reset();
    await lease("a");
    const boot = await vm("cat /proc/sys/kernel/random/boot_id");
    await failpoint(at, "power-loss");
    await apply();
    assert((await vm("cat /proc/sys/kernel/random/boot_id")) !== boot, `no power loss ${at}`);
    success(await release("a", await settings("reader")));
    await insert();
    await violet();
  }
  return "power loss during first setup, after login and before recording completion";
}

// PG_UPGRADE_FROM points at a hostd bundle built on main, before the new engines were added.
async function upgrade() {
  await reset();
  await vm(
    "systemctl stop avps-hostd && rm -f /var/lib/avps/hostd.sqlite* && cat >/opt/avps/hostd.js && systemctl start avps-hostd",
    await Bun.file(process.env.PG_UPGRADE_FROM!).text(),
  );
  await settled();
  const server = await provision({ version: previous.postgres.number });
  const mysql = { ref: { ...ref, name: "new" }, spec: { engine: "mysql", version: previous.mysql.version } };
  await refused(api.call("POST", "/databases/compare", mysql), /unsupported database engine/);
  success(await release("a", await settings("reader")));
  await insert();

  const snapshot = async () =>
    JSON.stringify([
      await sql("SELECT image FROM databases"),
      await vm(`docker inspect -f '{{.Id}} {{.State.StartedAt}} {{json .Config}} {{json .HostConfig}}' ${server}`),
    ]);

  const before = await snapshot();
  const result = await command("init", "--yes", ...(MODE === "host" ? ["--host-caddy"] : []));
  assert(!result.code, `init failed: ${result.text.slice(-400)}`);
  await settled();
  await api.call("POST", "/databases/compare", mysql);
  const plan = await api.call<DatabaseComparison>("POST", "/databases/compare", { ref, spec: defaults, known: true });
  assert(plan.same && !plan.restart, "hostd upgrade changed the Postgres plan");
  await apply({ engine: "postgres", version: previous.postgres.version });
  assert((await snapshot()) === before, "the image, labels, container settings, identity or start time changed");
  await violet();
  return "an existing Postgres deployment survived init and redeploy unchanged";
}
