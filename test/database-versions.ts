// Inside test/with-vm.sh, after prepare.sh. DB_ENGINE and DB_VERSION select the image for case 1.
import type { DatabaseComparison } from "../src/protocol.ts";
import { older, previous, series, tested } from "../src/hostd/engines/versions.ts";
import { Cli, ok } from "./cli.ts";
import {
  admin,
  apply,
  appID,
  current,
  insert,
  inventory,
  keep,
  name,
  provision,
  query,
  ref,
  refused,
  settings,
  success,
  violet,
} from "./database-lib.ts";
import { data, defaults, engine, larger, minimum, pg, version } from "./database-settings.ts";
import {
  api,
  ask,
  assert,
  cli,
  failpoint,
  image,
  lease,
  MODE,
  pausedAt,
  point,
  release,
  reset,
  resume,
  run,
  settled,
  sleep,
  spec,
  sql,
  suite,
  target,
  vm,
} from "./lib.ts";

const old = previous[engine];
const earlyMysql = engine === "mysql" && version.startsWith("8.0.");

const from =
  process.env.DB_FROM ?? (earlyMysql ? "8.0.29" : { postgres: "18.6", mysql: "9.7.2", mariadb: "12.3.3" }[engine]);

const compare = (version: unknown) =>
  api.call<DatabaseComparison>("POST", "/databases/compare", { ref, spec: { engine, version } });

const snapshot = (server: string) =>
  vm(`docker inspect -f '{{.Id}} {{.State.StartedAt}} {{json .Config}} {{json .HostConfig}}' ${server}`);

const IMAGE = await image("versions-cli");

const project = (op: string, version: unknown, memory?: string) =>
  new Cli("versions", [op, "--stage", "prod", ...(op === "plan" ? [] : ["--yes"])], {
    folder: `${import.meta.dir}/database-stack`,
    env: { IMAGE, DB_ENGINE: engine, DB_INPUT: JSON.stringify(version), ...(memory ? { MEMORY: memory } : {}) },
  });

async function running(expected: string) {
  const full = await query(pg ? "SELECT current_setting('server_version') AS value" : "SELECT VERSION() AS value");
  // MySQL image rebuilds can add a fourth component to the tag.
  const actual = full.match(pg ? /^\d+\.\d+/ : /^\d+\.\d+\.\d+/)?.[0];
  assert(actual === expected.split(".").slice(0, 3).join("."), `wanted ${expected}, got ${full}`);
  const row = await current();
  assert(row.version === expected && !row.error, `wrong inventory: ${row.version} ${row.error}`);
  const image = await vm(`docker inspect -f '{{.Config.Image}}' ${name(row.id)}`);
  assert(row.image === image && /^\w+@sha256:[a-f0-9]{64}$/.test(image), "status differs from the running image");
  await violet();
  return image;
}

async function start() {
  await reset();
  await lease("a");
  const pid = () => vm("systemctl show avps-hostd -p MainPID --value");
  const firstPid = await pid();
  await failpoint("after:db-bootstrap", "kill-hostd");
  await apply();
  assert(!(await point()).armed && (await pid()) !== firstPid, "the crash did not fire");
  success(await release("a", await settings("reader")));
  await insert();
  const pin = await running(version);
  const server = name((await current()).id);
  const before = await snapshot(server);
  await apply({ ...defaults, memory: larger });
  assert((await snapshot(server)) !== before, "the memory change did not replace the container");
  assert((await running(version)) === pin, "restarted on another digest");
  for (const command of [
    cli("status"),
    run([
      "bun",
      "bin/alchemy-vps.ts",
      "db",
      "list",
      target.destination,
      "-i",
      target.identityFile,
      "--known-hosts",
      target.knownHostsFile,
    ]),
  ]) {
    const { code, text } = await command;
    assert(!code && text.includes(`${engine} ${version}`) && text.includes(pin), "CLI omitted version or digest");
  }
  return { version, pin };
}

