import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../package.json";
import { breaks } from "./updates/check.ts";
import { artifact, digest, manifests, outcome, proposal, updates } from "./updates/files.ts";
import { newest } from "./updates/resolve.ts";
import { report } from "./updates/report.ts";

const current = { alchemy: "2.0.0-beta.8", effect: "7.0.1" };
const candidate = { alchemy: "2.0.0-beta.10", effect: "7.2.1", lock: "a lockfile" };
const root = join(import.meta.dir, "..");

test("pick the newest v2 tag and a published Effect that all three peer ranges accept", async () => {
  const tags = { latest: "1.5.0", next: candidate.alchemy };
  const peers = { effect: "~7.2.0", "@effect/platform-node": "<7.2.2" };

  const get = async (name: string) => ({
    "dist-tags": tags,
    versions:
      name === "alchemy"
        ? { [candidate.alchemy]: { peerDependencies: peers } }
        : Object.fromEntries(["7.1.9", "7.2.0", "7.2.1", "7.2.2", "7.3.0"].map((v) => [v, {}])),
  });

  const expected = { alchemy: candidate.alchemy, effect: candidate.effect };
  expect(await newest(current, get)).toEqual(expected);
  tags.latest = tags.next;
  tags.next = "2.0.0-beta.7";
  expect(await newest(current, get)).toEqual(expected);
  expect(await newest(expected, get)).toBeUndefined();
  expect(await newest(expected, get, true)).toEqual(expected);
  peers.effect = ">=8.0.0";
  await expect(newest(current, get)).rejects.toThrow("No published Effect");
  peers.effect = "garbage";
  await expect(newest(current, get)).rejects.toThrow("Unrecognized Effect peer range");
  tags.latest = "3.0.0";
  expect(await newest(current, get)).toBeUndefined();
  tags.next = "2.1.0;echo bad";
  await expect(newest(current, get)).rejects.toThrow("No recognized");
  await expect(
    newest(current, async () => {
      throw new Error("offline");
    }),
  ).rejects.toThrow("offline");
});

test("rebuilding the manifests from the runtime pins is a no-op on the tested checkout", () => {
  const files = updates(root, manifest.peerDependencies);
  for (const file of manifests) expect(files[file]).toBe(readFileSync(join(root, file), "utf8"));
  expect(() => updates(root, { ...current, effect: "file:bad" })).toThrow();
  expect(() => updates(root, { ...current, alchemy: "2.0.0\n" })).toThrow();
});

