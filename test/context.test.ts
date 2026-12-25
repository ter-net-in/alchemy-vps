// Which files are sent, and when the hash changes. Runs on this machine: `bun test test/context.test.ts`
import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as Redacted from "effect/Redacted";
import { hashSource, listFiles, packSource, type DockerfileSource } from "../src/context.ts";

const made: string[] = [];
afterAll(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const sh = (cwd: string, ...cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { cwd });
  if (r.exitCode) throw new Error(`${cmd.join(" ")}: ${r.stdout}${r.stderr}`);
  return r.stdout.toString();
};

function folder(files: Record<string, string>, repository = false) {
  const dir = mkdtempSync(join(tmpdir(), "avps-context-"));
  made.push(dir);
  put(dir, { Dockerfile: "FROM scratch\n", ...files });
  if (repository) {
    sh(dir, "git", "init", "-q");
    commit(dir);
  }
  return dir;
}

function put(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const commit = (dir: string) => {
  sh(dir, "git", "add", "-A");
  sh(dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
};

const names = async (context: string, more: Partial<DockerfileSource> = {}) =>
  (await listFiles({ context, ...more })).entries.map((e) => e.path);

const collect = async (source: DockerfileSource, hash?: string, partSize?: number) => {
  const parts: Uint8Array[] = [];
  for await (const p of packSource(source, await listFiles(source), hash ?? (await hashSource(source)), partSize))
    parts.push(p);
  return parts;
};

test("without .dockerignore, git decides", async () => {
  const dir = folder({ ".gitignore": "data\n*.log\n", "a.ts": "a", "data/real.sqlite": "x", "x.log": "x" }, true);
  put(dir, { "new.ts": "not committed yet", ".alchemy/state": "x" });
  expect(await names(dir)).toEqual([".gitignore", "Dockerfile", "a.ts", "new.ts"]);
  unlinkSync(join(dir, "a.ts"));
  expect(await names(dir)).toEqual([".gitignore", "Dockerfile", "new.ts"]);
});

test("a folder inside a repository", async () => {
  const dir = folder(
    { ".gitignore": "data\n", "app/Dockerfile": "x", "app/a.ts": "a", "app/data/x": "x", "other.ts": "o" },
    true,
  );
  expect(await names(join(dir, "app"))).toEqual(["Dockerfile", "a.ts"]);
});

test("with .dockerignore, Docker's rules decide, and files that git ignores are reported", async () => {
  const dir = folder(
    {
      ".gitignore": "dist\ndata\n",
      ".dockerignore": "data\nsrc\n!src/keep.ts\n**/*.md\nDockerfile\n",
      "dist/app.js": "1",
      "data/real": "x",
      "src/a.ts": "a",
      "src/keep.ts": "k",
      "docs/x.md": "x",
    },
    true,
  );
  const { entries, surprising } = await listFiles({ context: dir });
  expect(entries.map((e) => e.path)).toEqual([".gitignore", "Dockerfile", "dist/app.js", "src/keep.ts"]);
  expect(surprising).toEqual(["dist/app.js"]);
});

test("an ignore file of the Dockerfile itself comes first", async () => {
  const dir = folder({
    ".dockerignore": "a\n",
    "deploy/web.Dockerfile": "x",
    "deploy/web.Dockerfile.dockerignore": "b\n",
    a: "a",
    b: "b",
  });
  expect(await names(dir, { dockerfile: "./deploy/web.Dockerfile" })).toEqual([
    ".dockerignore",
    "Dockerfile",
    "a",
    "deploy/web.Dockerfile",
  ]);
});

test("a folder without git", async () => {
  expect(await names(folder({ a: "a", "b/c": "c", "b/.git/config": "x" }))).toEqual(["Dockerfile", "a", "b/c"]);
});

test("a broken repository stops, instead of sending everything", async () => {
  const dir = folder({ ".gitignore": "data\n", "data/real": "x" });
  put(dir, { ".git/HEAD": "nonsense" });
  await expect(names(dir)).rejects.toThrow(/git cannot list/);
});

test("secret files are refused, unless they are in git", async () => {
  for (const name of [".env", ".env.local", "sub/.env.production.local"]) {
    await expect(names(folder({ [name]: "S=1", ".dockerignore": "nothing\n" }))).rejects.toThrow(/would be sent/);
    await expect(names(folder({ [name]: "S=1" }))).rejects.toThrow(/would be sent/);
    expect(await names(folder({ [name]: "S=1" }, true))).toContain(name);
    expect(await names(folder({ [name]: "S=1", ".dockerignore": "**/.env*\n" }))).toEqual(["Dockerfile"]);
  }
  expect(await names(folder({ ".env.example": "S=" }))).toContain(".env.example");
});

test("clear errors", async () => {
  const dir = folder({});
  await expect(names(dir, { dockerfile: "nope" })).rejects.toThrow(/there is no nope/);
  await expect(names(dir, { dockerfile: "../Dockerfile" })).rejects.toThrow(/must be inside/);
  await expect(hashSource({ context: dir, args: { T: Redacted.make("s") as never } })).rejects.toThrow(/stay readable/);
});

test("a fresh checkout has the same hash", async () => {
  const dir = folder({ ".gitignore": "data\n", "z.ts": "z", "é/ü.ts": "u", "B.ts": "b", "run.sh": "#!/bin/sh" }, true);
  chmodSync(join(dir, "run.sh"), 0o775);
  symlinkSync("z.ts", join(dir, "link"));
  commit(dir);
  put(dir, { "data/real": "x" });
  mkdirSync(join(dir, "empty"));
  const copy = `${dir}-clone`;
  made.push(copy);
  sh(dir, "git", "clone", "-q", dir, copy);
  expect(await hashSource({ context: copy })).toBe(await hashSource({ context: dir }));
});

test("what changes the hash, and what does not", async () => {
  const dir = folder({ "a.ts": "a", "b.ts": "b" });
  const first = await hashSource({ context: dir });
  utimesSync(join(dir, "a.ts"), 1, 1);
  chmodSync(join(dir, "a.ts"), 0o600);
  expect(await hashSource({ context: dir })).toBe(first);
  const seen = new Set([first]);

  const differs = async (source: Partial<DockerfileSource> = {}) => {
    const h = await hashSource({ context: dir, ...source });
    expect(seen.has(h)).toBe(false);
    seen.add(h);
  };

  await differs({ target: "x" });
  await differs({ args: { A: "1" } });
  await differs({ args: { A: "2" } });
  expect(await hashSource({ context: dir, args: { A: "1", B: "2" } })).toBe(
    await hashSource({ context: dir, args: { B: "2", A: "1" } }),
  );
  chmodSync(join(dir, "a.ts"), 0o755);
  await differs();
  put(dir, { "a.ts": "A" });
  await differs();
  cpSync(join(dir, "b.ts"), join(dir, "c.ts"));
  await differs();
  unlinkSync(join(dir, "b.ts"));
  await differs();
  symlinkSync("c.ts", join(dir, "b.ts"));
  await differs();
});

test("the archive holds exactly these files", async () => {
  const long = `${"deep/".repeat(40)}${"n".repeat(120)}.txt`;
  const big = Buffer.from(crypto.getRandomValues(new Uint8Array(60_000)))
    .toString("hex")
    .repeat(20);
  const dir = folder({
    "a b.txt": "hello",
    empty: "",
    [long]: "long",
    "big.bin": big,
    "run.sh": "x",
    ".dockerignore": "secret\n",
    secret: "s",
  });
  chmodSync(join(dir, "run.sh"), 0o700);
  symlinkSync("a b.txt", join(dir, "link"));
  utimesSync(join(dir, "empty"), 1_000_000, 1_000_000);
  const parts = await collect({ context: dir }, undefined, 1000);
  expect(parts.length).toBeGreaterThan(1);
  const out = folder({});
  unlinkSync(join(out, "Dockerfile"));
  writeFileSync(`${out}.tgz`, Buffer.concat(parts));
  made.push(`${out}.tgz`);
  sh(out, "tar", "-xzf", `${out}.tgz`);
  unlinkSync(join(dir, "secret"));
  unlinkSync(join(dir, ".dockerignore"));
  expect(sh(dir, "diff", "-r", dir, out)).toBe("");
  expect(await hashSource({ context: out })).toBe(await hashSource({ context: dir }));
  const listing = sh(out, "tar", "-tvzf", `${out}.tgz`);
  expect(listing).toMatch(/-rwxr-xr-x .*run\.sh/);
  expect(listing).toMatch(/1970.* empty/);
});

test("a file that changes after the plan stops the archive", async () => {
  const dir = folder({ "a.ts": "a" });
  const planned = await hashSource({ context: dir });
  put(dir, { "a.ts": "b" });
  await expect(collect({ context: dir }, planned)).rejects.toThrow(/changed after/);
  put(dir, { "a.ts": "a" });
  expect((await collect({ context: dir }, planned)).length).toBe(1);
});

test("a file that disappears stops the archive", async () => {
  const dir = folder({ "a.ts": "a" });
  const listing = await listFiles({ context: dir });
  const hash = await hashSource({ context: dir });
  unlinkSync(join(dir, "a.ts"));
  await expect(
    (async () => {
      for await (const _ of packSource({ context: dir }, listing, hash));
    })(),
  ).rejects.toThrow(/ENOENT/);
});
