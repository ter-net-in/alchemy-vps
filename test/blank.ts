// Run through test/blank.sh. After provisioning, even the administrator takes the external route.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { CADDY } from "../src/cli/server-files.ts";
import { Connection, sshArguments } from "../src/connection.ts";
import type { HeldLease, OpView } from "../src/protocol.ts";
import { assert, IP, run, sleep, vm, VM, WORK } from "./lib.ts";

assert(["avps-blank", "avps-blank-debian"].includes(VM), "Use test/blank.sh");
const ubuntu = VM === "avps-blank";
const port = ubuntu ? 2222 : 22;
const dir = `${WORK}/${VM}`;
mkdirSync(dir, { recursive: true });
const identityFile = `${dir}/key`;
const knownHostsFile = `${dir}/known_hosts`;
const root = { destination: `root@${IP}`, port, identityFile, knownHostsFile };
const deploy = { ...root, destination: `deploy@${IP}` };

const ssh = (command: string, target = root) =>
  run(["ssh", "-S", "none", ...sshArguments(target), target.destination, command]);

async function ok(p: ReturnType<typeof run>) {
  const r = await p;
  assert(r.code === 0, r.text);
  return r.text.trim();
}

const admin = (command: string) => ok(ssh("set -e; " + command));

async function provision() {
  const addr = await vm(
    "test -e /etc/avps-test-blank && ip -o -4 addr show dev lima0 | awk '{print $4}' | cut -d/ -f1",
  );
  assert(addr === IP && IP.startsWith("192.168."), "wrong test VM address");
  for (const key of ["key", "other", "wrong"]) {
    if (!existsSync(`${dir}/${key}`))
      await ok(run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", key, "-f", `${dir}/${key}`]));
  }
  const pub = (name: string) => readFileSync(`${dir}/${name}.pub`, "utf8");
  const hostKey = await vm("cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub");
  writeFileSync(knownHostsFile, `${port === 22 ? IP : `[${IP}]:${port}`} ${hostKey}\n`);
  await vm(
    `set -e
    install -d -m 0700 /root/.ssh
    install -m 0600 /dev/stdin /root/.ssh/authorized_keys
    echo 'PasswordAuthentication yes' > /etc/ssh/sshd_config.d/01-test.conf
    ${
      ubuntu
        ? `printf 'Port 22\\nPort 2222\\n' >> /etc/ssh/sshd_config.d/01-test.conf
    systemctl daemon-reload; systemctl restart ssh.socket ssh.service`
        : `systemctl reload ssh
    (umask 077; dd if=/dev/zero of=/existing bs=1M count=64 status=none)
    mkswap /existing; swapon /existing; echo '/existing none swap sw 0 0' >> /etc/fstab`
    }`,
    pub("other") + pub("key"),
  );
  await admin("sshd -T | grep -qx 'passwordauthentication yes'");
}

// Only this process uses this SSH wrapper. Break the real remote script without shipping test hooks.
writeFileSync(
  `${dir}/ssh`,
  `#!/bin/bash
if [[ "\${!#}" != *"bash -s" ]]; then exec /usr/bin/ssh "$@"; fi
awk -v after="$AFTER" -v insert="$INSERT" '{print; if (after != "" && $0 ~ after) print insert}' | /usr/bin/ssh "$@"
`,
  { mode: 0o755 },
);

const init = (after = "", insert = "", key = identityFile, yes = true) =>
  run(
    [
      "bun",
      "bin/alchemy-vps.ts",
      "init",
      root.destination,
      "--blank",
      "-p",
      String(port),
      "-i",
      key,
      "--known-hosts",
      knownHostsFile,
      ...(yes ? ["--yes"] : []),
    ],
    after ? { PATH: `${dir}:${process.env.PATH}`, AFTER: after, INSERT: insert } : {},
  );

async function refuse(p: ReturnType<typeof run>, why: RegExp) {
  const r = await p;
  assert(r.code !== 0 && why.test(r.text), `Expected ${why}, got ${r.code}: ${r.text}`);
}

async function refusals() {
  await refuse(init("", "", `${dir}/wrong`), /Permission denied/);
  const plan = await init("", "", identityFile, false);
  assert(plan.code !== 0 && plan.text.includes(`TCP ${port}`) && plan.text.includes("Nobody can answer"), plan.text);
  for (const path of [
    "/opt/project",
    "/srv/site",
    "/var/www",
    "/root/.env",
    "/home/owner",
    "/var/lib/docker",
    "/etc/nginx",
    "/etc/caddy",
  ]) {
    await admin(`mkdir ${path}; touch ${path}/data`);
    await refuse(init(), /not empty/);
    await admin(`rm ${path}/data; rmdir ${path}; test ! -e /etc/avps-blank; ! id deploy`);
  }
  await admin(
    "systemd-run -q --unit=test-udp python3 -c 'import socket,time; s=socket.socket(type=socket.SOCK_DGRAM); s.bind((\"\",1194)); time.sleep(999)'; sleep 1",
  );
  await refuse(init(), /listening UDP/);
  await admin("systemctl stop test-udp; ip link add wg-test type wireguard; ip link set wg-test up");
  await refuse(init(), /listening UDP/);
  await admin("ip link del wg-test; touch /root/.bash_history"); // somebody signed in once, which is fine
  console.log("PASS refusal without approval, wrong key and ten occupied servers");
}

/** `cut`: after a power cut one line may stay behind, which includes a file that is gone and so does nothing. */
async function logins(secured: boolean, cut = false) {
  assert((await admin("id -un")) === "root", "root locked out");
  assert((await ok(ssh("id -un", deploy))) === "deploy", "deploy locked out");
  await refuse(ssh("true", { ...deploy, identityFile: `${dir}/other` }), /Permission denied/);
  await admin(`sshd -T | grep -qx 'passwordauthentication ${secured ? "no" : "yes"}'
    ${secured ? "sshd -T | grep -qx 'kbdinteractiveauthentication no'" : `${cut ? "test ! -e /run/avps-blank.conf" : "test ! -e /etc/ssh/sshd_config.d/00-avps.conf"}; if iptables -S AVPS-INPUT || ip6tables -S AVPS-INPUT; then exit 1; fi`}`);
}

async function interrupt(after: string, secured = false) {
  await refuse(init(after, "echo 'interrupted for test' >&2; kill -KILL $$"), /interrupted for test/);
  await logins(secured);
  console.log("PASS recovered logins after", after);
}

async function breaks() {
  await refuse(init("^  mark user$", "echo interrupted-before-user >&2; kill -KILL $$"), /interrupted-before-user/);
  await admin("test ! -e /etc/ssh/sshd_config.d/00-avps.conf; ! id deploy");
  await interrupt("^account$");
  await admin("touch /root/notes"); // the owner looks around before trying again
  await refuse(init("", "", `${dir}/other`), /original root key/);
  await interrupt("^packages$");
  await refuse(init("curl .*url/gpg", 'echo bad >> "$state/docker.asc"'), /signing key did not match/);
  await admin("test ! -e /etc/apt/sources.list.d/docker.sources");
  await interrupt("^  apt install .*docker-ce ");
  await interrupt("^dockerPackages$");
  await interrupt("^updates$");
  await interrupt("^  grep -q .* /proc/swaps .* swapon ");
  await interrupt("^swap$");
  await refuse(
    init("^swap$", "echo 'DenyUsers deploy' > /etc/ssh/sshd_config.d/02-test.conf; systemctl reload ssh"),
    /Permission denied/,
  );
  await admin("test ! -e /etc/avps-blank/access; rm /etc/ssh/sshd_config.d/02-test.conf; systemctl reload ssh");
  await logins(false);
  await interrupt("^    firewall$");
  await interrupt("^    systemctl reload ssh$");
  await refuse(
    init("^    printf .*PasswordAuthentication", 'echo InvalidTestDirective >> "$trial"'),
    /Bad configuration option|bad configuration options/i,
  );
  await logins(false);
  await refuse(
    init("^    printf .*PasswordAuthentication", 'echo "DenyUsers deploy" >> "$trial"'),
    /Permission denied/,
  );
  await logins(false);
  // Even the client cannot get back in to undo this one. The independent timer must do it.
  await refuse(init("^    printf .*PasswordAuthentication", 'echo "DenyUsers root" >> "$trial"'), /Permission denied/);
  assert((await ssh("true")).code !== 0, "root was supposed to be denied during the trial");
  for (let i = 0; (await ssh("true")).code !== 0; i++) {
    assert(i < 35, "watchdog did not undo the broken SSH change");
    await sleep(2000);
  }
  await logins(false);
  console.log("PASS broken signing key, deploy and root logins, and unattended rollback");
  const before = await admin("cat /proc/sys/kernel/random/boot_id");
  await init("^    systemctl reload ssh$", "sync; echo b > /proc/sysrq-trigger");
  await rebooted(before);
  await logins(false, true);
  console.log("PASS power cut while the new SSH settings were on trial");
  await interrupt('^bash .*access" commit ', true);
  await interrupt("^mark init$", true);
  await interrupt("^mv -T /etc/caddy/Caddyfile.new", true);
  await interrupt("^install -d -m 0755 /opt/avps ", true);
  await admin("docker stop avps-caddy");
  await interrupt("^  mv -T /opt/avps/bun-", true);
  await interrupt("^mv /opt/avps/hostd.js.new", true);
  await interrupt("^mv -T /etc/avps/config.json.new", true);
  await interrupt("^systemctl enable -q avps-hostd$", true);
  await interrupt("^mark done$", true);
}

async function rebooted(before: string) {
  for (let i = 0; ; i++) {
    await sleep(2000);
    const r = await ssh("cat /proc/sys/kernel/random/boot_id");
    if (r.code === 0 && r.text.trim() !== before) return;
    assert(i < 40, "server did not come back");
  }
}

async function release() {
  const api = new Connection(deploy);
  try {
    const ref = { stack: "Blank", stage: "prod", app: "web" };
    const held = await api.call<HeldLease>("POST", "/lease", { stack: ref.stack, stage: ref.stage });
    api.leases.set(ref.stage, held);
    const spec = {
      domain: "blank.localhost",
      image: CADDY.image,
      port: 80,
      health: "/",
      healthSeconds: 10,
      strategy: "replace",
      env: {},
      secrets: {},
      volumes: [],
    };
    let op = await api.call<OpView>("POST", "/apps/release", { key: crypto.randomUUID(), ref, spec });
    while (!op.settled) op = await api.call<OpView>("GET", `/ops/${op.id}`);
    assert(op.phase === "succeeded", JSON.stringify(op));
    await api.call("POST", "/lease/release", held);
  } finally {
    api.close();
  }
}

async function outside() {
  const v6 = await admin("ip -6 -o addr show dev lima0 scope global | awk 'NR==1 {print $4}' | cut -d/ -f1");
  assert(v6.includes(":"), "no IPv6 on lima0");
  await admin(`for p in 8123 8173; do
    for host in 127.0.0.1 '[::1]'; do curl -fsS --noproxy '*' "http://$host:$p/" >/dev/null; done
  done`);
  for (const host of [IP, v6]) {
    const address = host.includes(":") ? `[${host}]` : host;

    const curl = (protocol: string, port: number) =>
      run([
        "curl",
        "--noproxy",
        "*",
        "-ksS",
        "-m",
        "5",
        "--resolve",
        `blank.localhost:${port}:${address}`,
        "-i",
        `${protocol}://blank.localhost/`,
      ]);

    assert((await ok(curl("https", 443))).includes("<title>Caddy works!</title>"), `wrong HTTPS body on ${host}`);
    assert((await ok(curl("http", 80))).includes("308"), `no redirect on ${host}`);
    const reachable = async (p: number) => (await run(["nc", "-G", "1", "-z", host, String(p)])).code === 0;
    assert(await reachable(port), `SSH on ${host} is blocked`);
    for (const blocked of [8123, 8173, ...(port === 22 ? [] : [22])])
      assert(!(await reachable(blocked)), `${host} exposes ${blocked}`);
  }
  for (const [host, tables] of [
    [IP, "iptables"],
    [v6, "ip6tables"],
  ] as const) {
    const accepted = async () => Number(await admin(`${tables} -nvxL AVPS-INPUT | awk '/udp dpt:443/ {print $1}'`));
    const was = await accepted();
    await run(["bash", "-c", `echo hi | nc -u -w 1 ${host} 443`]);
    assert((await accepted()) > was, `UDP 443 on ${host} is blocked`);
  }
  await admin(`docker network inspect test-own >/dev/null 2>&1 || docker network create test-own >/dev/null
    docker run --rm --network test-own '${CADDY.image}' wget -q -T 10 -O /dev/null https://download.docker.com/`);
  console.log(
    "PASS IPv4 and IPv6 SSH, HTTP and live HTTPS, host listener and Docker publish blocked, containers reach the internet",
  );
}

async function firewall() {
  const open = async (p: number) => (await run(["nc", "-G", "1", "-z", IP, String(p)])).code === 0;
  await admin(
    "systemctl restart avps-firewall; for t in iptables ip6tables; do $t -D INPUT -j AVPS-INPUT; $t -D DOCKER-USER -j AVPS-FORWARD; done",
  );
  assert((await open(8123)) && (await open(8173)), "the rules were supposed to be gone");
  assert((await ok(init())).includes("They are back"), "init did not notice that the rules were gone");
  assert(!(await open(8123)) && !(await open(8173)), "the rules did not come back");
  // The documented way to move SSH: open the new port first.
  await admin("printf 'nonsense\\n8123\\n' > /etc/avps-blank/ports; systemctl restart avps-firewall");
  assert((await open(8123)) && !(await open(8173)) && (await open(port)), "the opened port is not the only change");
  await admin("rm /etc/avps-blank/ports; systemctl restart avps-firewall");
  assert(!(await open(8123)), "the port stayed open");
  console.log("PASS firewall restarts, is repaired, and opens a port of the owner");
}

async function settings() {
  await admin(`set -E; trap 'echo "check failed: $BASH_COMMAND" >&2' ERR
    test "$(id -Gn deploy | tr ' ' '\\n' | sort | xargs)" = 'avps deploy'
    if runuser -u deploy -- sudo -n true || runuser -u deploy -- docker ps; then echo "deploy has admin rights" >&2; exit 1; fi
    grep -qx 'Signed-By: /etc/apt/keyrings/docker.asc' /etc/apt/sources.list.d/docker.sources
    docker buildx version
    systemctl is-enabled avps-firewall
    systemctl is-active -q apt-daily.timer
    systemctl is-active -q apt-daily-upgrade.timer
    apt-config dump | grep -q 'Unattended-Upgrade::Automatic-Reboot "false"'
    apt-config dump | grep -q 'APT::Periodic::Unattended-Upgrade "1"'
    systemd-analyze cat-config systemd/journald.conf | grep -qx 'SystemMaxUse=128M'
    test "$(wc -l < /proc/swaps)" -eq 2
    grep -q '^/${ubuntu ? "swap.avps" : "existing"}' /proc/swaps`);
}

async function checkServer() {
  const first = await ok(init());
  const id = first.match(/serverId: "(vps_\w+)"/)?.[1];
  assert(id && first.includes(`Use ${deploy.destination}`) && first.includes(`"port":${port}`), first);
  await logins(true);
  await settings();
  await release();
  const second = await ok(init());
  assert(second.includes(id) && second.includes("Everything is in place already"), second);
  console.log("PASS same server, second init after deploy, updates, swap, journal and account rights");
  await admin(`docker run --name publish --restart always -d -p 8173:80 '${CADDY.image}'
    systemd-run -q --unit=test-http python3 -m http.server 8123 --bind ::
    sleep 1`);
  await outside();
  await firewall();
  const bootId = await admin("cat /proc/sys/kernel/random/boot_id");
  await ssh("systemctl reboot");
  await rebooted(bootId);
  for (let i = 0; (await ssh("systemctl is-active -q avps-hostd")).code !== 0; i++) {
    assert(i < 40, "hostd did not come back");
    await sleep(2000);
  }
  await logins(true);
  await settings();
  await admin(`systemctl is-active -q avps-firewall
    systemd-run -q --unit=test-http python3 -m http.server 8123 --bind ::; sleep 1`);
  await outside();
  console.log("PASS reboot", VM);
}

await provision();
await refusals();
if (ubuntu) await breaks();
await checkServer();
