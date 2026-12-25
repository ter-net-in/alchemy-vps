// `alchemy-vps init` on the second VM: what it refuses, what it changes, and that it can be repeated.
//   VM=avps2 VM_IP=192.168.64.3 bun test/init.ts
import { readFileSync, writeFileSync } from "node:fs";
import { assert, cli, CONTAINER, IP, MODE, OWNER, plainVps, REPO, run, suite, target, vm, WORK } from "./lib.ts";

const init = (...args: string[]) => cli("init", ...args, ...(MODE === "host" ? ["--host-caddy"] : []));

const plain = (mode = MODE) => plainVps(readFileSync(`${WORK}/key.pub`, "utf8").trim(), mode);

/** Every file under the folders that init could touch, with its content, mode and owner. */
const fingerprint = () =>
  vm(
    "(find /etc /opt/avps* /var/lib/avps /home/owner -xdev -type f -not -name '*.lock' -print0 2>/dev/null | sort -z | xargs -0 stat -c '%n %a %U %G'; find /etc /opt/avps* /var/lib/avps /home/owner -xdev -type f -print0 2>/dev/null | sort -z | xargs -0 sha256sum) | sha256sum",
  );

async function refuses(why: RegExp, ...args: string[]) {
  const before = await fingerprint();
  const r = await init(...args);
  assert(r.code !== 0 && why.test(r.text), `expected ${why}, got (${r.code}):\n${r.text}`);
  assert((await fingerprint()) === before, `${why}: something on the server changed`);
}

const caddyfile = () => vm("cat /etc/caddy/Caddyfile");

const hasCaddy = async () => (await vm("command -v caddy || ls /usr/bin/caddy.off 2>/dev/null || true")) !== "";

