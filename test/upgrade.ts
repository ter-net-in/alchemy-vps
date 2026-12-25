// UPGRADE_TO is a second project directory with its own installed dependencies and provider.
// With UPGRADE_FROM, prepare the VM with that checkout first. This also tests upgrading hostd with init.
import { resolve } from "node:path";
import { Cli, ok } from "./cli.ts";
import { api, ask, assert, cli, lease, REPO, reset, settled, sql, suite, vm } from "./lib.ts";

const before = resolve(process.env.UPGRADE_FROM || REPO);
const after = resolve(process.env.UPGRADE_TO || REPO);
const planted = "made-up-upgrade-secret";
const stage = ["--stage", "prod"];
const where = "stack='Upgrade' AND stage='prod'";

const launch = (root: string, name: string, args: string[], version = "one") =>
  new Cli(name, args, {
    bin: `${root}/node_modules/alchemy/bin/alchemy.js`,
    folder: `${root}/test/upgrade-stack`,
    version,
    env: { PLANTED: args[0] === "state" ? "unrelated" : planted },
  });

async function pins(dir: string) {
  const versions = (await Bun.file(`${dir}/package.json`).json()).peerDependencies;
  for (const name of ["alchemy", "effect"]) {
    const installed = await Bun.file(`${dir}/node_modules/${name}/package.json`).json();
    assert(
      installed.version === versions[name],
      `Expected ${name}@${versions[name]} in ${dir}, found ${installed.version}`,
    );
  }
  return versions;
}

const state = () => sql<{ fqn: string; value: string }>("SELECT fqn, value FROM state ORDER BY fqn");

const lastLease = async () => (await sql("SELECT seq FROM sqlite_sequence WHERE name='leases'"))[0]?.seq;

const owner = async () => (await sql(`SELECT project FROM stack_owners WHERE ${where}`))[0]?.project;

const requests = async (client: string) =>
  (await api.call<{ client: string; method: string; path: string }[]>("POST", "/debug/requests", {})).filter(
    (r) => r.client === client,
  );

async function emptyPlan(version = "one") {
  const c = await ok(launch(after, "plan", ["plan", ...stage], version));
  assert(
    /no changes/i.test(c.text) && !/\d+ to (update|create|replace|delete)/.test(c.text),
    `Unexpected plan:\n${c.text.slice(-900)}`,
  );
  assert(!c.text.includes(planted), "plan printed a secret");
}

async function readSecret() {
  // Only here do we deliberately ask the CLI to decrypt a made-up value. Keep its output out of failures.
  const c = launch(after, "reveal", ["state", "read", "Upgrade/prod/api", "--reveal"]);
  assert((await c.exit()) === 0 && c.text.includes(planted), "the new CLI could not read the encrypted secret");
}

async function mustFail(check: () => Promise<void>, why: RegExp) {
  try {
    await check();
  } catch (e) {
    if (e instanceof Error && why.test(e.message)) return;
    throw e;
  }
  throw new Error(`The upgrade test missed ${why}`);
}

async function live(version: string) {
  assert((await ask("upgrade.test")).version === version, `api is not serving ${version}`);
  assert((await ask("docs.test")).body.trim() === "Upgrade fixture", "the static site is missing");
  assert((await sql("SELECT state FROM databases"))[0]?.state === "active", "the database is not active");
  assert((await sql("SELECT current FROM jobs"))[0]?.current, "the job is missing");
}

