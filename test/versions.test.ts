import { afterAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../package.json";
import { readsOnly } from "../src/host.ts";

test("only commands that cannot apply a change may read without a lease", () => {
  for (const command of [
    "plan",
    "logs --tail",
    "state list",
    "state read",
    "state ls",
    "state cat",
    "state logs",
    "--log-level info --no-input plan",
    "state --log-format pretty list",
    "drift --no-input",
    "deploy --dry-run",
    "destroy --dry-run true",
    "unsafe nuke --dry-run=1",
  ])
    expect(readsOnly(command.split(" ")), command).toBe(true);
  for (const command of [
    "deploy",
    "destroy",
    "dev",
    "state",
    "state rm",
    "state delete",
    "state migrate",
    "state unsafe nuke",
    "state bootstrap",
    "state teardown",
    "unsafe nuke",
    "drift --repair",
    "drift --no-input -y",
    "state --config read delete",
    "deploy --stage plan",
    "dev -- --dry-run",
    "deploy -- --dry-run",
    "deploy --dry-run false",
    "destroy --dry-run=0",
    "deploy --dry-run --no-dry-run",
    "deploy --dry-run --log-level info off",
    "plan-b",
    "state read-write",
    "future --dry-run",
  ])
    expect(readsOnly(command.split(" ")), command).toBe(false);
});

// Run an independent CLI against a stack that imports the provider from the checkout.
// No connection, even to a VM, is allowed here. Leave the installed packages untouched.
const root = join(import.meta.dir, "work");
mkdirSync(root, { recursive: true });
const folder = mkdtempSync(join(root, "versions-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const ssh = join(folder, "ssh");
const contact = join(folder, "contact");
writeFileSync(ssh, '#!/bin/sh\ntouch "$CONTACT"\nexit 1\n', { mode: 0o755 });
const { alchemy, effect } = manifest.peerDependencies;
const wrong = "99.1.2";
const modules = join(import.meta.dir, "../node_modules");

const copy = (name: string) => {
  const dir = join(folder, "node_modules", name);
  cpSync(join(modules, name), dir, { recursive: true });
  const path = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(path, "utf8"));
  return (version: string) => writeFileSync(path, JSON.stringify({ ...pkg, version }));
};

const cli = join(folder, "node_modules/alchemy/bin/alchemy.js");

function command(args: string[], override = "", stackOnly = false) {
  rmSync(contact, { force: true });
  const result = Bun.spawnSync([process.execPath, stackOnly ? join(modules, "alchemy/bin/alchemy.js") : cli, ...args], {
    cwd: stackOnly ? folder : join(import.meta.dir, "stack"),
    env: {
      PATH: folder + ":" + process.env.PATH,
      HOME: folder,
      CONTACT: contact,
      ALCHEMY_VPS_ALLOW_UNTESTED: override,
      ALCHEMY_STATE_PASSPHRASE: "fake",
      SERVER: "made-up.invalid",
      SERVER_ID: "unused",
      ALCHEMY_TELEMETRY_DISABLED: "1",
      OTHER_SERVER: "second.invalid",
      OTHER_SERVER_ID: "second",
      ALCHEMY_DIR: join(folder, ".alchemy"),
    },
    // The dev supervisor keeps watching after an import error.
    timeout: args[0] === "dev" ? 5_000 : 10_000,
  });
  const text = (result.stdout.toString() + result.stderr.toString()).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  return { text, contacted: existsSync(contact), code: result.exitCode };
}

function stopped(args: string[], name: string) {
  const { text, contacted, code } = command(args, "true");
  expect(text, args.join(" ")).toContain(`${name}@${wrong}`);
  expect(text).toContain(`alchemy@${alchemy} and effect@${effect}`);
  expect(text).toContain("ALCHEMY_VPS_ALLOW_UNTESTED=1");
  expect(contacted).toBe(false);
  expect(code).not.toBe(0);
}

test("the running CLI can differ from the Alchemy imported by the stack", () => {
  const setAlchemy = copy("alchemy");
  setAlchemy(wrong);
  for (const args of [
    ["deploy", "--yes"],
    ["destroy", "--yes"],
    ["dev"],
    ["state", "delete", "Test/prod/api"],
    ["state", "rm", "-r", "Test"],
    ["state", "unsafe", "nuke", "--yes"],
    ["state", "migrate"],
    ["unsafe", "nuke", "--yes"],
    ["drift", "--repair"],
    ["deploy", "--dry-run", "false"],
  ])
    stopped(args, "alchemy");
  for (const args of [
    ["plan"],
    ["state", "ls"],
    ["logs", "--stage", "prod"],
    ["destroy", "--dry-run"],
    ["deploy", "--yes"],
  ]) {
    const { text, contacted } = command(args, args.includes("--yes") ? "1" : "");
    expect(text.match(/Warning: alchemy-vps found/g), text).toHaveLength(1);
    expect(contacted, text).toBe(true);
  }
  setAlchemy(alchemy);
  const setEffect = copy("effect");
  setEffect(wrong);
  stopped(["deploy", "--yes"], "effect");
  // Only the project loads this copy. Neither the CLI nor the linked provider resolves it.
  writeFileSync(
    join(folder, "alchemy.run.ts"),
    `
    import * as Effect from "effect/Effect";
    import * as Vps from "../../../src/index.ts";
    console.log(Effect.void._tag);
    Vps.host({ ssh: "made-up.invalid", serverId: "unused" });
  `,
  );
  const stack = command(["deploy", "--yes"], "", true);
  expect(stack.text).toContain(`effect@${wrong}`);
  expect(stack.contacted).toBe(false);
  // The same package, still visible from the project directory, should not count if unused.
  writeFileSync(join(folder, "alchemy.run.ts"), 'export { default } from "../../stack/alchemy.run.ts";');
  const unused = command(["deploy", "--yes"], "", true);
  expect(unused.text).not.toContain("alchemy-vps found");
  expect(unused.contacted, unused.text).toBe(true);
  // A helper can construct the host before the entrypoint imports its own dependencies.
  writeFileSync(
    join(folder, "alchemy.run.ts"),
    `
    export { default } from "../../stack/alchemy.run.ts";
    await import("effect/Effect");
  `,
  );
  const later = command(["deploy", "--yes"], "", true);
  expect(later.text, later.text).toContain(`effect@${wrong}`);
  expect(later.contacted).toBe(false);
  setEffect(effect);
  const same = command(["deploy", "--yes"]);
  expect(same.text).not.toContain("alchemy-vps found");
  expect(same.contacted, same.text).toBe(true);
}, 60_000);

test("the example installs this version", () => {
  const example = JSON.parse(readFileSync(join(import.meta.dir, "../examples/github-actions/package.json"), "utf8"));
  expect(example.dependencies).toMatchObject({ ...manifest.peerDependencies, [manifest.name]: manifest.version });
});

test("a project can have any name and comments, and a version that misses a module is named", () => {
  // As somebody has it who installed the package.
  const installed = join(folder, "node_modules/@ternetin/alchemy-vps");
  for (const part of ["src", "package.json"])
    cpSync(join(import.meta.dir, "..", part), join(installed, part), { recursive: true });
  const setAlchemy = copy("alchemy");
  copy("effect");
  writeFileSync(join(folder, "package.json"), '{ // mine\n  "name": "alchemy" }');
  writeFileSync(
    join(folder, "alchemy.run.ts"),
    `
    await import("alchemy/Output"); // the CLI is there first
    const Vps = await import("@ternetin/alchemy-vps");
    Vps.host({ ssh: "made-up.invalid", serverId: "unused" });
    console.log("the host is there");
  `,
  );
  const run = () =>
    Bun.spawnSync([process.execPath, "alchemy.run.ts"], { cwd: folder, env: { PATH: process.env.PATH, HOME: folder } });
  const fine = run();
  expect(fine.stdout.toString() + fine.stderr).toBe("the host is there\n");
  setAlchemy(wrong);
  const module = join(folder, "node_modules/alchemy/src/State/PassphraseEncryption.ts");
  renameSync(module, module + ".gone");
  const gone = run();
  expect(gone.exitCode).not.toBe(0);
  expect(gone.stderr.toString()).toContain(
    `alchemy-vps found alchemy@${wrong}. Use Bun with alchemy@${alchemy} and effect@${effect}. This version cannot be loaded at all`,
  );
}, 30_000);

test("the package exports all of index.ts", async () => {
  expect(Object.keys(await import("../src/start.ts")).sort()).toEqual(
    Object.keys(await import("../src/index.ts")).sort(),
  );
});
