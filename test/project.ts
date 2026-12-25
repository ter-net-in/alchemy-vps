// A project folder on this Mac, with two ways to deploy it: from here, as a person does, and with its GitHub workflow.
// `act` runs the workflow in the second VM, which is a stand-in for GitHub's runner.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, IP, target } from "./lib.ts";

const RUNNER = process.env.RUNNER_VM ?? "avps2";
export const dir = mkdtempSync(join(tmpdir(), "avps-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
/** This laptop, with the test server's key instead of the user's own SSH settings. */
export const home = join(dir, "home");
const bin = join(dir, "bin");
mkdirSync(home);
mkdirSync(bin);

writeFileSync(
  join(dir, "ssh_config"),
  `Host *\n  IdentityFile ${target.identityFile}\n  UserKnownHostsFile ${target.knownHostsFile}\n`,
);

writeFileSync(join(bin, "ssh"), `#!/bin/sh\nexec /usr/bin/ssh -F ${dir}/ssh_config "$@"\n`);
chmodSync(join(bin, "ssh"), 0o755);

export const good = async (run: Promise<{ code: number; text: string }>) => {
  const r = await run;
  assert(r.code === 0, `it failed:\n${r.text.slice(-3000)}`);
  return r.text;
};

export const runner = (script: string, input = "") => {
  const p = Bun.spawnSync(
    ["limactl", "shell", "--workdir", "/", RUNNER, "--", "sudo", "-u", "runner", "-H", "bash", "-c", script],
    { stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe", env: process.env as Record<string, string> },
  );
  return { code: p.exitCode, text: p.stdout.toString() + p.stderr.toString() };
};

/** The two VMs cannot see each other. The runner takes the way through this Mac, so it also sees another SSH port. */
const port = Bun.spawnSync(["limactl", "list", process.env.VM ?? "avps", "--format", "{{.SSHLocalPort}}"])
  .stdout.toString()
  .trim();

export class Project {
  readonly folder: string;
  readonly env: Record<string, string>;

  constructor(
    readonly name: string,
    secrets: Record<string, string>,
  ) {
    this.folder = join(dir, name);
    this.env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      USER: "laptop",
      TERM: "dumb",
      ALCHEMY_TELEMETRY_DISABLED: "1",
      VPS_SSH: `deploy@${IP}`,
      ...secrets,
    };
  }

  async run(cmd: string[], where = ".") {
    const p = Bun.spawn(cmd, {
      cwd: join(this.folder, where),
      env: this.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { code, text: out + err };
  }

  git(...args: string[]) {
    return good(this.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args]));
  }

  async commit(message: string) {
    await this.git("add", "-A");
    await this.git("commit", "-qm", message);
  }

  edit(file: string, from: string, to: string) {
    const path = join(this.folder, file),
      text = readFileSync(path, "utf8");
    assert(text.includes(from), `${file} does not contain "${from}"`);
    writeFileSync(
      path,
      text.replace(from, () => to),
    );
  }

  /** Pushes the current commit to the runner and runs this project's workflow there. */
  async workflow({
    knownHosts,
    secrets,
    flags = "",
  }: {
    knownHosts: string;
    secrets: Record<string, string>;
    flags?: string;
  }) {
    await this.git("bundle", "create", "-q", join(dir, "push"), "main");
    const code = runner(
      `rm -rf ~/${this.name} ~/push; base64 -d > ~/push && git clone -q -b main ~/push ~/${this.name}`,
      readFileSync(join(dir, "push")).toString("base64"),
    );
    assert(code.code === 0, code.text);
    const values = Object.entries(secrets).map(
      ([name, value]) => `export ${name}=$(echo ${Buffer.from(value).toString("base64")} | base64 -d)\n`,
    );
    const act = `cd ~/${this.name} && act push -W .github/workflows/deploy.yml -P ubuntu-latest=-self-hosted --insecure-secrets ${Object.keys(
      secrets,
    )
      .map((s) => `-s ${s}`)
      .join(
        " ",
      )} --var VPS_SSH=ssh://avps-ci@192.168.5.2:${port} --var VPS_KNOWN_HOSTS="[192.168.5.2]:${port} ${knownHosts.split(" ").slice(1).join(" ")}" ${flags} 2>&1`;
    const p = Bun.spawn(
      ["limactl", "shell", "--workdir", "/", RUNNER, "--", "sudo", "-u", "runner", "-H", "bash", "-s"],
      { stdin: new Blob([...values, act]), stdout: "pipe", stderr: "pipe" },
    );
    const [text, exit] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    return { code: exit, text };
  }
}
