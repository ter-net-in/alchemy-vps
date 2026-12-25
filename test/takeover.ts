// Moving a handwritten site into a release, and back.  bun test/takeover.ts [name ...]
import { readFileSync } from "node:fs";
import type { OpView } from "../src/protocol.ts";
import {
  api,
  ask,
  assert,
  assertNeverTwo,
  assertRows,
  assertVersions,
  calmCaddy,
  cli,
  CONTAINER,
  downtime,
  failpoint,
  finished,
  idOf,
  image,
  isReset,
  lease,
  MODE,
  OWNER,
  pausedAt,
  point,
  refOf,
  release,
  remove,
  reset,
  resume,
  rollback,
  run,
  settled,
  sleep,
  spec,
  sql,
  suite,
  target,
  Visitors,
  vm,
  type Behavior,
} from "./lib.ts";

const SITE = "shop.test";
const script = readFileSync(`${import.meta.dir}/old-site.sh`, "utf8");

const caddyfile = () => vm("cat /etc/caddy/Caddyfile");

/** A handwritten site, live, and a hostd that knows nothing about it. */
async function fresh() {
  await vm("sed -i '/avps.*[.]old$/d' /etc/caddy/Caddyfile");
  await reset();
  await image();
  await vm(script);
}

/** The commands take the lock themselves. */
async function letGo() {
  const held = api.leases.get("shop");
  if (held) await api.call("POST", "/lease/release", held).catch(() => {});
  api.leases.delete("shop");
}

const command = async (...args: string[]) => {
  await letGo();
  return cli("take-over", SITE, ...args);
};

const does = async (...args: string[]) => {
  const r = await command(...args, "--yes");
  assert(r.code === 0, r.text);
  return r.text;
};

async function refuses(why: RegExp, ...args: string[]) {
  const state = () =>
    vm(
      `cat /etc/caddy/Caddyfile /etc/caddy/avps/* /etc/caddy/sites/* 2>/dev/null; ls -A ${OWNER} /etc/caddy/avps; docker ps -a --format '{{.Names}} {{.State}}' | sort`,
    );

  const before = await state();
  const r = await command(...args, "--yes");
  assert(r.code !== 0 && why.test(r.text), `expected ${why}, got (${r.code}):\n${r.text}`);
  const after = await state();
  assert(
    after.replaceAll("Caddyfile.before-take-over\n", "") === before.replaceAll("Caddyfile.before-take-over\n", ""),
    `${why}: something changed:\n${after}`,
  );
}

type Options = NonNullable<Parameters<typeof spec>[2]>;

/** In a container the Caddyfile is changed in place. A crash can leave the first part new and the rest old; the next run finishes it. */
async function halfWritten() {
  await fresh();
  const original = `${await caddyfile()}\n`;
  await does();
  const handed = `${await caddyfile()}\n`;
  const first = [...original].findIndex((c, i) => c !== handed[i]);

  const crashed = async (old: string, next: string, now: string) => {
    await vm(`cat > ${OWNER}/Caddyfile`, now);
    await vm(`cat > ${OWNER}/.Caddyfile.avps-change`, JSON.stringify({ old, next }));
    await sql("UPDATE takeovers SET state='preparing' WHERE domain='shop.test'");
  };

  for (const [old, next, args] of [
    [original, handed, []],
    [handed, original, ["--undo"]],
  ] as const)
    for (const at of [0, first + 5, first + 30, next.length]) {
      await crashed(old, next, next.slice(0, at) + old.slice(at));
      await does(...args);
      assert(
        `${await caddyfile()}\n` === next,
        `${args} cut off at ${at}: the Caddyfile is wrong:\n${await caddyfile()}`,
      );
      assert(!(await vm(`ls -A ${OWNER}`)).includes("avps-change"), "the note was left behind");
      await live("old");
      if (args.length) await does();
    }
  // The owner repaired it by hand in the meantime: do not write over that.
  await crashed(handed, original, `# mine\n${original}`);
  const refused = await command("--undo", "--yes");
  assert(
    refused.code !== 0 &&
      /was interrupted, and the file was edited after that/.test(refused.text) &&
      (await caddyfile()).startsWith("# mine"),
    refused.text,
  );
  await vm(`rm ${OWNER}/.Caddyfile.avps-change`);
}

/** Other programs that edit the same Caddyfile and make Caddy load it, at any moment during a take-over. */
async function busyOwner() {
  let kept = 0,
    refusedRuns = 0;
  await fresh();
  const began = Date.now();
  await does();
  const whole = (Date.now() - began) * 1.3; // it is slower while others keep Caddy busy
  for (let ms = 0; ms < whole; ms += whole / 40) {
    await fresh();
    const visitors = new Visitors(SITE, 60),
      others = new Visitors("plain.test", 60);
    // One that adds a site, and one that keeps making Caddy load everything.
    await vm(
      `rm -f /root/edited; (sleep ${(ms / 1000).toFixed(3)}; printf 'oranges.test {\\n\\trespond orange\\n}\\n' >> ${OWNER}/Caddyfile; touch /root/edited) >/dev/null 2>&1 & (for i in $(seq 25); do caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; done) >/dev/null 2>&1 &`,
    );
    const r = await command("--yes");
    await vm("until [ -e /root/edited ]; do sleep 0.05; done"); // the take-over can be done before the edit
    await sleep(300);
    assert((await caddyfile()).includes("oranges.test {"), `an edit after ${ms} ms was lost (${r.code}):\n${r.text}`);
    if (r.code !== 0) {
      refusedRuns++;
      assert(/same moment|this moment/.test(r.text), r.text);
      await does();
    } else kept++;
    await vm("for i in $(seq 100); do pgrep -f '[c]addy reload' >/dev/null || exit 0; sleep 0.1; done");
    await live("old");
    await does("--undo");
    await visitors.stop();
    await others.stop();
    const bad = [...visitors.answers, ...others.answers].filter((a) => a.status !== 200 && !isReset(a));
    assert(
      !bad.length,
      `after ${ms} ms, ${bad.length} visitors noticed: ${JSON.stringify([...new Set(bad.map((a) => `${a.status} ${a.error}`))])}`,
    );
  }
  assert(kept > 3, `only ${kept} runs went through`);
  return { kept, refusedRuns };
}

