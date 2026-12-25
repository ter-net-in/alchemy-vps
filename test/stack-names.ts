// Real Alchemy commands and direct requests from older clients. test/with-vm.sh bash -c 'bash test/prepare.sh 60000 && bun test/stack-names.ts'
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { Connection } from "../src/connection.ts";
import type { HeldLease, StackOwner } from "../src/protocol.ts";
import { Cli, deploy, ok, refused } from "./cli.ts";
import { api, ask, assert, cli, failpoint, point, reset, run, settled, sql, suite, target, vm, WORK } from "./lib.ts";

const where = { stack: "Test", stage: "prod" };
const stagePath = "/state/stacks/Test/stages/prod";
const stageDelete = "/state/stacks/Test?stage=prod";

const owners = () => api.call<StackOwner[]>("GET", "/stacks");

const owner = async (stage = "prod") => (await owners()).find((o) => o.stack === "Test" && o.stage === stage);

const launch = (project: string, version = "one", stage = "prod", env = {}) =>
  deploy(project, version, stage, { PROJECT: project, NO_VOLUME: "1", ...env });

const command = (project: string, ...args: string[]) =>
  new Cli(project, args, { env: { PROJECT: project, NO_VOLUME: "1" } });

const destroy = (project: string) => command(project, "destroy", "--stage", "prod", "--yes");

const snapshot = async () =>
  JSON.stringify(
    await Promise.all(
      ["stack_owners", "state", "outputs", "ops", "apps", "domains", "volumes", "leases"].map((table) =>
        sql(`SELECT * FROM ${table}`),
      ),
    ),
  );

const live = async (version: string, stage = "prod") => {
  const a = await ask(`${stage}.test`);
  assert(a.status === 200 && a.app === "api" && a.version === version, `${stage} did not serve api ${version}`);
};

const client = (project?: string) => {
  const c = new Connection(target, "direct");
  c.project = project;
  return c;
};

async function lock(c: Connection, stage = "prod") {
  const held = await c.call<HeldLease>("POST", "/lease", { stack: "Test", stage });
  c.leases.set(stage, held);
  return held;
}

