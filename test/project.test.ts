import { afterAll, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { projectId } from "../src/project.ts";

const work = `${import.meta.dir}/work`;
mkdirSync(work, { recursive: true });
const folder = mkdtempSync(`${work}/projects-`);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=t@example.test", ...args], { cwd });
  if (r.exitCode) throw new Error("test git command failed");
}

function id(dir: string, project?: string) {
  const original = process.cwd();
  try {
    process.chdir(dir);
    return projectId(project);
  } finally {
    process.chdir(original);
  }
}

function repo(remote?: string) {
  const dir = mkdtempSync(`${folder}/repo-`);
  git(dir, "init", "-q");
  if (remote) appendFileSync(`${dir}/.git/config`, `[remote "origin"]\n  url = "${remote}"\n`);
  return dir;
}

test("colleagues, CI and a folder rename agree, forks and sibling projects differ", () => {
  const a = repo("https://bot:planted-token@EXAMPLE.test/team/notes.git/?token=planted#other");
  const original = id(a);
  expect(original).toMatch(/^git-[0-9a-f]{32}$/);
  expect(id(repo("git@example.test:team/notes.git"))).toBe(original);
  expect(id(repo("ssh://me@example.test:22/team/notes"))).toBe(original);
  expect(id(repo("ssh://me@example.test:2222/team/notes"))).not.toBe(original);
  expect(id(repo("https://example.test/Team/Notes"))).toBe(original);
  expect(id(repo("git@example.test:/team/notes.git"))).toBe(original);
  const short = repo("work:notes");
  git(short, "config", "url.https://bot:planted@example.test/team/.insteadOf", "work:");
  expect(id(short)).toBe(original);
  expect(id(repo("https://example.test/fork/notes"))).not.toBe(original);
  expect(id(repo("https://elsewhere.test/team/notes"))).not.toBe(original);
  renameSync(a, `${a}-renamed`);
  expect(id(`${a}-renamed`)).toBe(original);
  mkdirSync(`${a}-renamed/other`);
  expect(id(`${a}-renamed/other`)).not.toBe(original);
});

test("a local clone shares the root commit, never a shallow boundary", () => {
  const a = repo();
  git(a, "commit", "-qm", "one", "--allow-empty");
  const original = id(a);
  git(a, "commit", "-qm", "two", "--allow-empty");
  git(a, "clone", "-q", a, `${a}-copy`);
  expect(id(a)).toBe(original);
  expect(id(`${a}-copy`)).toBe(original);
  git(a, "clone", "-q", "--depth=1", `file://${a}`, `${a}-shallow`);
  expect(() => id(`${a}-shallow`)).toThrow(/project:/);
});

test("ambiguous sources stop without revealing a URL, and an explicit project takes priority", () => {
  const broken = repo("https://bot:planted-token@");
  expect(() => id(broken)).toThrow(
    /^Cannot identify this Git project\. Set a public name in Vps\.host\(\{ project: "my-project", \.\.\. \}\)\.$/,
  );
  const a = repo();
  expect(() => id(a)).toThrow(/project:/);
  expect(id(a, "notes/api")).toBe("notes/api");
  expect(id(broken, "notes/api")).toBe("notes/api");
  for (const project of ["", "a\n", "a b", "$()", "x".repeat(97), "https://bot:password@example.test"])
    expect(() => id(a, project)).toThrow(/public project name/);
});