async function refusals() {
  await reset();
  const major = series(engine, version);
  const invalid = [
    null,
    {},
    18.1,
    [version],
    major,
    "99.1.1",
    "latest",
    "",
    version + "-alpine",
    "my/image:" + version,
    "0" + version,
    version + "\n",
    version + " ",
    version + "?x",
    version + "@sha256:" + "a".repeat(64),
    version + "/../1",
    version + ".0.1",
  ];
  for (const bad of invalid) await refused(compare(bad), /Supported major versions/);
  const plan = project("plan", "latest");
  assert((await plan.exit()) !== 0 && plan.text.includes(major), "Alchemy planned an invalid version");
  const future = `${major}.999`;
  assert(!(await compare(future)).active, "a plan created a database");
  // Left in Alchemy's state by a first deploy that was interrupted before hostd was updated.
  const never = await compare(old.number);
  assert(
    !never.active && !never.same && never.warning?.includes(old.version),
    "an old number without a database blocks the stage",
  );
  await lease("a");
  await refused(apply({ engine, version: old.number }), /Supported major versions/);
  if (engine === "mysql") {
    await refused(compare("8.0.4"), /first stable/);
    const warning = await ok(project("plan", tested.mysql[0]!));
    assert(warning.text.includes("no longer receives security updates"), "no MySQL 8.0 warning");
  }
  const server = await provision();
  const first = await snapshot(server);
  const other = tested[engine].find((v) => series(engine, v) !== major)!;
  await refused(compare(other), /migration/);
  await refused(apply({ engine, version: other }), /migration/);
  await refused(apply({ engine, version: future }), /no official image/);
  assert((await snapshot(server)) === first && (await compare(version)).same, "a refusal changed the server");
  return { invalid: invalid.length, other, future };
}

// Use a hostd from main, with its own migrations and the original numeric projects.
async function upgrade(memory?: string) {
  const bundle = await Bun.file(process.env.DB_UPGRADE_FROM!).text();
  await reset();
  await vm(
    "systemctl stop avps-hostd && rm -f /var/lib/avps/hostd.sqlite* && cat >/opt/avps/hostd.js && systemctl start avps-hostd",
    bundle,
  );
  await settled();
  await ok(project("deploy", old.number, memory));
  const app = "Notes/prod/api";
  await insert(app);
  const server = name((await inventory())[0]!.id);
  const before = await snapshot(server);
  const saved = () =>
    sql("SELECT spec,image FROM databases").then(([row]) => ({ ...JSON.parse(row.spec), image: row.image }));
  const original = await saved();
  assert(original.version === old.number && original.image === old.image, "wrong old hostd");
  const result = await cli("init", "--yes", ...(MODE === "host" ? ["--host-caddy"] : []));
  assert(!result.code, result.text.slice(-400));
  await settled();
  assert(
    JSON.stringify(await saved()) === JSON.stringify({ ...original, version: old.version }),
    "old settings did not migrate",
  );
  for (const input of [old.number, old.version]) {
    const plan = await ok(project("plan", input, memory));
    assert(/no changes/i.test(plan.text) && !/will restart/.test(plan.text), plan.text.slice(-500));
    if (input === old.number) assert(plan.text.includes(old.version), "no advice for a numeric project");
    if (memory) assert(plan.text.includes(`${minimum}m`), "no warning for the old limit");
    await ok(project("deploy", input, memory));
    assert((await snapshot(server)) === before, "init or redeploy replaced or restarted an existing database");
    await violet(app);
  }
  if (memory) {
    await ok(project("deploy", old.version));
    await violet(app);
    assert((await snapshot(server)) !== before, "raising the old limit did not take effect");
    // A change that did not get to the files yet leaves those settings open, also written the old way.
    const [row] = await sql("SELECT * FROM databases");
    const small = JSON.stringify({ spec: JSON.stringify({ ...JSON.parse(row.spec), memory }), image: old.image });
    await sql(`UPDATE databases SET opened='${small}'`);
    for (const input of [old.number, old.version]) await ok(project("plan", input, memory));
    await sql(`UPDATE databases SET opened='${row.opened}'`);
    const back = project("plan", old.version, memory);
    assert((await back.exit()) !== 0 && back.text.includes(`${minimum}m`), "the old limit could be set again");
  }
  return `${old.number} to ${old.version} without restarting`;
}