/** Somebody adds a site right after one of the commands that a take-over runs: once after the first, then after the second, and so on. */
async function editInEveryGap() {
  const result = { kept: 0, refused: 0 };
  // hostd runs the Caddy of the server with the variables of its service, PATH included, so that one is replaced itself.
  const [program, real, begin, end] = CONTAINER
    ? ["/tmp/w/docker", "/usr/bin/docker", "true", "true"]
    : [
        "/tmp/w/caddy",
        "/usr/bin/caddy.real",
        "mv /usr/bin/caddy /usr/bin/caddy.real; cp /tmp/w/caddy /usr/bin/caddy",
        "mv -f /usr/bin/caddy.real /usr/bin/caddy",
      ];
  for (let gap = 1; ; gap++) {
    await fresh();
    const wrapper = `#!/bin/bash\n${real} "$@"; r=$?\necho >> /tmp/w/calls\n[ $(wc -l < /tmp/w/calls) = ${gap} ] && printf 'oranges.test {\\n\\trespond orange\\n}\\n' >> /etc/caddy/Caddyfile\nexit $r\n`;
    await vm(`mkdir -p /tmp/w; cat > ${program}; chmod +x ${program}; ${begin}`, wrapper);
    const said = await vm(
      `printf '{"action":"prepare","domain":"shop.test"}' | PATH=/tmp/w:$PATH /opt/avps/bun-* /opt/avps/hostd.js take-over 2>&1; ${end}; echo "calls: $(wc -l < /tmp/w/calls)"; rm -r /tmp/w`,
    );
    const calls = Number(/calls: (\d+)/.exec(said)?.[1]);
    assert(calls > 0, `no command was seen, so this proves nothing:\n${said}`);
    if (calls < gap) break;
    assert((await caddyfile()).includes("oranges.test {"), `an edit after command ${gap} was lost:\n${said}`);
    await live("old");
    if (/"error"/.test(said)) {
      result.refused++;
      assert(/same moment|this moment/.test(said), said);
      await does();
    } else result.kept++;
    await live("old");
    await does("--undo");
    assert((await caddyfile()).includes("oranges.test {"), `going back lost the edit after command ${gap}`);
    assert((await ask("oranges.test")).body === "orange", `the new site does not work after command ${gap}`);
  }
  assert(result.kept && result.refused, `this does not cover both cases: ${JSON.stringify(result)}`);
  return result;
}

/** An edit while the new text is on its way to the disk: a file next to the Caddyfile shows that moment. */
async function editWhileWriting() {
  let refused = 0;
  const next = `${OWNER}/${CONTAINER ? ".Caddyfile.avps-change" : ".Caddyfile.tmp"}`;
  for (let i = 0; i < 12; i++) {
    // some of these edits come between the last look at the file and the write
    await fresh();
    const said = await vm(
      `(until [ -e ${next} ]; do :; done; sleep ${(i * 0.004).toFixed(3)}; printf 'oranges.test {\\n\\trespond orange\\n}\\n' >> ${OWNER}/Caddyfile) & printf '{"action":"prepare","domain":"shop.test"}' | AVPS_TESTING=1 AVPS_GAP=40 /opt/avps/bun-* /opt/avps/hostd.js take-over 2>&1; wait`,
    );
    assert((await caddyfile()).includes("oranges.test {"), `an edit during the write was lost:\n${said}`);
    assert(!(await vm(`ls -A ${OWNER}`)).match(/avps-change|\.tmp/), "a file was left behind");
    if (/"error"/.test(said)) {
      refused++;
      assert(/same moment|this moment/.test(said), said);
    }
    await live("old");
  }
  assert(refused > 0, "no edit fell in the moment that matters");
  return `${refused} of 12 refused`;
}

/** Somebody edits the file between our two looks at it: ours, and what the container sees. That is not a file that was replaced. */
async function editedWhileLooking() {
  await fresh();
  const docker = `#!/bin/bash\n/usr/bin/docker "$@"; r=$?\nif [[ "$*" == *"cat /etc/caddy/Caddyfile" && ! -e /tmp/w/done ]]; then touch /tmp/w/done; echo "# typed" >> ${OWNER}/Caddyfile; fi\nexit $r\n`;
  await vm("mkdir -p /tmp/w; cat > /tmp/w/docker; chmod +x /tmp/w/docker", docker);
  const said = await vm(
    `printf '{"action":"look","domain":"shop.test"}' | PATH=/tmp/w:$PATH /opt/avps/bun-* /opt/avps/hostd.js take-over 2>&1; ls /tmp/w/done; rm -r /tmp/w`,
  );
  assert(said.includes("/tmp/w/done"), "nothing was typed, so this proves nothing");
  assert(!/still reads an older/.test(said) && /old-shop/.test(said), said);
}

/** An older copy of the Caddyfile, with our line in it, comes back when we are long gone. That must not break the other sites. */
async function olderCopy() {
  await fresh();
  await does();
  await vm("cat /etc/caddy/Caddyfile > /root/older");
  await does("--undo");
  await vm("cat /root/older > /etc/caddy/Caddyfile; systemctl restart caddy; rm /root/older");
  // In its first moments Caddy still makes its certificates.
  for (let i = 0; i < 50 && (await ask("plain.test")).status !== 200; i++) await sleep(100);
  assert(
    (await ask("plain.test")).body === "handwritten { site",
    "an older copy of the Caddyfile took down another site",
  );
}

