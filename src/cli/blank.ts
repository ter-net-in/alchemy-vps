import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { SshTarget } from "../connection.ts";
import { CADDY, EMPTY_CADDYFILE } from "./server-files.ts";
import { remote, withHostKey } from "./ssh.ts";
import { confirm, Stop } from "./terminal.ts";

const script = (name: string) => readFileSync(new URL(`./blank/${name}.sh`, import.meta.url), "utf8");

const fresh = ["-S", "none", "-o", "PreferredAuthentications=publickey"];

const login = (target: SshTarget, input: string, command = "bash -s") => remote(target, command, input, false, fresh);

const access = () => `
if [ ! -e "$state/secured" ]; then
  write "$state/access" 0700 <<'ACCESS'
${script("access")}
ACCESS
  write "$unit" <<'UNIT'
[Unit]
Description=alchemy-vps incoming traffic
DefaultDependencies=no
After=local-fs.target
Before=network-pre.target docker.service
Wants=network-pre.target

[Service]
Type=oneshot
ExecStart=/bin/bash /etc/avps-blank/access boot
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
fi
`;

export async function prepareBlank(root: SshTarget, yes: boolean) {
  if (!/^(ssh:\/\/)?root@[^@]+$/.test(root.destination)) throw new Stop("Use --blank with root@host and a public key.");
  const deploy = { ...root, destination: root.destination.replace("root@", "deploy@") };
  const check = script("check");
  const answer = await withHostKey(root, () =>
    login(root, `${check}\necho "$identity"\nif [ -e "$state/done" ]; then echo done; fi\n`),
  );
  const [identity = "", status] = answer.trim().split("\n");
  if (!/^(ubuntu 24\.04|debian 13) (arm64|amd64) \d{1,5} SHA256:[a-zA-Z0-9+/]{43}$/.test(identity))
    throw new Stop("Could not identify the system and root login key.");
  const [os, version, arch, port] = identity.split(" ");
  if (status === "done")
    console.log("The empty server setup is complete. Checking both logins and running init again.");
  else
    console.log(`On ${root.destination} (${os} ${version}, ${arch}), --blank will:
  - create deploy with just your login key, without sudo or Docker access
  - install Docker Engine and Buildx from Docker's signed repository
  - enable daily security updates without automatic reboots, cap the journal and add 512 MiB swap below 2 GiB RAM if there is none
  - test new root and deploy logins, disable SSH passwords and filter IPv4 and IPv6
  - allow SSH on TCP ${port}, HTTP on TCP 80 and HTTPS on TCP and UDP 443. Other incoming connections, including Docker publishes, will be blocked
  - run init as root to install Caddy, Bun and hostd, and give deploy access to hostd

Use only a new server. The checks cannot find every kind of data. A retry keeps completed steps.\n`);
  if (status !== "done" && !yes && !(await confirm("Prepare this empty server?")))
    throw new Stop("Nothing was changed.");

  const step = async (name: string, action: string) => {
    console.log(`  ${name}…`);
    // Parse the entire block before making changes. No installer can read the rest of the script as its input.
    await login(
      root,
      `{
${check}
[ "$identity" = '${identity}' ] || die "The server or the login key changed."
${script("setup")}
${action}
} </dev/null
`,
      "flock -w 10 /run/avps-blank.lock bash -s",
    );
  };

  const verify = async () => {
    const who = await login(deploy, "id -un\n");
    if (who.trim() !== "deploy") throw new Stop("The new connection did not sign in as deploy.");
    await login(root, `${check}\n[ "$identity" = '${identity}' ]\n`);
  };

  if (status === "done") {
    await verify();
    const repaired = await login(root, "flock -w 10 /run/avps-blank.lock bash /etc/avps-blank/access repair\n");
    if (repaired.includes("repaired")) console.log("The firewall rules were missing. They are back.");
    return { deploy };
  }
  const token = randomBytes(16).toString("hex");
  try {
    await step("Preparing deploy", "account");
    await step("Installing system packages", "packages");
    await step("Installing Docker", "dockerPackages");
    await step("Setting updates and journal limits", "updates");
    await step("Checking swap", "swap");
    await verify();
    await step("Testing SSH and firewall settings", `${access()}\nbash "$state/access" try ${token}`);
    await verify();
    await step("Saving the tested settings", `bash "$state/access" commit ${token}\nmark init`);
  } catch (e) {
    await login(
      root,
      `if [ -f /run/avps-blank-pending ]; then flock /run/avps-blank.lock bash /etc/avps-blank/access undo ${token}; fi\n`,
    ).catch(() => {});
    throw new Stop(
      `--blank stopped. ${(e as Error).message}\nThe server rolls back unconfirmed SSH and firewall changes within about a minute. Run the same command to resume.`,
    );
  }
  // Only an interrupted first install can leave our initial file or stopped container behind.
  await step(
    "Checking for an interrupted Caddy start",
    `
if [ -e /etc/caddy/Caddyfile ]; then
  cmp -s /etc/caddy/Caddyfile - <<'CADDYFILE' || busy "an edited Caddyfile"
${EMPTY_CADDYFILE}CADDYFILE
fi
if docker inspect '${CADDY.container}' >/dev/null 2>&1; then
  [ "$(docker inspect -f '{{.Config.Image}} {{index .Config.Labels "avps.caddy"}}' '${CADDY.container}')" = '${CADDY.image} ${CADDY.version}' ] || busy "another Caddy container"
  if [ "$(docker inspect -f '{{.State.Running}}' '${CADDY.container}')" != true ]; then docker start '${CADDY.container}'; fi
  curl -fsS --retry 5 --retry-connrefused --retry-delay 1 --max-time 2 http://localhost:2019/config/ >/dev/null
fi`,
  );
  return { deploy, finish: () => step("Finishing setup", "mark done") };
}