async function dump() {
  const server = await provision();
  success(await release("a", await settings("reader")));
  await insert();
  const client = pg
    ? "pg_dump --no-owner --no-acl -t notes app"
    : `${engine === "mysql" ? "mysqldump --no-tablespaces --set-gtid-purged=OFF" : "mariadb-dump"} --socket=/tmp/avps.sock app notes`;
  const dump = await vm(`docker exec -u ${pg ? "postgres" : "root"} ${server} ${client}`);
  await query("DROP TABLE notes");
  const docs = await Bun.file(`${import.meta.dir}/../docs/databases.md`).text();
  const part = docs.split("## Loading a dump")[1]!.split("## What stays")[0]!;
  const commands = Array.from(part.matchAll(/ssh -T root@example.com '([^']+)' < dump.sql/g));
  assert(commands.length === 3, "missing dump commands");
  const script = commands[pg ? 0 : engine === "mysql" ? 1 : 2]![1]!;
  const app = await vm("docker ps -q --filter label=avps.app=T/a/a");
  // vm supplies the privileged SSH session and stdin. Only the two Docker names differ from the manual.
  await vm(
    script.replace(/\bAPP\b/g, app).replace(/\bDB\b/g, server),
    dump + `\nCREATE TABLE ${pg ? "public." : ""}who AS SELECT CURRENT_USER AS value;\n`,
  );
  assert((await query("SELECT value FROM who")) === (pg ? "app" : "app@%"), "dump used a privileged login");
  await violet();
  if (!pg) {
    // Written by the owner of the old database, who does not exist here.
    await query("DROP TABLE notes");
    await admin(
      server,
      `CREATE USER gone@'%'; GRANT ALL ON app.* TO gone@'%'; USE app; CREATE TABLE notes (value text); INSERT INTO notes VALUES ('violet'), ('DEFINER=\`a\`@\`b\`');
      CREATE DEFINER=gone@'%' VIEW seen AS SELECT value FROM notes; CREATE DEFINER=gone@'%' TRIGGER t BEFORE INSERT ON notes FOR EACH ROW SET NEW.value=CONCAT(NEW.value,'!');`,
    );
    const plain = await vm(`docker exec -u root ${server} ${client.replace(/ notes$/, "")}`);
    await admin(server, "DROP DATABASE app; CREATE DATABASE app CHARACTER SET utf8mb4; DROP USER gone@'%';");
    const filter = part.match(/^LC_ALL=C sed .*(?= dump.sql)/m)![0];
    const clean = await vm(filter, plain + "\n");
    await vm(script.replace(/\bAPP\b/g, app).replace(/\bDB\b/g, server), clean + "\n");
    await query("INSERT INTO notes VALUES ('new')");
    assert(
      (await query("SELECT GROUP_CONCAT(value ORDER BY value) AS value FROM seen")) === "DEFINER=`a`@`b`,new!,violet",
      "the view, trigger or text did not survive",
    );
  }
  if (pg)
    assert(
      (await query("SELECT tableowner AS value FROM pg_tables WHERE tablename='notes'")) === "app",
      "wrong table owner",
    );
  return "loaded the dump through the documented SSH command";
}

// Deliberately open a disposable, clean copy with the old binaries. Never start them on the actual volume.
async function reopen(server: string, image: string, args: string) {
  const probe = "version-probe";
  const mount = pg ? "/var/lib/postgresql" : "/var/lib/mysql";
  const sql = pg ? "psql -XAtq -d app" : `${engine} --no-defaults --socket=/tmp/avps.sock -N -B app`;
  const login = pg ? "postgres" : "root";
  try {
    await vm(
      `set -eu
      mapfile -t args
      docker stop -t 60 ${server}
      mkdir -m 700 /root/older-files
      cp -a /var/lib/docker/volumes/${server}-data/_data/. /root/older-files/
      docker start ${server}
      docker run -d --network none --name ${probe} --pull never --user $(docker inspect -f '{{.Config.User}}' ${server}) \\
        --entrypoint $(docker inspect -f '{{.Path}}' ${server}) -v /root/older-files:${mount} ${image} "\${args[@]}"`,
      args + "\n",
    );
    for (let i = 0; i < 80; i++) {
      const row = await vm(`docker exec -i -u ${login} ${probe} ${sql}`, "SELECT value FROM notes;").catch(() => "");
      if (row === "after") return true;
      if ((await vm(`docker inspect -f '{{.State.Running}}' ${probe}`)) === "false") break;
      await sleep(250);
    }
    const logs = await vm(`docker logs ${probe} 2>&1`);
    if (earlyMysql && /downgrade is not supported|cannot boot server version 800/i.test(logs)) return false;
    throw new Error("old server could not read the upgraded copy");
  } finally {
    await vm(`docker rm -f ${probe} >/dev/null; rm -rf /root/older-files`);
  }
}