/** The file with the block is imported through a link. The note about an interrupted change is next to the real file. */
async function halfWrittenBehindALink() {
  await fresh();
  const form = "shop.test {\n\treverse_proxy 127.0.0.1:8888\n}\n";
  await vm(
    "sed -i '/^shop.test {/,/^}/d' /etc/caddy/Caddyfile; echo 'import sites/*.caddy' >> /etc/caddy/Caddyfile; cat > /etc/caddy/sites/shop.txt; ln -s shop.txt /etc/caddy/sites/shop.caddy; caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile",
    form,
  );
  await does();
  const handed = `${await vm("cat /etc/caddy/sites/shop.txt")}\n`;
  await vm(`cat > ${OWNER}/sites/shop.txt`, form.slice(0, 9) + handed.slice(9));
  await vm(`cat > ${OWNER}/sites/.shop.txt.avps-change`, JSON.stringify({ old: handed, next: form }));
  await sql("UPDATE takeovers SET state='preparing' WHERE domain='shop.test'");
  await does("--undo");
  const left = await vm("cat /etc/caddy/sites/shop.txt; ls -A /etc/caddy/sites/");
  assert(left === `${form}shop.caddy\nshop.txt`, left);
}

const move = async (version: string, o: Options = {}, key?: string) =>
  release("shop", await spec("shop", version, { domain: SITE, ...o }), key);

const good = async (version: string, o: Options = {}) => {
  const op = await move(version, o);
  assert(op.phase === "succeeded", `${version}: ${op.phase} ${op.error}`);
  return op;
};

async function goBack(oldData = false, key: string = crypto.randomUUID()) {
  await lease("shop");
  return finished(await api.call<OpView>("POST", "/apps/return", { key, ref: refOf("shop"), oldData }));
}

/** Which version answers, and that nothing else changed. */
async function live(version: string, timeout = 30_000) {
  const until = Date.now() + timeout;
  for (;;) {
    const a = await ask(SITE);
    if (a.status === 200 && a.version === version) break;
    assert(
      Date.now() < until,
      `${version} should be live, but the site gives ${a.status} ${a.version ?? a.error ?? ""}`,
    );
    await sleep(50);
  }
  const plain = await ask("plain.test");
  assert(plain.body === "handwritten { site", `the owner's other site gives ${plain.status} ${plain.body}`);
}

const oldContainer = () => vm("docker inspect -f '{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}' old-shop");

async function containers(version: string) {
  // Docker may still be starting them again after a crash.
  for (let i = 0; ; i++) {
    const old = await oldContainer();
    const ours = await vm(
      `docker ps -aq --filter label=avps.op | xargs -r docker inspect -f '{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}'`,
    );
    if (version === "old" ? old === "true unless-stopped" && ours === "" : old === "false no" && ours === "true always")
      return;
    assert(i < 20, `with ${version} live, the old container is "${old}" and ours "${ours}"`);
    await sleep(500);
  }
}

const files = (volume: string) =>
  vm(
    `cd $(docker volume inspect -f '{{.Mountpoint}}' ${volume}) && { find . -printf '%P %y %m %U %G %T@\\n' | sort; find . -type f -print0 | sort -z | xargs -0r sha256sum; } | sha256sum`,
  );

const ourVolume = async () =>
  (await sql<{ docker_name: string }>(`SELECT docker_name FROM volumes WHERE app='${idOf("shop")}'`))[0]?.docker_name;

async function forgetOurVolume() {
  const name = await ourVolume();
  if (name) {
    await vm(`docker volume rm ${name}`);
    await sql(`DELETE FROM volumes WHERE docker_name='${name}'`);
  }
}

const boot = () => vm("cat /proc/sys/kernel/random/boot_id");

async function rebooted(before: string) {
  for (const until = Date.now() + 90_000; ; await sleep(300)) {
    try {
      if ((await boot()) !== before) return;
    } catch {}
    assert(Date.now() < until, "the VM did not come back");
  }
}

const reboot = async () => {
  const b = await boot();
  await vm("echo 1 > /proc/sys/kernel/sysrq; (sleep .2; echo b > /proc/sysrq-trigger) >/dev/null 2>&1 &");
  await rebooted(b);
  await settled();
};

const MOVE = [
  "check-domain",
  "get-image",
  "create",
  "maintenance",
  "stop-old",
  "snapshot",
  "copy-data",
  "start-new",
  "check-new",
  "commit",
  "open",
  "restart-policy",
  "finish",
];

const UNDO = ["undo-remove-new", "undo-restore", "undo-new-volumes", "undo-start-old", "undo-settle", "undo-open"];

const RETURN = [
  "return-check",
  "return-maintenance",
  "return-stop",
  "return-stop-old",
  "return-save",
  "return-copy",
  "return-start",
  "return-commit",
  "return-open",
  "return-remove",
  "return-finish",
];

const KEEP = ["keep-stop-old", "keep-restore", "keep-start", "keep-settle", "keep-open"];

/** The phase of a release, read from the file: hostd may be down. */
const phaseOf = (key: string) =>
  `python3 -c "import sqlite3; r=sqlite3.connect('/var/lib/avps/hostd.sqlite').execute('SELECT phase FROM ops WHERE key=?', ('${key}',)).fetchone(); print(r[0] if r else 'not accepted')"`;

