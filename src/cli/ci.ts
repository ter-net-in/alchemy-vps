// Keys for CI. They belong to a user of their own that can do one thing: reach hostd.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Connection, type SshTarget } from "../connection.ts";
import type { Identity } from "../protocol.ts";
import { remote } from "./ssh.ts";
import { confirm, Stop } from "./terminal.ts";

const USER = "avps-ci";
const HOME = "/var/lib/avps-ci"; // belongs to root: a CI key cannot add or change keys
const KEYS = `${HOME}/.ssh/authorized_keys`;
/**
 * Our tunnel needs port forwarding, but only to hostd's socket: not to other ports of the server, such as Caddy's admin
 * interface, and not to other sockets. `permitopen` also decides about sockets; the brackets are how a path gets past
 * its parser. sshd's manual does not say so, therefore `add` always tries the new key.
 */
const LIMITS = `restrict,port-forwarding,permitopen="[/run/avps/hostd.sock]:*",permitlisten="localhost:1",command="cat"`;

const asRoot = (target: SshTarget, script: string) =>
  remote(
    target,
    "bash -s",
    `set -euo pipefail\nif [ "$(id -u)" = 0 ]; then SUDO=; else SUDO="sudo -n"; fi\n$SUDO bash -s <<'AVPS_ROOT'\nset -euo pipefail\n${script}\nAVPS_ROOT\n`,
  );

function assertName(name: string | undefined): asserts name is string {
  if (!name || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(name))
    throw new Stop("Give the key a name with a-z, 0-9 and -, for example the name of the repository.");
}

const withoutKey = (name: string) =>
  `if [ -f ${KEYS} ]; then grep -v ' avps-ci:${name}$' ${KEYS} > ${KEYS}.new || true; chmod 0644 ${KEYS}.new; mv ${KEYS}.new ${KEYS}; fi`;

/** How `ssh` itself understands the destination, with the names from the SSH config filled in. */
function resolved({ destination, port }: SshTarget) {
  const r = spawnSync("ssh", ["-G", ...(port ? ["-p", String(port)] : []), destination], { encoding: "utf8" });
  const value = (key: string) => r.stdout.match(new RegExp(`^${key} (.*)$`, "m"))?.[1];
  const [host, number] = [value("hostname"), value("port") ?? "22"];
  if (!host) throw new Stop(`ssh does not understand ${destination}`);
  return {
    host,
    port: number,
    destination: number === "22" ? `${USER}@${host}` : `ssh://${USER}@${host}:${number}`,
    known: number === "22" ? host : `[${host}]:${number}`,
  };
}

export async function add(target: SshTarget, name: string | undefined, yes: boolean) {
  assertName(name);
  const folder = join(homedir(), ".ssh");
  const file = join(folder, `alchemy-vps-${name}`);
  if (existsSync(file)) throw new Stop(`${file} exists already. Remove it, or choose another name.`);
  const [state = "", hostKey = ""] = (
    await asRoot(
      target,
      `
[ -f /etc/avps/config.json ] && getent group avps >/dev/null && echo ready || echo not-ready
cat /etc/ssh/ssh_host_ed25519_key.pub 2>/dev/null || true
grep -c ' avps-ci:${name}$' ${KEYS} 2>/dev/null || true`,
    )
  ).split("\n");
  if (state !== "ready") throw new Stop(`Run \`alchemy-vps init ${target.destination}\` first.`);
  if (!/^ssh-ed25519 [A-Za-z0-9+/]+=*( |$)/.test(hostKey))
    // strict, because it is printed inside a command to copy
    throw new Stop("This server has no ed25519 host key.");

  console.log(`This will:
  - make a new key on this computer: ${file}
  - let it reach hostd on ${target.destination}, as the user ${USER}. It cannot run commands or reach anything else there
  - replace the key named "${name}" on the server, if there is one

Without server grants, this key can deploy, roll back and delete every app on the server.
With grants, also set ALCHEMY_VPS_TOKEN in CI for the stages it may use.
New code for an app can read that app's data.\n`);
  if (!yes && !(await confirm("Go ahead?"))) throw new Stop("Nothing was changed.");

  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const made = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `avps-ci:${name}`, "-f", file], {
    encoding: "utf8",
  });
  if (made.status !== 0) throw new Stop(`ssh-keygen failed: ${made.stderr.trim()}`);
  const publicKey = readFileSync(`${file}.pub`, "utf8").trim();
  rmSync(`${file}.pub`);
  const where = resolved(target);
  try {
    await asRoot(
      target,
      `
id ${USER} >/dev/null 2>&1 || useradd --system --gid avps --home-dir ${HOME} --no-create-home --shell /bin/sh ${USER}
[ "$(id -Gn ${USER})" = avps ] || { echo "the user ${USER} is in more groups than avps" >&2; exit 1; }
usermod -p '*' ${USER} # no password; some servers refuse accounts that are locked with "!"
install -d -m 0755 -o root -g root ${HOME} ${HOME}/.ssh
touch ${KEYS}
${withoutKey(name)}
echo '${LIMITS} ${publicKey}' >> ${KEYS}
chown root:root ${KEYS}; chmod 0644 ${KEYS}
sync -f ${KEYS}`,
    );
    // The real proof: reach hostd with the new key.
    const connection = new Connection({
      ...target,
      destination: where.destination,
      port: undefined,
      identityFile: file,
    });
    try {
      await connection.call<Identity>("GET", "/identity");
    } finally {
      connection.close();
    }
  } catch (e) {
    rmSync(file, { force: true });
    await asRoot(target, withoutKey(name)).catch(() => {});
    throw new Stop(
      `The new key does not work, so it was removed: ${(e as Error).message}\nDoes the server's SSH config allow the user ${USER}? Look for AllowUsers and AllowGroups in /etc/ssh/sshd_config.`,
    );
  }

  console.log(`The key works. In your repository, with GitHub's command line tool:

  gh secret set VPS_SSH_KEY < ${file}
  gh variable set VPS_SSH --body '${where.destination}'
  gh variable set VPS_KNOWN_HOSTS --body '${where.known} ${hostKey.split(" ").slice(0, 2).join(" ")}'
  gh secret set ALCHEMY_STATE_PASSPHRASE          # asks for it; the same one that you use here

Then remove the key from this computer: rm ${file}
If it ever leaks: alchemy-vps ci remove ${target.destination} ${name}`);
}

export async function list(target: SshTarget) {
  const names = (
    await asRoot(target, `[ -f ${KEYS} ] && sed -n 's/.* avps-ci:\\([a-z0-9-]*\\)$/\\1/p' ${KEYS} || true`)
  ).trim();
  console.log(names || "No CI keys.");
}

export async function remove(target: SshTarget, name: string | undefined, yes: boolean) {
  assertName(name);
  if ((await asRoot(target, `grep -qs ' avps-ci:${name}$' ${KEYS} && echo yes || echo no`)).trim() !== "yes")
    throw new Stop(`There is no key named "${name}".`);
  if (!yes && !(await confirm(`Remove the key "${name}"? CI jobs that use it can no longer deploy.`)))
    throw new Stop("Nothing was changed.");
  // Also cuts open connections. Jobs that use another key connect again by themselves.
  await asRoot(target, `${withoutKey(name)}\nsync -f ${KEYS}\npkill -KILL -u ${USER} || true`);
  console.log(`The key "${name}" no longer works.`);
}