await suite("upgrade", {
  async "1-upgrade"() {
    await reset();
    const versions = { from: await pins(before), to: await pins(after) };
    console.log("Testing", versions);
    await ok(launch(before, "pinned", ["deploy", ...stage, "--yes"]));
    await live("one");
    if (process.env.UPGRADE_FROM) {
      await emptyPlan();
      const needsGrants = new Cli("new", ["plan", ...stage], {
        folder: `${after}/test/upgrade-stack`,
        env: { PLANTED: planted, ALCHEMY_VPS_TOKEN: "a".repeat(64) },
      });
      assert(
        (await needsGrants.exit()) !== 0 && /init/.test(needsGrants.text),
        "the new client accepted an old server for grants",
      );
      const started = () =>
        vm("docker inspect $(docker ps -q --filter label=avps.app=Upgrade/prod/api) -f '{{.State.StartedAt}}'");
      const was = await started();
      await vm("cp /opt/avps/hostd.js /opt/avps-test/previous.js");
      const init = await cli("init", "--yes");
      assert(init.code === 0 && init.text.includes("update hostd"), init.text);
      await settled();
      await live("one");
      assert((await started()) === was, "upgrading restarted the app");
      // Open the upgraded database with the previous daemon without running a second service.
      const answer = await vm(
        "/opt/avps/bun-* /opt/avps-test/previous.js take-over",
        JSON.stringify({ action: "view", domain: "unused.test" }),
      );
      assert(!JSON.parse(answer).error, "the previous hostd could not read the upgraded database");
      const old = await ok(launch(before, "old-client", ["plan", ...stage]));
      assert(/no changes/i.test(old.text), "the old client planned changes against the new hostd");
    }
    const saved = await state();
    assert(saved.map((r) => r.fqn).join() === "api,cleanup,docs,notes", "missing saved resources");
    assert(
      saved[0]!.value.includes('"__sealed__"') && !JSON.stringify(saved).includes(planted),
      "the secret was not sealed",
    );
    assert(!(await sql("SELECT 1 FROM outputs")).length, "this test needs a stack without outputs");
    await sql(`DELETE FROM stack_owners WHERE ${where}`);

    const lease = await lastLease();
    await emptyPlan();
    const list = await ok(launch(after, "list", ["state", "ls", "-r", "Upgrade/prod"]));
    for (const { fqn } of saved) assert(list.text.includes("Upgrade/prod/" + fqn), `state list missed ${fqn}`);
    const masked = await ok(launch(after, "read", ["state", "cat", "Upgrade/prod", "-r"]));
    assert(!masked.text.includes(planted) && masked.text.includes("<redacted>"), "state read did not mask the secret");
    await readSecret();

    // Two negative controls on that very stack. Restore each fixture before testing the real upgrade.
    await sql(`UPDATE state SET value=json_set(value, '$.__alchemy_sealed__.by', 'incompatible') WHERE fqn='api'`);
    await mustFail(readSecret, /could not read the encrypted secret/);
    await sql(`UPDATE state SET value=json_set(value, '$.__alchemy_sealed__.by', 'passphrase') WHERE fqn='api'`);
    // Same code and saved state, but the live app disagrees. The provider must request an update.
    await sql(`UPDATE ops SET spec=json_set(spec, '$.env.VERSION', 'changed') WHERE name='api'`);
    await mustFail(emptyPlan, /Unexpected plan:[\s\S]*1 to update/);
    await sql(`UPDATE ops SET spec=json_set(spec, '$.env.VERSION', 'one') WHERE name='api'`);
    await emptyPlan();
    assert((await lastLease()) === lease && !(await owner()), "reading took a lease or claimed the stage");
    assert(JSON.stringify(await state()) === JSON.stringify(saved), "reading changed the saved state");

    const apply = await ok(launch(after, "unchanged", ["deploy", ...stage, "--yes"]));
    assert(/no changes/i.test(apply.text), "the unchanged deploy planned work");
    const calls = await requests("unchanged");
    assert(
      calls.some((r) => r.path.endsWith("/replaced-resources")),
      "apply did not check for replacements",
    );
    assert(
      calls.some((r) => r.path === "/stacks/claim") && (await owner()) === "test-upgrade",
      "apply did not claim the old stage through getReplacedResources",
    );
    assert(
      calls.every(
        (r) =>
          r.method === "GET" ||
          r.path.endsWith("/compare") ||
          r.path.startsWith("/lease") ||
          r.path === "/stacks/claim",
      ),
      "an unchanged deploy wrote state or released again",
    );
    await ok(launch(after, "changed", ["deploy", ...stage, "--yes"], "two"));
    await live("two");
    await emptyPlan("two");
    await readSecret();
    await ok(launch(after, "destroy", ["destroy", ...stage, "--yes"], "two"));
    for (const table of ["state", "outputs", "apps", "static_sites", "jobs", "leases"])
      assert(!(await sql(`SELECT 1 FROM ${table}`)).length, `destroy left entries in ${table}`);
    assert((await sql("SELECT state FROM databases"))[0]?.state === "kept", "destroy did not keep database data");
    assert((await sql("SELECT 1 FROM volumes")).length === 1, "destroy did not keep app data");
    return versions;
  },

  // Clients from before server grants send everything at once and do not wait. Nothing may change for them.
  async "2-older-clients"() {
    await reset();
    const held = await lease("old");
    const once = { retry: false };
    const all = await Promise.allSettled(
      Array.from({ length: 14 }, () =>
        api.call(
          "PUT",
          `/builds/upload?stack=T&stage=old&upload=${crypto.randomUUID()}&at=0`,
          new Uint8Array(4 << 20),
          once,
        ),
      ),
    );
    const lost = all.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []));
    assert(!lost.length, `${lost.length} of 14 uploads were refused: ${lost[0]}`);
    // The build is refused for its missing upload, and not for this argument.
    const build = {
      upload: crypto.randomUUID(),
      sha256: "",
      source: "e".repeat(64),
      args: { BUILDKIT_INLINE_CACHE: "1" },
      dockerfile: "Dockerfile",
    };
    const answer = await api.call("POST", "/builds/start?stack=T&stage=old", build, once).then(
      () => "",
      (e: Error) => e.message,
    );
    assert(/no longer has this upload/.test(answer), `a build argument was refused: ${answer}`);
    const text = "x".repeat(40e6);
    await api.call("PUT", "/state/stacks/T/stages/old/output", { text }, once);
    assert((await sql("SELECT length(value) AS size FROM outputs"))[0].size > 40e6, "large state was not saved");
    await api.call("POST", "/lease/release", held);
    return "14 uploads at once, a BUILDKIT_ argument and 40 MB of state";
  },
});
