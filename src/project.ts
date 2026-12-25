import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { validProject } from "./protocol.ts";

// Never put a remote in an argument or an error. Even git's stderr can contain credentials.
function git(...args: string[]) {
  const r = spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  if (r.status === 0) return r.stdout.trimEnd();
}

/** HTTPS, ssh:// and git@host:path for the same repository agree, including in shallow checkouts. */
function repository(remote: string) {
  const scp = remote.match(/^(?:[^/@:]+@)?([^/:]+):(.+)$/);
  let url: URL;
  try {
    url = new URL(!remote.includes("://") && scp ? `ssh://${scp[1]}/${scp[2]}` : remote);
  } catch {
    return;
  }
  if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol) || !url.hostname) return;
  const port = url.port && !(url.protocol === "ssh:" && url.port === "22") ? `:${url.port}` : "";
  // GitHub, GitLab and others ignore case. Git also accepts git@host:/path.
  const path = url.pathname
    .toLowerCase()
    .replace(/^\/+/, "/")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  if (path) return `${url.hostname.toLowerCase()}${port}${path}`;
}

export function projectId(project?: string) {
  if (project !== undefined) {
    if (!validProject(project))
      throw new Error(
        "Give Vps.host a public project name of up to 96 letters, digits, dots, underscores, slashes or hyphens, starting with a letter or digit.",
      );
    return project;
  }

  const prefix = git("rev-parse", "--show-prefix");
  const remote = git("remote", "get-url", "origin");
  let source = remote && repository(remote);
  // A local clone or a bundle has no portable URL. A shallow boundary is not the first commit.
  if (!remote || /^(\/|\.\.?\/|file:\/\/)/.test(remote)) {
    if (git("rev-parse", "--is-shallow-repository") === "false") {
      const root = git("rev-list", "--max-parents=0", "HEAD");
      if (root && /^[a-f0-9]{40,64}$/.test(root)) source = `root:${root}`;
    }
  }
  if (prefix === undefined || !source)
    throw new Error('Cannot identify this Git project. Set a public name in Vps.host({ project: "my-project", ... }).');
  return (
    "git-" +
    createHash("sha256")
      .update(JSON.stringify([source, prefix]))
      .digest("hex")
      .slice(0, 32)
  );
}