async function newer() {
  assert(version === old.version || earlyMysql, "use the default DB_VERSION for a minor upgrade");
  const server = await provision({ engine, version: from });
  success(await release("a", await settings("reader")));
  success(await release("b", await spec("b", "other", { volume: false })));
  await insert();
  const original = await running(from);
  const args = await vm(`docker inspect -f '{{range .Config.Cmd}}{{println .}}{{end}}' ${server}`);
  const before = await snapshot(server);
  const plan = await compare(version);
  assert(
    !plan.same && plan.restart && before === (await snapshot(server)),
    "the upgrade plan changed the database or missed the restart",
  );
  await apply();
  if (engine === "mysql" && older(version, "8.0.16")) {
    const marker = await vm(`cat /var/lib/docker/volumes/${server}-data/_data/data/mysql_upgrade_info`);
    assert(marker.trim() === version, "mysql_upgrade did not run");
  }
  assert((await running(version)) !== original && before !== (await snapshot(server)), "the server did not upgrade");
  await refused(compare(from), /older minor/);
  await refused(apply({ engine, version: from }), /older minor/);
  assert((await compare(version)).same, "minor upgrade did not settle");
  await query("UPDATE notes SET value='after'");
  if (engine === "mariadb") {
    // The optional check from the manual.
    const docs = await Bun.file(`${import.meta.dir}/../docs/databases.md`).text();
    const command = docs.match(/`docker exec (-u root) DB (mariadb-upgrade [^`]+)`/)!;
    const report = await vm(`docker exec ${command[1]} ${server} ${command[2]} 2>&1`);
    assert(/^OK$/m.test(report) && (await compare(version)).same, "mariadb-upgrade failed: " + report.slice(-300));
  }
  const readable = await reopen(server, original, args);
  assert(readable !== earlyMysql, "unexpected downgrade result");
  assert((await ask("b.test")).version === "other", "the other app was disturbed");
  return { from, version, oldReadNewRowOnCopy: readable };
}

// Only the Hub metadata response is a fixture. Docker still pulls a real index and opens real files.
async function tag() {
  await reset();
  await vm(
    `set -eu
    cp /opt/avps/hostd.js /opt/avps/real.js
    { cat; cat /opt/avps/real.js; } >/opt/avps/hostd.js
    : >/var/lib/avps/lookups
    systemctl restart avps-hostd`,
    `
    import { appendFileSync as recordLookup } from "node:fs";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (!String(url).startsWith("https://hub.docker.com/")) return originalFetch(url, opts);
      recordLookup("/var/lib/avps/lookups", "x");
      const tag = await Bun.file("/var/lib/avps/tag").json();
      if (!tag) throw new Error("offline");
      await Bun.sleep(200); // Let a duplicate request arrive while hostd is still resolving.
      return Response.json(tag);
    };
  `,
  );
  const lookups = () => vm("cat /var/lib/avps/lookups");

  const reply = (digest?: string, os = "linux") =>
    vm(
      "cat >/var/lib/avps/tag",
      JSON.stringify(
        digest
          ? {
              media_type: "application/vnd.oci.image.index.v1+json",
              digest,
              images: ["amd64", "arm64"].map((architecture) => ({ architecture, os })),
            }
          : null,
      ),
    );

  try {
    await settled();
    await lease("a");
    await reply();
    assert(!(await compare(version)).active && !(await lookups()), "planning contacted the registry");
    await refused(apply(), /look up/);
    const digest = old.image.split("@")[1]!;
    await reply(digest, "windows");
    await refused(apply(), /no build/);
    await reply(digest + "/latest");
    await refused(apply(), /multi-platform/);
    assert(!(await inventory()).length, "accepted an unusable image");
    await reply(digest);
    const count = (await lookups()).length;
    await failpoint("after:db-accept", "pause");
    const request = { key: "image", ref, spec: defaults };
    const send = () => api.call("POST", "/databases/apply", request, { retry: false }).catch(() => undefined);
    const clients = Promise.all([send(), send()]);
    await pausedAt("after:db-accept");
    const [saved] = await sql("SELECT image,volume_ready FROM databases");
    assert(saved.image === old.image && !saved.volume_ready, "Docker changed before the pin was saved");
    await reply("sha256:" + "0".repeat(64));
    await vm("kill -KILL $(systemctl show avps-hostd -p MainPID --value)");
    await clients;
    await settled();
    await apply(defaults, request.key);
    success(await release("a", await settings("reader")));
    await insert();
    await reply();
    await apply({ ...defaults, memory: larger });
    await apply(defaults, request.key);
    assert((await running(version)) === old.image, "changed pin");
    assert((await lookups()).length === count + 1, "looked up a pinned version again");
    const future = series(engine, version) + ".999";
    const server = name((await current()).id);
    const before = await snapshot(server);
    await refused(apply({ engine, version: future }), /look up/);
    assert(before === (await snapshot(server)), "offline registry stopped the database");
    return "one lookup despite a concurrent retry, crash, moved tag, lost client, replay and memory change";
  } finally {
    await vm(
      "mv /opt/avps/real.js /opt/avps/hostd.js && rm -f /var/lib/avps/tag /var/lib/avps/lookups && systemctl restart avps-hostd",
    );
    await settled();
  }
}

async function crashes() {
  assert(version === old.version, "use the default DB_VERSION for a minor upgrade");
  const steps = [
    "accept",
    "image",
    "volume",
    "network",
    "pin",
    "replace",
    "stopping",
    "settle",
    "create",
    "retire",
    "start",
    "ready",
    "password",
    "unpin",
    "finish",
  ];
  const wanted = process.env.DB_STEPS?.split(",") ?? steps;
  const victim = process.env.DB_VICTIM ?? "kill-hostd";

  const identity = () =>
    vm(
      victim === "power-loss" ? "cat /proc/sys/kernel/random/boot_id" : "systemctl show avps-hostd -p MainPID --value",
    );

  let cases = 0;
  for (const step of wanted)
    for (const when of ["before", "after"]) {
      assert(steps.includes(step), "unknown step");
      if (process.env.DB_WHEN && process.env.DB_WHEN !== when) continue;
      const at = `${when}:db-${step}`;
      await provision({ engine, version: from });
      success(await release("a", await settings("reader")));
      success(await release("b", await spec("b", "other", { volume: false })));
      await insert();
      const before = await identity();
      await failpoint(at, victim);
      try {
        await apply(defaults, "raise");
        await settled();
        assert(!(await point()).armed && (await identity()) !== before, "the crash did not fire");
        await running(version);
        assert((await ask("b.test")).version === "other", "the other app failed");
        assert(
          (await sql("SELECT * FROM database_changes WHERE key='raise' AND done=1")).length === 1,
          "wrong request",
        );
      } catch (e) {
        await failpoint();
        throw new Error(`${victim} ${at}: ${(e as Error).message}`);
      }
      console.log("  ok", victim, at);
      cases++;
    }
  assert(cases, "no crash tests selected");
  return { cases };
}

async function planChange() {
  await reset();
  await ok(project("deploy", from));
  const app = "Notes/prod/api";
  await insert(app);
  const server = name((await inventory())[0]!.id);
  const before = await snapshot(server);
  const plan = await ok(project("plan", version));
  assert(
    /will restart/.test(plan.text) && /1 to update/.test(plan.text) && plan.text.includes(version),
    plan.text.slice(-600),
  );
  assert(before === (await snapshot(server)), "a plan changed Docker");
  await ok(project("deploy", version));
  await violet(app);
  assert(
    before !== (await snapshot(server)) && (await sql("SELECT * FROM ops")).length === 1,
    "wrong container replaced",
  );
  const back = project("plan", from);
  assert((await back.exit()) !== 0 && back.text.includes("older minor"), "Alchemy accepted a downgrade");
  return "restart planned, only the database changed, downgrade refused";
}

async function unhealthy() {
  const server = await provision({ engine, version: from });
  success(await release("a", await settings("reader")));
  await insert();
  const original = await running(from);
  await failpoint("before:db-password", "pause");
  const work = apply();
  await pausedAt("before:db-password");
  try {
    await vm(`docker rm -f ${server}`);
  } finally {
    await resume();
  }
  await refused(work, /fix the cause and retry .*restore a backup/);
  const target = await current();
  assert(target.image !== original && target.version === version && target.error, "forgot a failed upgrade");
  await refused(apply({ engine, version: from }), /older minor/);
  await apply();
  assert((await running(version)) === target.image, "retried with another digest");
  return "lost the new container before readiness and recovered forward";
}

// An app keeps writing while the machine loses power just before the old server is asked to stop.
async function unclean() {
  for (const at of ["after:db-stopping", "before:db-repair", "after:db-repair"]) {
    const server = await provision({ engine, version: from });
    success(await release("a", await settings("reader")));
    await insert();
    await query("CREATE TABLE more AS SELECT value FROM notes");
    await vm(`docker exec -d ${appID("T/a/a")} bun -e '
      const { SQL } = require("bun"); const c = new SQL(process.env.DATABASE_URL, { max: 4 });
      for (;;) await Promise.all([1,2,3,4].map(() => c.unsafe("INSERT INTO more SELECT REPEAT(MD5(${pg ? "RANDOM()::text" : "RAND()"}), 2000)").catch(() => Bun.sleep(50))));'`);
    await sleep(3000);
    // Without a second crash the repair would find a server that stopped as it should.
    if (at !== "after:db-stopping")
      await vm(`docker update --restart no ${server} >/dev/null && docker kill ${server} >/dev/null`);
    const since = await vm("date +%s");
    await failpoint(at, "power-loss");
    await apply(defaults, "raise");
    await settled();
    assert(!(await point()).armed, `${at}: the crash did not fire`);
    await running(version);
    const logs = await vm(`journalctl -u avps-hostd --since @${since} -o cat | grep -c 'did not stop cleanly' || true`);
    assert(Number(logs) > 0, `${at}: the old version did not repair its files`);
    console.log("  ok", at);
  }
  return "the old version closed its files first";
}