await suite("init", {
  async "1-server-without-docker"() {
    if (await hasCaddy()) return "skipped: this server has Docker and Caddy already; run this one on a fresh VM";
    await vm(
      "touch /etc/avps-test-vm; id deploy >/dev/null 2>&1 || useradd -m -s /bin/bash deploy; echo 'deploy ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/deploy; install -d -m 0700 -o deploy -g deploy /home/deploy/.ssh; install -m 0600 -o deploy -g deploy /dev/stdin /home/deploy/.ssh/authorized_keys",
      readFileSync(`${WORK}/key.pub`, "utf8"),
    );
    await refuses(/Docker is not installed[\s\S]*Nothing was changed/, "--yes");
    return "refused";
  },

  async "2-provision"() {
    if (!(await hasCaddy()))
      await vm(
        "systemctl disable -q --now leased leased-other 2>/dev/null; cat > /tmp/provision.sh; bash /tmp/provision.sh >/tmp/provision.log 2>&1 || { tail -5 /tmp/provision.log >&2; exit 1; }",
        readFileSync(`${REPO}/experiments/vm/provision.sh`, "utf8"),
      );
    await plain();
    return await vm("docker version --format '{{.Server.Version}}'; caddy version");
  },

  async "3-host-key"() {
    const [good, own] = [target.knownHostsFile, `${WORK}/known_hosts.test`];

    const withHosts = (file: string) =>
      run([
        "bun",
        "bin/alchemy-vps.ts",
        "init",
        target.destination,
        "-i",
        target.identityFile,
        "--known-hosts",
        file,
        "--yes",
      ]);

    writeFileSync(own, "");
    const unknown = await withHosts(own);
    assert(unknown.code !== 0 && /key is not known yet/.test(unknown.text), unknown.text);
    const line = readFileSync(good, "utf8")
      .split("\n")
      .find((l) => l && !l.startsWith(`${IP} `));
    assert(line, "this test needs the key of another server in known_hosts");
    writeFileSync(own, line.replace(/^\S+/, IP) + "\n");
    const changed = await withHosts(own);
    assert(changed.code !== 0 && !/hostd .* answers/.test(changed.text), changed.text);
    return "an unknown or changed key stops init when nobody can confirm it";
  },

  async "4-unsupported-setups"() {
    await plain();
    const original = await caddyfile();

    const withCaddyfile = async (text: string, why: RegExp) => {
      await vm("cat > /etc/caddy/Caddyfile; systemctl reset-failed caddy; systemctl restart caddy || true", text);
      await refuses(why, "--yes");
    };

    await withCaddyfile("{\n\tadmin off\n}\nhttp://x.test {\n\trespond x\n}\n", /admin interface is off or moved/);
    await withCaddyfile(
      "{\n\tadmin localhost:2999\n}\nhttp://x.test {\n\trespond x\n}\n",
      /admin interface is off or moved/,
    );
    await withCaddyfile("http://127.0.0.1:2020 {\n\trespond mine\n}\n", /port 2020 is used by caddy/);
    await vm("cat > /etc/caddy/Caddyfile; systemctl reset-failed caddy; systemctl restart caddy", original + "\n");
    await vm("echo 'oops {' >> /etc/caddy/Caddyfile");
    await refuses(/Caddyfile has an error/, "--yes");
    await vm("sed -i '$d' /etc/caddy/Caddyfile");
    if (CONTAINER) {
      const compose = (await vm(`cat ${OWNER}/docker-compose.yml`)) + "\n";
      const up = "docker compose up -d caddy 2>&1; sleep 1";

      const withCompose = async (from: string, to: string, why: RegExp) => {
        assert(compose.includes(from), `no ${from} in the Compose file`);
        await vm(`cd ${OWNER}; cat > docker-compose.yml; ${up}`, compose.replace(from, to));
        await refuses(why, "--yes");
      };

      await withCompose("--config /etc/caddy/Caddyfile", "--resume --config /etc/caddy/Caddyfile", /--resume/);
      await withCompose(
        "caddy run --config /etc/caddy/Caddyfile",
        "caddy run --config /etc/caddy/../caddy/Caddyfile",
        /does not start from \/etc\/caddy\/Caddyfile/,
      );
      await withCompose("network_mode: host", "ports: ['80:80', '443:443']", /its own network.*network_mode: host/);
      await withCompose(
        "      - ./Caddyfile:/etc/caddy/Caddyfile:ro\n",
        "",
        /Caddyfile of the container caddy-proxy-caddy-1 is not a file on this server/,
      );
      await withCompose(
        "      - /etc/caddy/avps:/etc/caddy/avps:ro\n",
        "",
        /cannot see our routes yet[\s\S]*service "caddy" in \/home\/owner\/caddy-proxy\/docker-compose.yml:\n\n      volumes:\n        - \/etc\/caddy\/avps:\/etc\/caddy\/avps:ro[\s\S]*`docker compose up -d caddy` in \/home\/owner\/caddy-proxy,/,
      );
      await vm(
        `cd ${OWNER}; cat > docker-compose.yml; ${up}; mv Caddyfile old; (cat old; echo "# new") > Caddyfile`,
        compose,
      );
      await refuses(/still reads an older \/home\/owner\/caddy-proxy\/Caddyfile.*Restart caddy-proxy-caddy-1/, "--yes");
      await vm(`cd ${OWNER}; mv old Caddyfile; systemctl restart caddy`);
    } else {
      await vm(
        "install -d /etc/systemd/system/caddy.service.d; printf '[Service]\\nExecStart=\\nExecStart=/usr/bin/caddy run --environ --resume\\n' > /etc/systemd/system/caddy.service.d/own.conf; systemctl daemon-reload; systemctl reset-failed caddy; systemctl restart caddy",
      );
      await refuses(/--resume/, "--yes");
      await vm(
        "rm /etc/systemd/system/caddy.service.d/own.conf; systemctl daemon-reload; systemctl reset-failed caddy; systemctl restart caddy",
      );
    }
    if (!CONTAINER) {
      await vm("systemctl stop caddy");
      await refuses(/Caddy is installed, but its service is not running \(it is "inactive"\)/, "--yes");
      await vm("systemctl start caddy");
    }
    await vm("rm /etc/sudoers.d/deploy");
    await refuses(/may use sudo without a password/, "--yes");
    await vm("echo 'deploy ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/deploy");
    // One site written without braces: our import line would become part of it. init must notice and put the file back.
    await vm(
      "cat > /etc/caddy/Caddyfile; systemctl reset-failed caddy; systemctl restart caddy",
      "http://bare.test\nrespond bare",
    );
    const before = await caddyfile();
    const bare = await init("--yes");
    assert(bare.code !== 0 && /does not accept our import line/.test(bare.text), bare.text);
    assert(
      (await caddyfile()) === before && (await vm("ls /opt/avps /etc/avps 2>/dev/null | wc -l")) === "0",
      "something was changed",
    );
    // An edit that Caddy did not load yet. Our first release would make it live.
    await plain();
    await vm("printf 'http://later.test {\\n\\trespond later\\n}\\n' >> /etc/caddy/Caddyfile");
    await refuses(/runs with other settings than its Caddyfile gives/, "--yes");
    // Our import line also brings in a site that Caddy cannot use: port 22 is taken. Caddy goes on with what it had.
    for (const edited of [false, true]) {
      await plain();
      const before = await caddyfile();
      // Somebody left a link where the copy goes. root must not write through it.
      await vm(`echo mine > /root/mine; ln -s /root/mine ${OWNER}/Caddyfile.before-avps`);
      await vm(
        "mkdir -p /etc/caddy/avps; printf 'http://busy.test:22 {\\n\\trespond busy\\n}\\n' > /etc/caddy/avps/busy.caddy",
      );
      if (edited)
        await vm(
          `(while [ -L ${OWNER}/Caddyfile.before-avps ]; do sleep 0.002; done; echo '# edited' >> ${OWNER}/Caddyfile) >/dev/null 2>&1 &`,
        );
      const stopped = await init("--yes");
      assert(stopped.code !== 0 && /init stopped: .*address already in use/.test(stopped.text), stopped.text);
      const now = await caddyfile();
      assert(
        edited ? now.includes("# edited") && !now.includes("avps/*.caddy") && now.startsWith(before) : now === before,
        `the Caddyfile was not put back:\n${now}`,
      );
      if (CONTAINER)
        assert(
          (await vm("docker exec caddy-proxy-caddy-1 cat /etc/caddy/Caddyfile")) === now,
          "Caddy does not see the Caddyfile that was put back",
        );
      assert((await vm("cat /root/mine")) === "mine", "root wrote through somebody's link");
    }
    await plain();
    return `${CONTAINER ? 15 : 11} setups refused`;
  },

  async "5-init-twice"() {
    await plain();
    const before = await caddyfile();
    await refuses(/Add --yes/);
    const first = await init("--yes");
    assert(first.code === 0, first.text);
    const id = first.text.match(/serverId: "(vps_\w+)"/)![1]!;
    assert(
      (await caddyfile()) === `${before}\n\nimport /etc/caddy/avps/*.caddy`,
      `the Caddyfile changed in another way:\n${await caddyfile()}`,
    );
    assert((await vm(`cat ${OWNER}/Caddyfile.before-avps`)) === before, "the copy of the Caddyfile is wrong");
    const after = await fingerprint();
    const second = await cli("init"); // also without --host-caddy: that choice was made
    assert(second.code === 0 && /in place already/.test(second.text) && second.text.includes(id), second.text);
    assert((await fingerprint()) === after, "the second init changed something");
    // The deploy user gets in through its group only, and that group gives nothing else.
    const groups = (await vm("id -nG deploy")).split(" ");
    assert(groups.includes("avps") && !groups.includes("docker"), `${groups}`);
    assert(
      /Permission denied/.test(
        await vm(
          "useradd -M other 2>/dev/null; sudo -u other curl -s --unix-socket /run/avps/hostd.sock http://x/identity -v 2>&1 || true",
        ),
      ),
      "another user can reach hostd",
    );
    assert(
      (await vm(
        "sudo -u deploy cat /etc/avps/config.json /var/lib/avps/hostd.sqlite 2>&1 | grep -c 'Permission denied'",
      )) === "2",
      "the deploy user can read hostd's files",
    );
    // Repairs what went missing, and keeps its identity.
    await vm("systemctl disable -q --now avps-hostd; rm /opt/avps/hostd.js /etc/systemd/system/avps-hostd.service");
    const repaired = await init("--yes");
    assert(repaired.code === 0 && repaired.text.includes(id), repaired.text);
    await vm("systemctl kill -s KILL caddy; sleep 2.5; systemctl is-active caddy");
    if (CONTAINER) {
      assert(
        (await vm("/usr/bin/systemctl is-active caddy || true")) === "inactive",
        "the unused Caddy of the server was started",
      );
      // Caddy moves: init tells hostd.
      await vm(`sed -i 's/caddy-proxy-caddy-1/another-name/' /etc/avps/config.json`);
      const moved = await init("--yes");
      assert(
        moved.code === 0 && /tell hostd that Caddy now runs in the container caddy-proxy-caddy-1/.test(moved.text),
        moved.text,
      );
    }
    return { serverId: id };
  },

  async "6-variables-of-caddy"() {
    // A Caddyfile can use variables that only Caddy's own service has. Without them our reload would change the owner's sites.
    await plain();
    if (CONTAINER)
      await vm(
        `cd ${OWNER}; sed -i 's/^    network_mode: host$/&\\n    environment: { SITE: secret.test, WORDS: "two words" }/' docker-compose.yml; docker compose up -d caddy 2>&1; sleep 1`,
      );
    else
      await vm(
        "install -d /etc/systemd/system/caddy.service.d; printf '[Service]\\nEnvironment=SITE=secret.test \"WORDS=two words\"\\n' > /etc/systemd/system/caddy.service.d/own.conf; systemctl daemon-reload; systemctl restart caddy",
      );
    await vm(
      "printf 'http://{$SITE} {\\n\\trespond \"{$WORDS}\"\\n}\\n' >> /etc/caddy/Caddyfile; systemctl reload caddy",
    );
    const answer = () =>
      vm("curl -s --retry 5 --retry-delay 1 --retry-all-errors -H 'Host: secret.test' http://127.0.0.1/");
    assert((await answer()) === "two words", `the test itself is wrong: ${await answer()}`);
    const r = await init("--yes");
    assert(r.code === 0 && (await answer()) === "two words", `after init: ${await answer()}\n${r.text}`);
    await vm(
      "rm /etc/caddy/avps/managed.caddy; systemctl restart avps-hostd; sleep 2; ls /etc/caddy/avps/managed.caddy",
    );
    assert((await answer()) === "two words", `after hostd made Caddy load everything: ${await answer()}`);
    if (!CONTAINER) assert((await vm("find /var/lib/caddy -user root")) === "", "root left files in Caddy's folder");
    await vm("rm -f /etc/systemd/system/caddy.service.d/own.conf");
    await plain();
    return "variables stay";
  },

  async "7-brings-its-own-caddy"() {
    // Where Caddy may be. The usual way is a container, and anything else has to be asked for.
    await plain("host");

    const refusal = async (why: RegExp, ...args: string[]) => {
      const before = await fingerprint(),
        r = await cli("init", "--yes", ...args);
      assert(
        r.code !== 0 && why.test(r.text) && (await fingerprint()) === before,
        `expected ${why}, got (${r.code}):\n${r.text}`,
      );
    };

    await refusal(/installed on the server itself[\s\S]*add --host-caddy/);
    await plain("container");
    await refusal(/runs in the container caddy-proxy-caddy-1, so --host-caddy does not fit/, "--host-caddy");
    await vm("docker stop -t 1 caddy-proxy-caddy-1");
    await refusal(/a container that does not run now \(caddy-proxy-caddy-1\)/);
    await plain("own");
    await refusal(/Caddy is not installed. Without --host-caddy, init starts one/, "--host-caddy");
    await vm("echo mine > /etc/caddy/Caddyfile");
    await refusal(/there is a Caddyfile in \/etc\/caddy, but no Caddy runs/);
    await vm("rm /etc/caddy/Caddyfile");
    await vm(
      "systemd-run -q --unit=other-web python3 -m http.server 80; for i in $(seq 50); do ss -Hltn 'sport = :80' | grep -q . && break; sleep 0.1; done",
    );
    await refusal(/the ports of Caddy \(80, 443 or 2019\) are used by python3/);
    await vm("systemctl stop other-web");
    // It cannot start: nothing of it stays.
    await vm(
      "mkdir -p /etc/caddy/avps; printf 'http://busy.test:22 {\\n\\trespond busy\\n}\\n' > /etc/caddy/avps/busy.caddy",
    );
    const busy = await cli("init", "--yes");
    assert(busy.code !== 0 && /Caddy did not start: .*address already in use/.test(busy.text), busy.text);
    assert(
      (await vm("docker ps -aq; ls -A /etc/caddy; ls -d /opt/avps /etc/avps 2>/dev/null || true")) === "avps",
      "something was left behind",
    );
    await vm("rm -r /etc/caddy/avps");

    const first = await cli("init", "--yes");
    assert(first.code === 0 && /start Caddy [\d.]+ in the container avps-caddy/.test(first.text), first.text);
    const again = await cli("init");
    assert(again.code === 0 && /in place already/.test(again.text), again.text);
    // Little power, and its files are safe from it.
    assert(
      (
        await vm(
          "docker exec avps-caddy grep CapEff /proc/1/status | cut -f2; docker exec avps-caddy touch /etc/caddy/x 2>&1 || true",
        )
      ).match(/^0000000000000402\n.*Read-only/s),
      "it may do too much",
    );

    // The owner adds a site with an editor that puts a new file in place of the old one.
    const site = async () =>
      vm(
        "curl -sk --retry 8 --retry-delay 1 --retry-all-errors --resolve mine.test:443:127.0.0.1 https://mine.test/; echo; echo | openssl s_client -connect 127.0.0.1:443 -servername mine.test 2>/dev/null | openssl x509 -noout -issuer -fingerprint | tail -1",
      );

    await vm(
      "cd /etc/caddy; { printf '{\\n\\tlocal_certs\\n}\\nmine.test {\\n\\trespond mine\\n}\\n'; cat Caddyfile; } > new; mv new Caddyfile; caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile",
    );
    await vm(
      "printf 'http://private.test {\\n\\trespond private\\n}\\n' | install -m 0600 -o deploy /dev/stdin /etc/caddy/avps/private.caddy; caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile",
    );
    const before = await site(),
      text = await caddyfile();
    assert(before.startsWith("mine\n"), before);
    // It comes back by itself, also after a crash of Docker.
    await vm("systemctl kill -s KILL caddy; sleep 1.5");
    assert((await site()) === before, "not back after a crash");
    await vm(
      "systemctl kill -s KILL docker containerd; sleep 1; systemctl reset-failed docker containerd; systemctl start docker; sleep 2",
    );
    assert((await site()) === before, "not back after a crash of Docker");
    // A later init brings a newer Caddy. Sites and certificates stay.
    await vm(
      "docker rm -f avps-caddy; docker run -d --name avps-caddy --label avps.caddy=2.11.4 --restart always --network host -v /etc/caddy:/etc/caddy:ro -v avps-caddy-data:/data -v avps-caddy-config:/config caddy:2.11.4",
    );
    await site();
    const newer = await cli("init", "--yes");
    assert(
      newer.code === 0 && /replace Caddy 2.11.4 by /.test(newer.text) && !/start Caddy/.test(newer.text),
      newer.text,
    );
    assert((await site()) === before && (await caddyfile()) === text, "the new Caddy lost something");
    assert((await vm("caddy version")).startsWith("v2.11.9 "), "still the old one");
    await plain();
    return "8 setups refused; starts, comes back and is replaced";
  },
});