test("accept one exact outcome word, no shell, expression, extra line or file", () => {
  for (const value of ["pass", "guard", "types", "source", "alchemy", "upgrade"] as const)
    expect(outcome(value)).toBe(value);
  for (const value of [
    "",
    "pass\n",
    "pass\0",
    "pass; echo",
    "${{ github.token }}",
    "constructor",
    "__proto__",
    "other",
    "ok",
  ])
    expect(() => outcome(value)).toThrow("Invalid test result");
  const work = join(import.meta.dir, "work");
  mkdirSync(work, { recursive: true });
  const dir = mkdtempSync(join(work, "result-"));
  try {
    const file = join(dir, "text");
    const trusted = JSON.stringify(candidate);
    writeFileSync(file, trusted);
    expect(proposal(dir, digest(trusted))).toEqual(candidate);
    expect(() => artifact(dir, 16)).toThrow();
    writeFileSync(file, JSON.stringify({ ...candidate, lock: "swapped lockfile" }));
    expect(() => proposal(dir, digest(trusted))).toThrow("changed");
    symlinkSync(file, join(dir, "link"));
    expect(() => artifact(dir, 16)).toThrow();
    rmSync(file);
    expect(() => artifact(dir, 16)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a test that the pinned version passes on the same machine counts as a break", () => {
  const script = (...results: boolean[]) => {
    let i = 0;
    return () => results[i++]!;
  };

  const machine = (fine: boolean) => () => {
    if (!fine) throw new Error("this machine");
  };

  expect(breaks(script(true), machine(false))).toBe(false);
  expect(breaks(script(false, true), machine(false))).toBe(false); // a download that failed once
  expect(breaks(script(false, false), machine(true))).toBe(true);
  expect(() => breaks(script(false, false), machine(false))).toThrow("this machine");
});

const run = { repo: "made/up", base: "main", sha: "base", link: "run-1" };
const branch = "automation/alchemy-v2";

function fakeGitHub() {
  const bot = { login: "github-actions[bot]" };
  const writes: string[] = [];
  let issue: any, pr: any, head: string | undefined, commit: any, files: any[];

  const api = async (path: string, method = "GET", data?: any) => {
    if (method === "GET") {
      if (path === "git/ref/heads/main") return { object: { sha: run.sha } };
      if (path === "git/commits/base") return { tree: { sha: "base-tree" } };
      if (path === "git/ref/heads/" + branch) return head && { object: { sha: head } };
      if (path === "git/commits/" + head) return commit;
      if (path.startsWith("pulls?state=all&per_page=100&head=made%3A")) return pr ? [pr] : [];
      if (path.startsWith("issues?state=all")) {
        if (path.endsWith("page=1")) return Array(100).fill({ user: bot, pull_request: {}, body: pr?.body });
        return issue ? [issue] : [];
      }
    }
    writes.push(method + " " + path);
    if (path === "issues" || path === "issues/7") return (issue = { number: 7, user: bot, state: "open", ...data });
    if (path === "git/trees") {
      expect(data.base_tree).toBe("base-tree");
      files = data.tree;
      return { sha: digest(JSON.stringify(files)) };
    }
    if (path === "git/commits") {
      expect(data.parents).toContain(run.sha);
      if (head) expect(data.parents).toContain(head);
      return (commit = { message: data.message, sha: "commit-" + data.tree, tree: { sha: data.tree } });
    }
    if (path === "git/refs" || path === "git/refs/heads/" + branch) {
      if (head) expect(data.force).toBe(false);
      else expect(data.ref).toBe("refs/heads/" + branch);
      head = data.sha;
      return;
    }
    if (path === "pulls" || path === "pulls/8") {
      if (!pr) {
        expect(data.base).toBe(run.base);
        expect(data.head).toBe(branch);
      }
      return (pr = {
        ...data,
        state: "open",
        user: bot,
        number: 8,
        head: { repo: { full_name: run.repo } },
        base: { ref: run.base },
      });
    }
    throw new Error("Unexpected request " + path);
  };

  return { api, writes, files: () => files, issue: () => issue, pr: () => pr, commit: () => commit };
}

test("one bot issue, no changes on repeat, update on a different failure, ignore stale runs", async () => {
  const fake = fakeGitHub();
  await report(fake.api, run, candidate, "upgrade");
  expect(fake.issue().title).toContain(candidate.alchemy);
  expect(fake.issue().title).toContain(candidate.effect);
  expect(fake.issue().body).toContain("test/upgrade.ts");
  await report(fake.api, { ...run, link: "run-2" }, candidate, "upgrade");
  await report(fake.api, run, candidate, "types");
  await expect(report(fake.api, { ...run, sha: "outdated" }, candidate, "pass")).rejects.toThrow("base branch changed");
  expect(fake.writes).toEqual(["POST issues", "PATCH issues/7"]);
});

test("what the owner writes or closes stays that way", async () => {
  const fake = fakeGitHub();
  await report(fake.api, run, candidate, "types");
  const issue = fake.issue();
  issue.body = ("My note\n\n" + issue.body + "\n\nAnother").replaceAll("\n", "\r\n");
  await report(fake.api, run, candidate, "types");
  expect(fake.writes).toEqual(["POST issues"]);
  await report(fake.api, run, candidate, "upgrade");
  expect(fake.issue().body).toMatch(/^My note\n[^]*upgrade\.ts[^]*\nAnother$/);
  expect(fake.issue().body).not.toContain("tsc");
  fake.issue().state = "closed";
  await report(fake.api, run, candidate, "upgrade");
  expect(fake.writes).toEqual(["POST issues", "PATCH issues/7"]);

  await report(fake.api, run, candidate, "pass", root);
  fake.pr().state = "closed";
  fake.writes.length = 0;
  await report(fake.api, { ...run, link: "run-2" }, candidate, "pass", root);
  expect(fake.writes).toEqual([]);
  await report(fake.api, run, { ...candidate, alchemy: "2.1.0" }, "pass", root);
  expect(fake.writes.at(-1)).toBe("POST pulls");
});

test("one PR gets only the four expected files, including all platform pins, and never merges or closes anything", async () => {
  const fake = fakeGitHub();
  await report(fake.api, run, candidate, "pass", root);
  expect(fake.writes).toEqual(["POST git/trees", "POST git/commits", "POST git/refs", "POST pulls"]);
  expect(fake.files().map((f) => f.path)).toEqual([...manifests, "bun.lock"]);
  for (const file of fake.files()) {
    if (file.path === "bun.lock") {
      expect(file.content).toBe(candidate.lock);
      continue;
    }
    const pkg = JSON.parse(file.content);
    const deps = pkg.devDependencies ?? pkg.dependencies;
    expect(deps.alchemy).toBe(candidate.alchemy);
    for (const key of ["effect", "@effect/platform-node", "@effect/platform-bun"])
      expect(deps[key]).toBe(candidate.effect);
    if (file.path === "package.json")
      expect(pkg.peerDependencies).toEqual({ alchemy: candidate.alchemy, effect: candidate.effect });
  }
  fake.writes.length = 0;
  await report(fake.api, { ...run, link: "run-2" }, candidate, "pass", root);
  expect(fake.writes).toEqual([]);
  await report(fake.api, run, { ...candidate, alchemy: "2.1.0" }, "pass", root);
  expect(fake.writes).toEqual([
    "POST git/trees",
    "POST git/commits",
    "PATCH git/refs/heads/" + branch,
    "PATCH pulls/8",
  ]);
  fake.commit().message = "a change made by hand";
  await expect(report(fake.api, run, candidate, "pass", root)).rejects.toThrow("manual changes");
});

test("the workflow isolates candidate code from the writer and never extracts an untrusted archive", () => {
  const yaml = readFileSync(join(root, ".github/workflows/alchemy-update.yml"), "utf8");
  const { jobs, permissions } = Bun.YAML.parse(yaml) as any;
  expect(permissions).toEqual({});
  for (const name of ["resolve", "test"]) {
    const job = jobs[name];
    expect(job.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(job)).not.toMatch(/secrets\.|github\.token|GITHUB_TOKEN|actions\/cache/);
  }
  for (const job of [jobs.resolve, jobs.test, jobs.report])
    for (const step of job.steps) {
      if (!step.uses) continue;
      expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
      if (step.uses.startsWith("actions/checkout@")) expect(step.with["persist-credentials"]).toBe(false);
      if (step.uses.startsWith("actions/download-artifact@")) expect(step.with["skip-decompress"]).toBe(true);
      if (step.uses.startsWith("actions/upload-artifact@")) expect(step.with.archive).toBe(false);
    }
  expect(JSON.stringify(jobs.report)).not.toContain("needs.test.outputs");
  expect(jobs.report.steps.filter((s: any) => s.run).map((s: any) => s.run)).toEqual([
    "node --experimental-strip-types test/updates/report.ts",
  ]);
});