const block = (how: "I" | "D") =>
  vm(`for t in iptables ip6tables; do $t -${how} OUTPUT -p tcp --dport 443 -j REJECT; done`);

// The change is accepted, but its image cannot be downloaded.
async function withoutDownload(run: (server: string) => Promise<void>) {
  const server = await provision({ engine, version: from });
  success(await release("a", await settings("v1")));
  await insert();
  await vm(`docker image rm $(docker image ls -q ${engine} | sort -u) >/dev/null 2>&1 || true`); // not the one that runs
  await failpoint("after:db-accept", "pause");
  const work = apply();
  await pausedAt("after:db-accept");
  await block("I");
  try {
    await resume();
    await refused(
      work,
      new RegExp(`download.*has not touched the files yet.*or deploy ${from.replaceAll(".", "\\.")} again`),
    );
    await run(server);
  } finally {
    await block("D");
  }
}

const recorded = async (key: string) => {
  for (let i = 0; !(await sql(`SELECT 1 FROM database_changes WHERE key='${key}'`)).length; i++) {
    assert(i < 100, "the request was not accepted");
    await sleep(100);
  }
};

async function waiting() {
  await withoutDownload(async (server) => {
    const original = await vm(`docker inspect -f '{{.Config.Image}}' ${server}`);
    const before = await snapshot(server);
    assert(/download/.test((await current()).error!), "the list does not say why");
    success(await release("a", await settings("v2")));
    await violet();
    assert((await compare(from)).active, "the plan refuses to go back");
    await apply({ engine, version: from });
    assert((await running(from)) === original && (await snapshot(server)) === before, "going back changed the server");
  });
  await apply();
  await running(version);
  await refused(apply({ engine, version: from }), /older minor/);
  return "apps could be released and the way back was open";
}

