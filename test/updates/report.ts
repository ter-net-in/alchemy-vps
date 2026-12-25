// The only job with write access. No package install, no shell and no checkout of a PR branch.
import { join } from "node:path";
import { artifact, checks, digest, outcome, proposal, updates, type Outcome, type Proposal } from "./files.ts";

const branch = "automation/alchemy-v2";
const marker = "<!-- alchemy-vps weekly check -->";
const end = "<!-- end of the weekly check -->";
const bot = "github-actions[bot]";

interface Run {
  repo: string;
  base: string;
  sha: string;
  link: string;
}

type GitHub = (path: string, method?: "GET" | "POST" | "PATCH", body?: object) => Promise<any>;

function github(repo: string, token: string): GitHub {
  return async (path, method = "GET", body) => {
    const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
      method,
      redirect: "error",
      body: body && JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2026-03-10",
      },
    });
    if (response.status === 404 && path === "git/ref/heads/" + branch) return;
    if (!response.ok) throw new Error(`GitHub returned ${response.status} for ${method} ${path}`);
    return response.json();
  };
}

/** GitHub's website saves edits with Windows line endings. */
const text = (item: any): string => (item?.body ?? "").replaceAll("\r\n", "\n");

const ours = (summary: string, link: string) => `${marker}\n\n${summary}\n\n${link}\n${end}`;

/** Replaces our part. What the owner wrote around it stays. */
function rewrite(item: any, block: string) {
  const old = text(item);
  const [from, to] = [old.indexOf(marker), old.indexOf(end)];
  return from < 0 || to < from ? block : old.slice(0, from) + block + old.slice(to + end.length);
}

/** Our open issue, or else one that the owner closed for exactly this. */
async function findIssue(api: GitHub, summary: string) {
  let closed;
  for (let page = 1; ; page++) {
    const items = await api(`issues?state=all&creator=github-actions%5Bbot%5D&per_page=100&page=${page}`);
    for (const item of items) {
      if (item.pull_request || item.user.login !== bot || !text(item).includes(marker)) continue;
      if (item.state === "open") return item;
      if (text(item).includes(summary)) closed ??= item;
    }
    if (items.length < 100) return closed;
  }
}

export async function report(api: GitHub, run: Run, p: Proposal, result: Outcome, root = ".") {
  const head = await api("git/ref/heads/" + run.base);
  if (head.object.sha !== run.sha)
    throw new Error("The base branch changed during the checks, so nothing was opened. Run it again.");
  const versions = `alchemy@${p.alchemy} and effect@${p.effect}`;
  const link = `[Check log](${run.link})`;

  if (result !== "pass") {
    const summary = `${versions} failed the following check. See the log.\n\n**${checks[result]}**`;
    const issue = await findIssue(api, summary);
    if (text(issue).includes(summary)) return; // also when the owner closed it
    const data = { title: "Check compatibility with " + versions, body: rewrite(issue, ours(summary, link)) };
    if (issue) await api("issues/" + issue.number, "PATCH", data);
    else await api("issues", "POST", data);
    return;
  }

  const owner = run.repo.split("/")[0];
  const title = "Test and use " + versions;
  const all: any[] = await api(`pulls?state=all&per_page=100&head=${encodeURIComponent(owner + ":" + branch)}`);
  const pr = all.find((p) => p.state === "open");
  if (!pr && all.some((p) => !p.merged_at && p.title === title))
    return console.log("The owner closed the pull request for these versions.");
  if (pr && (pr.user.login !== bot || pr.base.ref !== run.base || pr.head.repo.full_name !== run.repo))
    throw new Error("Someone else is using the update branch");
  const previous = (await api("git/ref/heads/" + branch))?.object.sha;
  const old = previous && (await api("git/commits/" + previous));
  if (old && !old.message.endsWith(marker)) throw new Error("The update branch has manual changes");

  const summary = `${versions} passed type checking, the guard, an upgrade, CLI deploys and builds on a disposable runner. Review the dependency and lockfile changes before merging. The other tests, such as releases, databases and static sites, do not start by themselves: push this branch to \`x86-64\` to run them.`;
  const files = { ...updates(root, p), "bun.lock": p.lock };
  const message = title + "\n\nChecked files: " + digest(JSON.stringify(files)) + "\n" + marker;
  if (pr && old?.message === message && text(pr).includes(summary)) return;
  const base = await api("git/commits/" + run.sha);
  const tree = await api("git/trees", "POST", {
    base_tree: base.tree.sha,
    tree: Object.entries(files).map(([path, content]) => ({ path, mode: "100644", type: "blob", content })),
  });
  const changed = old?.tree.sha !== tree.sha;
  if (changed) {
    // Always start with the tested base tree. Keep the old PR tip as a parent so we never force a ref.
    const parents = previous && previous !== run.sha ? [run.sha, previous] : [run.sha];
    const commit = await api("git/commits", "POST", { message, tree: tree.sha, parents });
    if (previous) await api("git/refs/heads/" + branch, "PATCH", { sha: commit.sha, force: false });
    else await api("git/refs", "POST", { ref: "refs/heads/" + branch, sha: commit.sha });
  }
  const data = { title, body: rewrite(pr, ours(summary, link)) };
  if (!pr) await api("pulls", "POST", { ...data, head: branch, base: run.base });
  else if (changed || !text(pr).includes(summary)) await api("pulls/" + pr.number, "PATCH", data);
}

if (import.meta.main) {
  const env = process.env;
  const temp = env.RUNNER_TEMP!;
  const p = proposal(join(temp, "proposed"), env.PROPOSAL_DIGEST!);
  const result = outcome(artifact(join(temp, "tested"), 16));
  const repo = env.GITHUB_REPOSITORY!;
  const link = `https://github.com/${repo}/actions/runs/${env.GITHUB_RUN_ID}`;
  await report(
    github(repo, env.GITHUB_TOKEN!),
    { repo, base: env.GITHUB_REF_NAME!, sha: env.GITHUB_SHA!, link },
    p,
    result,
  );
  if (result !== "pass") process.exitCode = 1;
}