await suite("takeover", {
  async "1-refuses"() {
    await fresh();

    const other = (domain: string, why: RegExp) =>
      cli("take-over", domain, "--yes").then((r) =>
        assert(r.code !== 0 && why.test(r.text), `${domain}: expected ${why}, got (${r.code}):\n${r.text}`),
      );

    const original = await caddyfile();
    await other("nowhere.test", /no block for nowhere.test/);
    await other("www.multi.test", /also serves other names \(multi.test, www.multi.test\)/);
    await other("files.test", /only a site that passes everything to one port/);
    await other("plain.test", /only a site that passes everything to one port/);
    await other("ws.test", /no block for ws.test/); // http only
    await other("x.wild.test", /no block/);

    const edit = async (change: string, why: RegExp) => {
      await vm(`${change}; caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null || true`);
      await refuses(why);
      await vm("cat > /etc/caddy/Caddyfile", original + "\n");
    };

    await edit(
      "sed -i 's/localhost:8888 #/localhost:8888 localhost:8889 #/' /etc/caddy/Caddyfile",
      /only a site that passes everything to one port.*8889/,
    );
    await edit(
      "sed -i 's/localhost:8888 #/localhost:24001 #/' /etc/caddy/Caddyfile",
      /no running container publishes port 24001/,
    );
    await edit(
      "sed -i 's/localhost:8888 #/example.com:8888 #/' /etc/caddy/Caddyfile",
      /only a site that passes everything to one port/,
    );
    await edit(
      "printf 'http://shop.test {\\n\\tredir https://shop.test{uri}\\n}\\n' >> /etc/caddy/Caddyfile",
      /has 2 routes|other sites depend|more than one/,
    );
    // Text over several lines that looks like a block: it cannot tell where the block begins, so it leaves it alone.
    await edit(
      "sed -i 's/^# my shop$/odd.test {\\n\\trespond `x {\\n}`\\n}/' /etc/caddy/Caddyfile",
      /no block for shop.test/,
    );
    // Such text can also make the block of the shop seem to end at the end of the next site.
    await edit(
      "sed -i -e 's/^\\tencode gzip$/\\theader X-A `a {\\nb`/' -e 's/^plain.test {$/&\\n\\theader X-B `\\n}\\n`/' /etc/caddy/Caddyfile",
      /other sites depend on this block/,
    );
    await edit("echo 'broken {' >> /etc/caddy/Caddyfile", /caddy failed/);
    // Another name for the same container would stop working after the move.
    await edit(
      "printf 'www.shop.test {\\n\\thandle /x {\\n\\t\\treverse_proxy 127.0.0.1:8888\\n\\t}\\n}\\n' >> /etc/caddy/Caddyfile",
      /also uses port 8888 for www.shop.test/,
    );

    // A container that cannot be moved.
    const instead = async (flags: string, why: RegExp, ...args: string[]) => {
      await vm(
        `docker stop -t 1 old-shop >/dev/null; docker run -d --name other-shop ${flags} --label old-site -p 127.0.0.1:8888:3000 -e APP=shop -e VERSION=old -e BEHAVIOR=good -e SCHEMA=1 avps-test:one >/dev/null; sleep 0.5`,
      );
      await refuses(why, ...args);
      await vm("docker rm -f other-shop >/dev/null; docker start old-shop >/dev/null");
    };

    await instead("--rm", /started with --rm/);
    await instead("-v /srv:/data", /uses \/data from outside Docker's volumes.*--leave \/data/);
    await instead(
      "-v /srv:/other -v /etc/hosts:/etc/more-hosts -v old-shop-data:/data",
      /from outside Docker's volumes/,
      "--leave",
      "/other",
    );
    await vm("docker run -d --name reader --label old-site -v old-shop-data:/data avps-test:one sleep 100 >/dev/null");
    await refuses(/also used by the container reader/);
    await vm("docker rm -f reader >/dev/null");
    // Nothing was handed over, so there is nothing to undo or finish. And a deploy cannot take the site.
    await refuses(/nothing to undo/, "--undo");
    await refuses(/was not handed over/, "--finish");
    const op = await move("new");
    assert(
      op.phase === "failed" && /already served by a site in/.test(op.error!) && /take-over/.test(op.error!),
      `${op.phase} ${op.error}`,
    );
    const e = await goBack().then(
      () => undefined,
      (e: Error) => e,
    );
    assert(/was not moved from an old container/.test(e?.message ?? ""), `${e?.message}`);
    // The socket, which is all that a CI key can reach, has no way to hand a site over.
    const c = await run([
      "ssh",
      "-i",
      target.identityFile,
      "-o",
      `UserKnownHostsFile=${target.knownHostsFile}`,
      target.destination,
      "for p in look prepare restore finish; do curl -s -o /dev/null -w '%{http_code} ' --unix-socket /run/avps/hostd.sock -H 'x-avps-protocol: 1' -d '{\"domain\":\"shop.test\"}' http://x/take-over/$p; done; /opt/avps/bun-* /opt/avps/hostd.js take-over < /dev/null 2>&1 | tail -1",
    ]);
    assert(c.text.startsWith("404 404 404 404") && !/"view"/.test(c.text), `without root: ${c.text}`);
    await vm("rm /etc/sudoers.d/deploy");
    await refuses(/root or may use sudo/);
    await vm("echo 'deploy ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/deploy");
    await vm("echo >> /opt/avps/hostd.js");
    await refuses(/has another version/);
    await vm("sed -i '$d' /opt/avps/hostd.js");
    if (MODE === "container") {
      // An editor that puts a new file in place of the old one: the container still has the old one.
      await vm(`cd ${OWNER}; mv Caddyfile kept; (cat kept; echo "# edited") > Caddyfile`);
      await refuses(/still reads an older \/home\/owner\/caddy-proxy\/Caddyfile/);
      await vm(`cd ${OWNER}; mv kept Caddyfile`);
    }
    assert((await caddyfile()) === original, "the Caddyfile changed");
    await live("old");
    await containers("old");
    return `${MODE === "container" ? 25 : 24} refusals`;
  },

  async "2-hand-over-and-undo"() {
    await fresh();
    const original = await caddyfile();
    const [visitors, socket] = [new Visitors(SITE, 40, 5), new Visitors("plain.test", 20)];
    await sleep(300);
    const text = await does();
    assert(
      /data +\/data \(Docker volume old-shop-data\)/.test(text) &&
        /TOKEN/.test(text) &&
        !/planted/.test(text) &&
        /Not taken along: import, encode\./.test(text),
      text,
    );
    assert(
      (await caddyfile()).split("\n").filter((l) => l === "import /etc/caddy/avps/shop.test.old*").length === 1,
      await caddyfile(),
    );
    assert(/already handed over/.test(await does()), "a second time");
    await live("old");
    await does("--undo");
    assert((await caddyfile()) === original, `the Caddyfile is not the same as before:\n${await caddyfile()}`);
    assert((await vm("ls /etc/caddy/avps")) === "managed.caddy", "files were left behind");
    await sleep(300);
    await visitors.stop();
    await socket.stop();
    const bad = [...visitors.answers, ...socket.answers].filter((a) => ![200, 201].includes(a.status));
    assert(!bad.length, `${bad.length} visitors noticed: ${JSON.stringify(bad[0])}`);
    // A block in an imported file, written in the ways people write them. Its text comes back exactly.
    const forms = [
      "# above\nshop.test {\n\treverse_proxy 127.0.0.1:8888\n}\n",
      'a.test {\n\trespond "x {"\n}\nhttps://shop.test:443 {\n\t# { odd } comment {\n\thandle /api/* {\n\t\treverse_proxy localhost:8888 {\n\t\t\theader_up X-A "x {"\n\t\t}\n\t}\n}\nb.test {\n\trespond b\n}',
      "SHOP.test   {\n    log\n    reverse_proxy localhost:8888\n  }\nb.test {\n}\n",
    ];
    for (const [i, form] of forms.entries()) {
      await fresh();
      await vm(
        "sed -i '/^shop.test {/,/^}/d' /etc/caddy/Caddyfile; sed -i '1,/^}/{/^}/a import sites/*\n}' /etc/caddy/Caddyfile; mkdir -p /etc/caddy/sites; cat > /etc/caddy/sites/shop; chown caddy:caddy /etc/caddy/sites/shop; chmod 640 /etc/caddy/sites/shop; caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile",
        form,
      );
      const before = await vm(
        "sha256sum /etc/caddy/sites/shop /etc/caddy/Caddyfile; stat -c '%a %U %G' /etc/caddy/sites/shop",
      );
      await does();
      assert(
        (await vm("stat -c '%a %U %G' /etc/caddy/avps/shop.test.old /etc/caddy/sites/shop")) ===
          "640 caddy caddy\n640 caddy caddy",
        "the text of the block became readable for others",
      );
      await vm("systemctl restart caddy");
      if (i !== 1) await live("old");
      if (i === 0) {
        await good("new");
        await live("new");
        await does("--undo");
      } else await does("--undo");
      assert(
        (await vm("sha256sum /etc/caddy/sites/shop /etc/caddy/Caddyfile; stat -c '%a %U %G' /etc/caddy/sites/shop")) ===
          before,
        `form ${i} did not come back exactly:\n${await vm("cat /etc/caddy/sites/shop")}`,
      );
    }
    return { visitors: visitors.answers.length + socket.answers.length };
  },

  async "2b-odd-files"() {
    if (CONTAINER) {
      await editedWhileLooking();
      await halfWritten();
      await halfWrittenBehindALink();
    }
    await olderCopy();
    return CONTAINER ? "8 half-written files, a link, an older copy" : "an older copy";
  },

  "2c-other-programs-edit-too": async () => ({
    whileWriting: await editWhileWriting(),
    afterEachCommand: await editInEveryGap(),
    atRandom: await busyOwner(),
  }),

  async "2d-killed-at-any-moment"() {
    // It can simply be run again. The site never leaves.
    await fresh();
    const original = await caddyfile();
    const states: Record<string, number> = {};
    const prepare = `printf '{"action":"prepare","domain":"shop.test"}' | timeout -s KILL`,
      program = "/opt/avps/bun-* /opt/avps/hostd.js take-over >/dev/null 2>&1";
    const whole = Number(
      await vm(`s=$(date +%s%N); ${prepare} 60 ${program}; echo $((($(date +%s%N) - s) / 1000000))`),
    );
    // Most of it only looks; the changes are in the second half.
    for (let i = 0; i < 30; i++) {
      const ms = Math.round(whole * (0.1 + i * 0.033));
      await fresh();
      await vm(`(${prepare} ${(ms / 1000).toFixed(3)} ${program}) || true`);
      const state = (await sql<{ state: string }>("SELECT state FROM takeovers"))[0]?.state ?? "not begun";
      states[state] = (states[state] ?? 0) + 1;
      await vm("caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1");
      await does();
      await vm("systemctl restart caddy");
      await live("old");
      await does("--undo");
      assert((await caddyfile()) === original, `killed after ${ms} ms: the Caddyfile is not the same`);
    }
    assert((states.preparing ?? 0) > 2, `too few runs were interrupted halfway: ${JSON.stringify(states)}`);
    return { whole, interrupted: states };
  },

  async "3-move"() {
    await fresh();
    await does();
    // Files as a site leaves them behind when it is not stopped nicely, and odd ones.
    await vm(
      `cd $(docker volume inspect -f '{{.Mountpoint}}' old-shop-data) && mkdir -p 'odd dir/deep' && echo left > other.sqlite-wal && echo x > $'odd dir/two\\nlines' && echo y > .hidden && ln -s ../nowhere 'odd dir/link' && chmod 600 .hidden && chown 1234:4321 other.sqlite-wal && touch -d '2020-02-02 02:02:02.123456789' 'odd dir/deep'`,
    );
    const visitors = new Visitors(SITE, 40, 20),
      others = new Visitors("plain.test", 20);
    await sleep(1500);
    await lease("shop");
    await failpoint("before:copy-data", "pause");
    const moving = move("new", { schema: 2 });
    await pausedAt("before:copy-data");
    // Everything is quiet now: the old container is down for good and visitors see the maintenance page.
    const quiet = await files("old-shop-data");
    assert((await oldContainer()) === "false no" && (await ask(SITE)).status === 503, "the old site is not quiet");
    await failpoint("before:start-new", "pause");
    await resume();
    await pausedAt("before:start-new");
    assert((await files((await ourVolume())!)) === quiet, "the copy is not the same as the original");
    await resume();
    const op = await moving;
    assert(op.phase === "succeeded", `${op.phase} ${op.error}`);
    await sleep(500);
    await Promise.all([visitors.stop(), others.stop()]);
    await live("new");
    await containers("new");
    const rows = await assertRows(SITE, visitors);
    assertVersions(visitors.answers, "shop", ["old", "new"]);
    assert(
      others.answers.every((a) => a.status === 200 || isReset(a)),
      "another site was disturbed",
    );
    // The new version changed the structure of its copy. The original did not change at all.
    assert((await files("old-shop-data")) === quiet, "the old volume changed");
    await assertNeverTwo();
    // The old container stays down, also after a crash of the machine. Then ordinary releases and a rollback.
    await reboot();
    await live("new");
    await containers("new");
    const second = await good("newer", { schema: 2 });
    await live("newer");
    const bad = await move("bad", { behavior: "migrate-then-unhealthy", schema: 3 });
    assert(bad.phase === "failed", "bad went live");
    await live("newer");
    const back = await rollback("shop");
    assert(
      back.phase === "succeeded" && back.rollbackOf === op.id && second.id !== op.id,
      `${back.phase} ${back.error}`,
    );
    await live("new");
    await assertRows(SITE, visitors);
    assert((await files("old-shop-data")) === quiet, "a later release changed the old volume");
    // Cleaning up leaves no trace in Caddy, and does not delete data.
    const others2 = new Visitors(SITE, 40);
    const text = await does("--finish");
    await sleep(200);
    await others2.stop();
    assert(
      others2.answers.every((a) => a.version === "new"),
      "visitors noticed the cleaning up",
    );
    assert(/docker rm old-shop\n +docker volume rm old-shop-data/.test(text), text);
    assert(
      !(await caddyfile()).includes(".old") && (await vm("ls /etc/caddy/avps")) === "managed.caddy",
      "a trace was left",
    );
    assert((await files("old-shop-data")) === quiet, "--finish changed the old volume");
    await refuses(/was not handed over/, "--undo");
    await good("last", { schema: 2 });
    await live("last");
    const logs = await vm("journalctl -b -u avps-hostd -u docker -u caddy -o cat");
    assert(logs.includes("is ready as vps_") && !logs.includes("planted-secret"), "a secret is in the server's logs");
    return { rows, siteDownMs: downtime(visitors.answers.filter((a) => a.start < performance.now())) };
  },

  async "4-a-move-that-fails"() {
    await fresh();
    await does();
    const visitors = new Visitors(SITE, 20, 10);
    const out: Record<string, string> = {};
    for (const behavior of ["unhealthy", "crash", "migrate-then-unhealthy", "migrate-then-crash"] as Behavior[]) {
      const op = await move("bad", { behavior, schema: 2, seconds: 2 });
      assert(op.phase === "failed", `${behavior}: ${op.phase}`);
      await live("old");
      await containers("old");
      assert(!(await ourVolume()), `${behavior}: a copy of the data was left behind`);
      out[behavior] = op.error!;
      await sleep(300);
    }
    // Refused before anything stops.
    const running = await vm("docker inspect -f '{{.State.StartedAt}}' old-shop");

    const early = async (o: Options, why: RegExp) => {
      const op = await move("x", o);
      assert(op.phase === "failed" && why.test(op.error!), `expected ${why}, got ${op.phase} ${op.error}`);
    };

    await early({ volume: false }, /keeps data in \/data, but the app has no volume there/);
    await early({ image: `sha256:${"0".repeat(64)}` }, /is not on the server/);
    await vm("fallocate -l $(( $(df --output=avail -B1 /var/lib/docker | tail -1) - 100000000 )) /var/lib/fill");
    await early({}, /not enough disk space/);
    await vm("rm /var/lib/fill");
    assert(
      (await vm("docker inspect -f '{{.State.StartedAt}}' old-shop")) === running,
      "the old container was touched",
    );
    // Somebody else's deploy recreated the old container in the meantime. That is still the same site.
    await vm(
      "docker rename old-shop first-shop; docker stop first-shop; docker run -d --name old-shop --restart unless-stopped --label old-site --label avps.app=T/shop/shop -p 127.0.0.1:8888:3000 -v old-shop-data:/data -e APP=shop -e VERSION=old -e BEHAVIOR=good -e SCHEMA=1 avps-test:one; docker rm first-shop",
    );
    await live("old");
    await good("new");
    await live("new");
    await containers("new");
    await sleep(300);
    await visitors.stop();
    assertVersions(visitors.answers, "shop", ["old", "new"]);
    const rows = await assertRows(SITE, visitors);
    await assertNeverTwo();
    return { rows, ...out };
  },

  async "5-going-back"() {
    await fresh();
    const original = await caddyfile();
    await does();
    const visitors = new Visitors(SITE, 20, 10);
    await sleep(500);
    await good("new");
    await sleep(700);
    // With what changed since the move.
    const text = await does("--undo");
    await live("old");
    await containers("old");
    await sleep(400);
    await visitors.stop();
    const rows = await assertRows(SITE, visitors);
    assert((await caddyfile()) === original, "the Caddyfile is not the same as before");
    const saved = text.match(/\/var\/lib\/avps\/returned\/\d+/)![0];
    assert(Number(await vm(`ls ${saved}/data | wc -l`)) > 0, "the data from before the move is not kept");
    assert(
      (await sql("SELECT * FROM apps")).length === 0 && (await sql("SELECT * FROM domains")).length === 0,
      "the app was left behind",
    );
    await assertNeverTwo(); // further on, this test starts the old container itself
    // The deploy tool still has the app in its state. It must not take the domain by itself.
    assert((await move("again")).phase === "failed", "a deploy took the site back");
    await live("old");
    // Without: the new version cannot be read by the old one.
    await does();
    await good("v2", { schema: 2 });
    const before = await files("old-shop-data");
    const stays = await command("--undo", "--yes");
    assert(
      stays.code !== 0 &&
        /Going back failed, so T\/shop\/shop is still in place: the old container stopped by itself/.test(stays.text),
      stays.text,
    );
    await live("v2");
    await containers("new");
    assert((await files("old-shop-data")) === before, "the old volume was not put back");
    assert(
      (await vm("ls /var/lib/avps/returned")) === saved.split("/").at(-1),
      "a failed way back left a copy of the data behind",
    );
    await does("--undo", "--old-data");
    await live("old");
    await containers("old");
    await assertRows(SITE, visitors);
    assert((await files("old-shop-data")).length > 0 && (await ourVolume()), "the newer data is gone");
    // An app that was destroyed first, and an old container that was thrown away.
    await does();
    await good("v3", { schema: 2 });
    await remove("shop");
    assert((await ask(SITE)).status !== 200, "a destroyed app still answers");
    await does("--undo", "--old-data");
    await live("old");
    await containers("old");
    assert(
      (await vm("ls /var/lib/avps/snapshots; docker network ls -q --filter label=avps.app")) === "",
      "snapshots or a network of an app that is gone",
    );
    // The volume got another name since the move. What visitors see now goes back, not what the first volume still has.
    const renamed = async (version: string, name: string) =>
      release("shop", { ...(await spec("shop", version, { domain: SITE })), volumes: [{ name, path: "/data" }] });

    const add = async (id: string) => {
      const a = await ask(SITE, `/rows?id=${id}`, { method: "POST" });
      assert(a.status === 201, `writing gave ${a.status}`);
    };

    const has = async (...ids: string[]) => {
      const { rows } = JSON.parse((await ask(SITE, "/rows")).body) as { rows: string[] };
      for (const id of ids) assert(rows.includes(id), `${id} is not there: ${rows.length} rows`);
    };

    await forgetOurVolume();
    await does();
    await good("v5");
    assert((await renamed("v6", "files")).phase === "succeeded", "v6");
    await add("in-files");
    await does("--undo");
    await live("old");
    await has("in-files");
    // Somebody started the old container by hand while the app has the site, and it keeps its database open.
    await does();
    await good("v7");
    await vm("docker update --restart unless-stopped old-shop; docker start old-shop");
    await sleep(700);
    await add("in-v7");
    await does("--undo");
    await live("old");
    await has("in-v7");
    await add("after-return");
    await vm("docker restart old-shop");
    await sleep(700);
    await live("old");
    await has("in-v7", "after-return");
    // Another container uses the old data now.
    await does();
    await good("v8");
    await vm("docker run -d --name reader --label old-site -v old-shop-data:/data avps-test:one sleep 100 >/dev/null");
    const used = await command("--undo", "--yes");
    assert(used.code !== 0 && /in use by the container reader/.test(used.text), used.text);
    await live("v8");
    await vm("docker rm -f reader >/dev/null");
    await does("--undo");
    await live("old");
    await does();
    await good("v4", { schema: 2 });
    await vm("docker rm old-shop");
    const gone = await command("--undo", "--yes");
    assert(gone.code !== 0 && /old container old-shop no longer exists/.test(gone.text), gone.text);
    await live("v4");
    return { rows };
  },

  "6-crash-at-every-step": () => matrix(),
  "7-random-crashes": () => random(),
});

async function matrix() {
  const victims = (process.env.VICTIMS ?? "kill-hostd,kill-caddy,kill-docker,power-loss").split(",");
  const rows = { acked: new Set<string>(), unsure: new Set<string>() };

  const start = async () => {
    await fresh();
    await does();
    rows.acked.clear();
    rows.unsure.clear();
  };

  const failures: { case: string; error: string }[] = [];
  const slowest: Record<string, number> = {};
  let n = 0,
    byHand = 0;
  await start();
  for (const victim of victims)
    for (const [flow, steps, commit] of [
      ["move", MOVE, "commit"],
      ["bad move", UNDO, ""],
      ["return", RETURN, "return-commit"],
      ["bad return", KEEP, ""],
    ] as const)
      // Nothing happens between the end of one step and the start of the next, so "before" covers both.
      for (const at of [
        ...steps.map((s) => `before:${s}`),
        `after:${commit || steps.at(-1)}`,
        `after:${steps.at(-1)}`,
      ]) {
        const title = `${victim} ${flow} ${at}`;
        n++;
        let visitors: Visitors | undefined;
        try {
          const returning = flow.endsWith("return");
          // Each case starts with the old site live, sometimes with a volume that is left from an earlier move.
          if (!/snapshot|restore/.test(at) && n % 2) await forgetOurVolume();
          else if (!(await ourVolume())) {
            await good(`before${n}`);
            assert((await goBack()).phase === "deleted", "going back");
          }
          const version = `v${n}`;
          if (returning) await good(version, { schema: flow === "bad return" ? 2 : 1 });
          const previous = returning ? version : "old",
            next = returning ? "old" : version;
          await live(previous);
          visitors = new Visitors(SITE, 25, 5);
          const before = { acked: new Set(rows.acked), unsure: new Set(rows.unsure) };
          await sleep(150);
          const key = `case-${n}`,
            bootBefore = await boot();
          await lease("shop");
          await failpoint(at, victim);
          const s = await spec("shop", version, {
            domain: SITE,
            behavior: flow === "bad move" ? "migrate-then-unhealthy" : "good",
            seconds: flow === "bad move" ? 1 : 8,
          });
          const body = returning ? { key, ref: refOf("shop"), oldData: false } : { key, ref: refOf("shop"), spec: s };
          void api.call("POST", returning ? "/apps/return" : "/apps/release", body, { retry: false }).catch(() => {});
          if (victim === "power-loss") await rebooted(bootBefore);
          else
            for (
              let i = 0;
              await point()
                .then((p) => p.armed)
                .catch(() => null);
              i++
            ) {
              assert(i < 800, "step never reached");
              await sleep(25);
            }
          const crashed = performance.now();
          const op = (await settled()).ops.at(-1)!;
          assert(op.key === key, "the request was not recorded");
          // The rule, worked out here and not by asking hostd.
          const step = at.split(":")[1]!,
            order = steps as readonly string[];
          const committed = !!commit && (order.indexOf(step) > order.indexOf(commit) || at === `after:${commit}`);
          const expected = flow.startsWith("bad")
            ? previous
            : committed || victim === "kill-caddy"
              ? next
              : victim === "kill-docker"
                ? op.phase === "failed"
                  ? previous
                  : next
                : previous;
          // Docker 29 leaves "unless-stopped" containers down when it crashes itself. While we are not moving the site, that
          // is how it is without us too, so the owner starts it. At every other moment hostd must do it.
          const notOurs = [
            "before:check-domain",
            "before:get-image",
            "before:create",
            "before:maintenance",
            "after:undo-open",
            "before:return-remove",
            "before:return-finish",
            "after:return-finish",
          ];
          if (
            victim === "kill-docker" &&
            expected === "old" &&
            notOurs.includes(at) &&
            !(await oldContainer()).startsWith("true")
          ) {
            byHand++;
            await vm("docker start old-shop");
          }
          await live(expected, 60_000);
          slowest[victim] = Math.max(slowest[victim] ?? 0, Math.round(performance.now() - crashed));
          assert(
            (op.phase === "failed") === (expected === previous),
            `the request ended as ${op.phase}, but ${expected} is live`,
          );
          await sleep(150);
          await visitors.stop();
          for (const id of visitors.acked) rows.acked.add(id);
          for (const id of visitors.unsure) rows.unsure.add(id);
          assertVersions(visitors.answers, "shop", expected === previous ? [previous] : [previous, expected]);
          await containers(expected);
          await assertRows(SITE, rows);
          assert((await caddyfile()).includes("import /etc/caddy/avps/shop.test.old"), "the Caddyfile changed");
          // Ready for the next case.
          if (victim === "kill-caddy") await calmCaddy();
          if (expected !== "old") {
            const back = await goBack(flow === "bad return");
            assert(back.phase === "deleted", `going back: ${back.error}`);
            await live("old");
          }
          // The old version cannot read these, so they stayed behind in our volume. That is what --old-data says.
          if (flow === "bad return") Object.assign(rows, before);
        } catch (e) {
          await visitors?.stop();
          const error = (e as Error).message;
          failures.push({ case: title, error });
          console.log(
            `  FAIL ${title}: ${error}\n${(await vm("journalctl -u avps-hostd -n 25 --no-pager -o cat").catch(() => "")).replace(/^/gm, "      ")}`,
          );
          await failpoint().catch(() => {});
          await resume().catch(() => {});
          await start();
        }
      }
  try {
    await assertNeverTwo();
  } catch (e) {
    failures.push({ case: "never two together", error: (e as Error).message });
  }
  if (failures.length) throw Object.assign(new Error(`${failures.length} of ${n} cases failed`), { details: failures });
  return { cases: n, startedByHand: byHand, rows: rows.acked.size, slowestRecoveryMs: slowest };
}

/** Several crashes at random moments, in both directions. */
async function random() {
  await fresh();
  await does();
  const rows = { acked: new Set<string>(), unsure: new Set<string>() };
  const outcome = { moved: 0, stayed: 0, returned: 0, keptOurs: 0, neverAccepted: 0, crashes: 0, startedByHand: 0 };
  let current = "old";
  for (let i = 1; i <= Number(process.env.ROUNDS ?? 50); i++) {
    const returning = current !== "old",
      isGood = Math.random() < 0.75,
      version = `r${i}`;
    const visitors = new Visitors(SITE, 25, 5);
    const bootBefore = await boot();
    await lease("shop");
    const s = await spec("shop", version, {
      domain: SITE,
      behavior: isGood ? "good" : "migrate-then-unhealthy",
      seconds: isGood ? 8 : 1,
    });
    void api
      .call(
        "POST",
        returning ? "/apps/return" : "/apps/release",
        { key: `random-${i}`, ref: refOf("shop"), ...(returning ? { oldData: false } : { spec: s }) },
        { retry: false },
      )
      .catch(() => {});
    let rebooting = false;
    /** What the server was doing at the last moment that Docker crashed. */
    let atDockerCrash: string | undefined;
    for (let c = 0, max = 1 + Math.floor(Math.random() * 3); c < max && !rebooting; c++) {
      const wait = Math.random() * 1.5,
        what = ["hostd", "hostd", "hostd", "caddy", "docker", "power"][Math.floor(Math.random() * 6)]!;
      outcome.crashes++;
      if (what === "power") {
        rebooting = true;
        await vm(`echo 1 > /proc/sys/kernel/sysrq; (sleep ${wait}; echo b > /proc/sysrq-trigger) >/dev/null 2>&1 &`);
      } else if (what === "docker") {
        await sleep(wait * 1000);
        atDockerCrash = await vm(`${phaseOf(`random-${i}`)}; systemctl kill -s KILL docker || true`);
      } else await vm(`sleep ${wait}; systemctl kill -s KILL ${what === "hostd" ? "avps-hostd" : what} || true`);
    }
    if (rebooting) await rebooted(bootBefore);
    await sleep(200);
    try {
      const op = (await settled()).ops.find((o) => o.key === `random-${i}`);
      const previous = current;
      if (!op) outcome.neverAccepted++;
      else if (op.phase === "failed") outcome[returning ? "keptOurs" : "stayed"]++;
      else {
        assert(returning || isGood, "a bad version went live");
        current = returning ? "old" : version;
        outcome[returning ? "returned" : "moved"]++;
      }
      // As in the planned crashes: Docker 29 leaves the owner's container down when it crashes itself. That is only
      // accepted when hostd had not begun with the old container yet, or had already handed it back.
      if (atDockerCrash !== undefined && current === "old" && !(await oldContainer()).startsWith("true")) {
        const row = (await sql<{ old_touched: number }>(`SELECT old_touched FROM ops WHERE key='random-${i}'`))[0];
        const handedBack = ["failed", "deleted", ...(returning ? ["committed"] : [])].includes(atDockerCrash);
        assert(
          !row || (!returning && !row.old_touched) || handedBack,
          `hostd left the old container down; when Docker crashed, the release was "${atDockerCrash}"`,
        );
        outcome.startedByHand++;
        await vm("docker start old-shop");
      }
      await live(current, 60_000);
      await containers(current);
      await sleep(150);
      await visitors.stop();
      for (const id of visitors.acked) rows.acked.add(id);
      for (const id of visitors.unsure) rows.unsure.add(id);
      assertVersions(visitors.answers, "shop", current === previous ? [previous] : [previous, current]);
      await assertRows(SITE, rows);
      await calmCaddy();
    } catch (e) {
      await visitors.stop();
      throw Object.assign(new Error(`round ${i}: ${(e as Error).message}`), {
        details: await vm(
          `echo "docker crashed during: ${atDockerCrash}"; docker ps -a --format '{{.Names}} {{.Status}}'; journalctl -u avps-hostd -u docker -u caddy -n 80 --no-pager -o short-precise | cut -c1-240`,
        ),
      });
    }
  }
  await assertNeverTwo();
  return { ...outcome, rows: rows.acked.size };
}