// Back to the old version just as the download works again, and while a retry already prepares the change.
async function cancelled() {
  let server = "",
    before = "";
  await withoutDownload(async (s) => {
    server = s;
    before = await snapshot(s);
    await failpoint("after:db-image", "pause");
  });
  await pausedAt("after:db-image", 90_000);
  let back = apply({ engine, version: from }, "back");
  await recorded("back");
  await resume();
  await back;
  await running(from);
  assert((await snapshot(server)) === before, "a cancelled change restarted the server");

  // The same during the repair, and then hostd dies. Its helper goes on.
  await withoutDownload(async (s) => {
    server = s;
    await vm(`docker update --restart no ${s} >/dev/null && docker kill ${s} >/dev/null`);
    await failpoint("before:db-repair", "pause");
  });
  await pausedAt("before:db-repair", 90_000);
  back = apply({ engine, version: from }, "back");
  back.catch(() => {});
  await recorded("back");
  const kill = vm(`touch /tmp/watching
    for ((i=0;i<3000;i++)); do [ "$(docker inspect -f '{{.State.Running}}' ${server}-init 2>/dev/null)" = true ] && break; done
    kill -9 $(systemctl show -P MainPID avps-hostd); rm -f /tmp/watching; docker inspect -f '{{.State.Running}}' ${server}-init`);
  await vm("until [ -e /tmp/watching ]; do sleep 0.05; done");
  await resume().catch(() => {});
  assert((await kill) === "true", "the helper did not outlive hostd");
  await settled();
  await back;
  assert(!(await vm(`docker ps -aq --filter name=${server}-init`)), "the helper runs next to the server");
  await running(from);
  return "one server, not restarted without need";
}