const send = (c: Connection, method: string, path: string, body?: unknown) =>
  c.fetch(`http://hostd${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });

async function expectStatus(status: number, c: Connection, method: string, path: string, body?: unknown) {
  const r = await send(c, method, path, body);
  assert(r.status === status, `${method} ${path}: expected ${status}, got ${r.status}`);
}

const handOver = (to: string, ...flags: string[]) =>
  cli("stacks", "--stack", "Test", "--stage", "prod", "--to", to, ...flags);

const conflict =
  /Test\/prod belongs to project first since \d{4}-.*set project: "first".*choose another stack or stage.*alchemy-vps stacks/s;

await suite("stack-names", {
  async "1-refuse-before-planning"() {
    await reset();
    await ok(launch("first"));
    const first = (await owner())!;
    assert(
      first?.project === "first" && Number.isFinite(Date.parse(first.since)),
      "first deploy did not register the name",
    );
    await ok(launch("second", "unchanged", "side"));
    const before = await snapshot();
    const listed = await cli("stacks");
    assert(
      listed.code === 0 &&
        listed.text.includes(`Test/prod  first  since ${first.since}`) &&
        listed.text.includes("Test/side  second"),
      listed.text,
    );
    for (const args of [
      ["plan", "--stage", "prod"],
      ["deploy", "--dry-run", "--stage", "prod"],
      ["deploy", "--stage", "prod", "--yes"],
      ["destroy", "--stage", "prod", "--dry-run"],
      ["destroy", "--stage", "prod", "--yes"],
      ["state", "delete", "Test/prod/api"],
      ["state", "delete", "-r", "Test/prod"],
      ["state", "delete", "-r", "Test"],
    ]) {
      const c = command("second", ...args);
      await refused(c, conflict);
      assert(c.text.includes(first.since) && !c.text.includes("planted-secret"), "wrong date or secret in a refusal");
      assert((await snapshot()) === before, `${args.join(" ")} changed the server`);
    }
    await live("one");
    await live("unchanged", "side");
    await ok(launch("first", "two"));
    assert((await owner())?.since === first.since, "an update changed the registration date");
    // Looking at it is fine: a stack may refer to the outputs of another project.
    for (const args of [
      ["state", "list", "-r", "Test/side"],
      ["plan", "--stage", "side"],
    ])
      await ok(command("second", ...args));

    const frontend = (...args: string[]) =>
      new Cli("frontend", args, {
        env: { PROJECT: "frontend", REFERS_TO: "prod" },
        folder: `${import.meta.dir}/stack-ref`,
      });

    const reading = await ok(frontend("deploy", "--stage", "web", "--yes"));
    assert(/prod\.test/.test(reading.text), reading.text);
    assert(
      (await owner())?.project === "first" && !(await sql("SELECT * FROM leases")).length,
      "a reference took the name or a lock",
    );
    return "8 refusals, both sites and all state intact, and a reference from another project works";
  },

  async "2-upgrade-and-read-only"() {
    await reset();
    const env = { NO_OUTPUT: "1" };
    await ok(launch("first", "one", "prod", env));
    // Recreate the previous schema with an existing app and no output. Reopening it must run the named migration.
    await sql("DROP TABLE stack_owners");
    await sql("ALTER TABLE leases DROP COLUMN project");
    await sql("DELETE FROM changes WHERE name='stack-names'");
    await vm("systemctl restart avps-hostd");
    await settled();
    const before = await snapshot();
    for (const args of [
      ["plan", "--stage", "prod"],
      ["deploy", "--dry-run", "--stage", "prod"],
      ["destroy", "--dry-run", "--stage", "prod"],
      ["state", "list", "Test/prod"],
      ["state", "read", "Test/prod/api"],
    ])
      await ok(command("second", ...args));
    assert((await cli("stacks")).text.includes("No stack names"), "reading claimed an old stage");
    assert(before === (await snapshot()), "reading changed something");
    await ok(launch("first", "one", "prod", env));
    assert((await owner())?.project === "first", "an unchanged deploy did not claim the old name");
    assert(
      (await sql("SELECT * FROM ops")).length === 1 && !(await sql("SELECT * FROM outputs")).length,
      "upgrade released again or wrote an output",
    );
    await refused(destroy("second"), conflict);
    await live("one");
    return "old schema, five readers, no-op deploy with no output";
  },

  async "3-destroy-and-kept-data"() {
    await reset();
    await ok(launch("first"));
    await ok(launch("other", "two", "side"));
    await ok(destroy("first"));
    assert(!(await owner()) && (await owner("side"))?.project === "other", "destroy did not free only the empty stage");
    await ok(launch("second", "data", "prod", { NO_VOLUME: "" }));
    const saved = await ask("prod.test", "/rows?id=kept", { method: "POST" });
    assert(saved.status === 201, "test write failed");
    await ok(destroy("second"));
    assert((await owner())?.project === "second", "destroy gave away a kept volume");
    assert(
      (await settled()).volumes.length === 1 && (await ask("prod.test")).app === null,
      "destroy did not leave just the data",
    );
    await refused(launch("first"), /belongs to project second/);
    await ok(launch("second", "back", "prod", { NO_VOLUME: "" }));
    assert((await ask("prod.test", "/rows")).body.includes('"kept"'), "the original project's data was lost");
    await ok(command("other", "state", "delete", "-r", "Test/side"));
    assert((await owner("side"))?.project === "other", "deleting only Alchemy state gave away a live app");
    await live("back");
    await live("two", "side");
    return "name reused after destroy, held for a volume and for an app without state";
  },

  async "4-deliberate-handover"() {
    await reset();
    await ok(launch("first"));
    const seen = (await owner())!;
    const no = await handOver("second");
    assert(
      no.code !== 0 && /Add --yes/.test(no.text) && (await owner())?.project === "first",
      "handed over without approval",
    );
    const c = client("first");
    try {
      const held = await lock(c);
      const busy = await handOver("second", "--yes");
      assert(busy.code !== 0 && /another deploy/.test(busy.text), "handed over during a deploy");
      await c.call("POST", "/lease/release", held);
      const done = await handOver("second", "--yes");
      assert(!done.code && (await owner())?.project === "second" && (await owner())?.since !== seen.since, done.text);
      await expectStatus(409, c, "DELETE", stageDelete);
      await expectStatus(409, c, "POST", "/stacks/transfer", {
        ...where,
        from: "first",
        registration: seen.registration,
        to: "third",
      });
      await expectStatus(409, c, "POST", "/stacks/transfer", {
        ...where,
        from: "second",
        registration: seen.registration,
        to: "third",
      });
      await refused(destroy("first"), /belongs to project second/);
      await live("one");
      await ok(launch("second", "two"));
      await live("two");
      assert(!(await sql("SELECT * FROM leases")).length, "handover left a lock");
    } finally {
      c.close();
    }
    return "confirmed once, kept the app, fenced stale owners";
  },

  async "5-old-and-hostile-clients"() {
    await reset();
    await ok(launch("first"));
    const before = await snapshot();
    const ref = { ...where, app: "api" };
    for (const project of [undefined, "second"]) {
      const c = client(project);
      try {
        await expectStatus(409, c, "POST", "/lease", where);
        for (const tail of ["resources", "resources/api", "output", "replaced-resources"])
          await expectStatus(project ? 200 : 409, c, "GET", `${stagePath}/${tail}`);
        await expectStatus(409, c, "POST", "/apps/compare", { ref });
        await expectStatus(409, c, "DELETE", stageDelete);
        await expectStatus(409, c, "POST", "/apps/delete", { key: "no", ref });
      } finally {
        c.close();
      }
    }
    const c = client("first");
    try {
      for (const bad of [null, 1, [], "", ".", "a\0b", "x".repeat(201)]) {
        await expectStatus(400, c, "POST", "/lease", { ...where, stack: bad });
        await expectStatus(400, c, "POST", "/stacks/claim", { ...where, stage: bad });
        await expectStatus(400, c, "POST", "/stacks/transfer", {
          ...where,
          from: "first",
          registration: (await owner())!.registration,
          to: bad,
        });
      }
      for (const project of ["", "a b", "a,b", "x".repeat(97)]) {
        c.project = project;
        await expectStatus(400, c, "POST", "/lease", where);
      }
      c.project = "first";
      const held = await lock(c);
      for (const changed of [undefined, "second"]) {
        c.project = changed;
        await expectStatus(409, c, "POST", "/apps/delete", { key: "bad", ref });
        await expectStatus(409, c, "DELETE", "/state/stacks/Test");
        await expectStatus(409, c, "POST", "/lease/renew", held);
        await c.call("POST", "/lease/release", held);
        assert((await sql("SELECT * FROM leases")).length === 1, "another project gave the lock back");
      }
      c.project = "first";
      await c.call("POST", "/lease/release", held);
    } finally {
      c.close();
    }
    assert((await snapshot()) === before, "a rejected request changed something");
    await live("one");
    return "old client, malformed names, stolen and mislabelled lease";
  },

  async "6-crash-at-every-step"() {
    await reset();
    await ok(launch("other", "two", "side"));
    const c = client("first");
    let crashes = 0;

    async function crash(at: string, request: () => Promise<Response>) {
      await failpoint(at, "kill-hostd");
      const reply = await request().catch(() => undefined);
      assert(!reply, `${at} did not kill hostd, got ${reply?.status}`);
      await settled();
      assert(!(await point()).armed, `${at} did not fire`);
      await live("two", "side");
      crashes++;
    }

    try {
      for (const edge of ["before", "after"]) {
        const after = edge === "after";
        const held = await lock(c);
        const write = () => send(c, "PUT", `${stagePath}/output`, { public: "value" });
        await crash(`${edge}:write-state`, write);
        const stored = await sql("SELECT * FROM outputs WHERE stage='prod'");
        assert(!!stored.length === after && !!(await owner()) === after, "state and owner did not commit together");
        assert((await write()).ok, "retry of a state write failed");
        const drop = () => send(c, "DELETE", stageDelete);
        await crash(`${edge}:delete-stage`, drop);
        const left = await sql("SELECT * FROM outputs WHERE stage='prod'");
        assert(!!left.length !== after && !!(await owner()) !== after, "state and owner were not dropped together");
        assert((await drop()).ok, "retry of a stage deletion failed");
        const claim = () => send(c, "POST", "/stacks/claim", where);
        await crash(`${edge}:claim-stack`, claim);
        assert(!!(await owner()) === after, "wrong owner after a crash during claim");
        assert((await claim()).ok, "retry of a claim failed");
        await c.call("POST", "/lease/release", held);
        const from = (await owner())!;

        const transfer = () =>
          send(c, "POST", "/stacks/transfer", {
            ...where,
            from: from.project,
            registration: from.registration,
            to: "second",
          });

        await crash(`${edge}:transfer-stack`, transfer);
        const actual = (await owner())!;
        assert(actual.project === (after ? "second" : "first"), "wrong owner after a crash during handover");
        assert((await transfer()).ok && (await owner())?.project === "second", "retry of a handover failed");
        if (after) assert((await owner())?.since === actual.since, "a repeated handover changed its date");
        c.project = "second";
        const second = await lock(c);
        assert((await drop()).ok, "could not free the name");
        await c.call("POST", "/lease/release", second);
        c.project = "first";
      }
    } finally {
      c.close();
    }
    return { crashes };
  },

  async "7-competing-first-deploys"() {
    await reset();
    const a = client("first"),
      b = client("second");
    try {
      const locks = await Promise.all([a, b].map((c) => lock(c).catch(() => undefined)));
      assert(locks.filter(Boolean).length === 1, "two first deploys acquired a lock or neither did");
      assert(!(await owner()), "a lock without a write registered the name");
      const [winner, loser] = locks[0] ? [a, b] : [b, a];
      await expectStatus(200, winner, "PUT", `${stagePath}/output`, {});
      await winner.call("POST", "/lease/release", winner.leases.get("prod"));
      await expectStatus(409, loser, "POST", "/lease", where);
      assert((await owner())?.project === winner.project, "a second deploy stole the name");
      return "one lock, one owner";
    } finally {
      a.close();
      b.close();
    }
  },

  async "8-git-checkouts"() {
    await reset();
    const root = mkdtempSync(`${WORK}/checkouts-`);

    function checkout(origin: string) {
      const cwd = mkdtempSync(`${root}/copy-`);
      assert(!Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode, "could not create checkout");
      appendFileSync(`${cwd}/.git/config`, `[remote "origin"]\n  url = "${origin}"\n`);
      const fixture = readFileSync(`${import.meta.dir}/stack/alchemy.run.ts`, "utf8");
      writeFileSync(`${cwd}/alchemy.run.ts`, fixture.replace("../../src/", "../../../../src/"));
      return cwd;
    }

    const plan = (folder: string) => new Cli("plan", ["plan", "--stage", "prod"], { folder });
    try {
      const mac = checkout("git@example.test:team/notes.git");
      const ci = checkout("https://bot:planted-password@example.test/team/notes");
      const fork = checkout("https://bot:planted-password@example.test/fork/notes");
      await ok(plan(mac));
      assert(!(await owner()), "plan claimed a fresh name");
      const first = await ok(new Cli("laptop", ["deploy", "--stage", "prod", "--yes"], { folder: mac }));
      renameSync(mac, `${mac}-moved`);
      await ok(plan(`${mac}-moved`));
      const same = await ok(
        new Cli("runner", ["deploy", "--stage", "prod", "--yes"], { folder: ci, env: { GITHUB_ACTIONS: "true" } }),
      );
      const refusedFork = plan(fork);
      await refused(refusedFork, /belongs to project git-[0-9a-f]{32} since/);
      const visible = [
        first.text,
        same.text,
        refusedFork.text,
        (await cli("stacks")).text,
        JSON.stringify(await owners()),
        await vm("journalctl -u avps-hostd -o cat --since @$(cat /var/lib/avps-reset-at)"),
      ];
      assert(
        visible.every((s) => !/planted-password|example\.test|team\/notes/.test(s)),
        "a Git remote reached the operator or the server",
      );
      assert((await settled()).ops.length === 1, "the second checkout deployed again");
      await live("v1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    return "a renamed laptop checkout and CI agree, a fork is refused";
  },

  async "9-nothing-left-after-a-take-over"() {
    await reset();
    await ok(launch("first"));
    const { app } = (await sql("SELECT app FROM apps"))[0] as { app: string };
    // A site that moved here, whose app is gone, with only its old lines left to remove.
    await sql(
      `INSERT INTO takeovers(domain,file,block,port,leave,state,app,old) VALUES ('old.test','/etc/caddy/Caddyfile','old.test {}',3999,'[]','moved','${app}','{"name":"old","volumes":[]}')`,
    );
    await ok(destroy("first"));
    assert((await owner())?.project === "first", "a site that is not finished did not hold the name");
    const r = await run([
      "bun",
      "bin/alchemy-vps.ts",
      "take-over",
      target.destination,
      "old.test",
      "--finish",
      "--yes",
      "-i",
      target.identityFile!,
      "--known-hosts",
      target.knownHostsFile!,
    ]);
    assert(!r.code, r.text);
    assert(!(await owner()), "the name stayed taken after the last of it was gone");
    return "finishing a take-over frees the name";
  },
});