// Removed from the stack while the change still waits.
async function keptWaiting() {
  await withoutDownload(async (server) => {
    success(await release("a", await spec("a", "without", { volume: false })));
    await keep();
    assert(
      (await current()).state === "kept" && (await vm(`docker inspect -f '{{.State.Running}}' ${server}`)) === "false",
      "the server still runs",
    );
    await vm("docker system prune -af --volumes >/dev/null");
    await apply({ engine, version: from }); // the helper that keeps the volume keeps this image too
  });
  success(await release("a", await settings("again")));
  await running(from);
  return "stopped, pruned and came back";
}

async function first() {
  await reset();
  await lease("a");
  await vm(`docker image rm -f ${old.image} >/dev/null 2>&1 || true`);
  await failpoint("after:db-accept", "pause");
  const work = apply();
  await pausedAt("after:db-accept");
  await block("I");
  try {
    await resume();
    await refused(work, /download/);
  } finally {
    await block("D");
  }
  const row = await current();
  assert(/download/.test(row.error!) && !/Restore/.test(row.error!), `misleading: ${row.error}`);
  await apply({ engine, version: from }); // nothing was made yet, so any version is fine
  await started(from);
  // From the moment that setup writes files, only the same version may go on.
  await reset();
  await lease("a");
  await failpoint("before:db-bootstrap", "pause");
  const setup = apply({ engine, version: from });
  await pausedAt("before:db-bootstrap");
  await vm("systemctl stop docker.socket docker");
  try {
    await resume();
    await refused(setup, /Check|failed/);
    await refused(compare(version), new RegExp(`finish the first start of ${from.replaceAll(".", "\\.")}`));
  } finally {
    await vm("systemctl start docker");
  }
  await apply({ engine, version: from });
  await started(from);
  if (pg) {
    const path = `/var/lib/docker/volumes/${name((await current()).id)}-data/_data/${data}/PG_VERSION`;
    await vm(`cp -p ${path} /root/PG_VERSION && echo 17 >${path}`);
    try {
      await refused(compare(from), /missing or damaged/);
    } finally {
      await vm(`mv /root/PG_VERSION ${path}`);
    }
  }
  return "a failed download leaves the choice open, a started setup does not";
}

async function started(expected: string) {
  const row = await current();
  assert(row.version === expected && !row.error && row.bytes, `wrong first start: ${row.version} ${row.error}`);
}

await suite(`versions-${engine}-${version}`, {
  "1-first-start": start,
  "2-refusals": refusals,
  ...(process.env.DB_UPGRADE_FROM
    ? {
        "3-main": async () => {
          if (engine !== "mariadb") await upgrade(pg ? "128m" : "384m"); // main allowed this, new projects cannot set it
          return upgrade();
        },
      }
    : {}),
  "4-newer": newer,
  "5-tag": tag,
  "6-dump": dump,
  "7-crashes": crashes,
  "8-plan": planChange,
  "9-unhealthy": unhealthy,
  "10-unclean-stop": unclean,
  "11-waiting": waiting,
  "12-first-download": first,
  "13-cancelled": cancelled,
  "14-kept-waiting": keptWaiting,
});
