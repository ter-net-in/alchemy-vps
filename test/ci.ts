// The example project, deployed in turns from this laptop and from its GitHub workflow.
//   bash test/prepare.sh && VM=avps2 bash -c 'limactl shell avps2 -- sudo bash -s < test/ci-vm.sh' && bun test/ci.ts
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connection } from "../src/connection.ts";
import type { Identity } from "../src/protocol.ts";
import { api, ask, assert, IP, REPO, reset, sleep, sql, suite, target, vm } from "./lib.ts";
import { dir, good, home, Project, runner } from "./project.ts";
import { version } from "../package.json";

const SECRETS = { GREETING_TOKEN: "planted-token-7171", ALCHEMY_STATE_PASSPHRASE: "planted-passphrase-8282" };
const hello = new Project("hello", SECRETS);
const project = hello.folder;

const here = (...cmd: string[]) => hello.run(cmd);

const git = (...args: string[]) => hello.git(...args);

const commit = (message: string) => hello.commit(message);

const laptop = (command: string) =>
  good(here("bunx", "alchemy", command, "--stage", "prod", ...(command === "deploy" ? ["--yes"] : [])));

const planned = async () => (await laptop("plan")).match(/\d+ to (create|update|replace|delete)/)?.[0] ?? "empty";

const cli = (...args: string[]) => here("bunx", "alchemy-vps", ...args);

async function prepare() {
  if (existsSync(project)) return;
  cpSync(`${REPO}/examples/github-actions`, project, {
    recursive: true,
    filter: (f) => !/node_modules|\.alchemy/.test(f),
  });
  mkdirSync(join(project, "vendor"));
  const packed = Bun.spawnSync(
    ["bun", "pm", "pack", "--quiet", "--filename", join(project, "vendor/alchemy-vps.tgz")],
    { cwd: REPO },
  );
  assert(packed.exitCode === 0, packed.stderr.toString());
  // This checkout, not the version on npm.
  const manifest = join(project, "package.json");
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  pkg.dependencies["@ternetin/alchemy-vps"] = "file:./vendor/alchemy-vps.tgz";
  writeFileSync(manifest, JSON.stringify(pkg, null, 2));
  const id = JSON.parse(await vm("cat /etc/avps/config.json")).serverId as string;
  const file = join(project, "alchemy.run.ts");
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace("vps_00000000", id).replace("hello.example.com", "hello.test"),
  );
  await good(here("bun", "install"));
  await good(
    here(
      `${REPO}/node_modules/.bin/tsc`,
      "--noEmit",
      "--skipLibCheck",
      "--module",
      "preserve",
      "--strict",
      "--target",
      "esnext",
      "--allowImportingTsExtensions",
      "--typeRoots",
      `${REPO}/node_modules/@types`,
      "--types",
      "bun",
      "alchemy.run.ts",
    ),
  );
  await git("init", "-q", "-b", "main");
  await commit("first");
}

/** What `ci add` printed, ready for GitHub. */
let github: { key: string; ssh: string; knownHosts: string };

async function addKey(name = "github") {
  const text = await good(cli("ci", "add", `deploy@${IP}`, name, "--yes"));
  const file = join(home, ".ssh", `alchemy-vps-${name}`);
  const value = (variable: string) => text.match(new RegExp(`${variable} --body '(.*)'`))![1]!;
  assert(text.includes(`gh secret set VPS_SSH_KEY < ${file}`) && !text.includes("PRIVATE KEY"), text);
  return { file, key: readFileSync(file, "utf8"), ssh: value("VPS_SSH"), knownHosts: value("VPS_KNOWN_HOSTS") };
}

const clearKeys = () => vm("pkill -KILL -u avps-ci; userdel avps-ci 2>/dev/null; rm -rf /var/lib/avps-ci; true");

const workflow = () =>
  hello.workflow({ knownHosts: github.knownHosts, secrets: { VPS_SSH_KEY: github.key, ...SECRETS } });

const page = async () => (await ask("hello.test")).body;

const edit = (from: string, to: string) => hello.edit("server.ts", from, to);

/** A line of the key that holds the private part. */
const keyLine = (key: string) => key.split("\n")[3]!;

const lastClient = async () =>
  (await sql<{ client: string }>("SELECT client FROM ops ORDER BY id DESC LIMIT 1"))[0]!.client;

await suite("ci", {
  async "1-what-the-key-can-do"() {
    await reset();
    await clearKeys();
    await prepare();
    const key = await addKey();

    const as = (...args: string[]) =>
      Bun.spawnSync(
        [
          "/usr/bin/ssh",
          "-F",
          "none",
          "-i",
          key.file,
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "BatchMode=yes",
          "-o",
          `UserKnownHostsFile=${target.knownHostsFile}`,
          "-o",
          "ExitOnForwardFailure=yes",
          ...args,
        ],
        { stdin: Buffer.from("typed\n"), timeout: 8000 },
      );

    // It gets no shell and no files: whatever is asked, the server only runs `cat`.
    const shell = as(key.ssh, "id; cat /etc/passwd");
    assert(shell.stdout.toString() === "typed\n", `a command ran: ${shell.stdout}`);
    const copy = Bun.spawnSync(
      [
        "/usr/bin/sftp",
        "-F",
        "none",
        "-i",
        key.file,
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        `UserKnownHostsFile=${target.knownHostsFile}`,
        "-b",
        "-",
        key.ssh,
      ],
      { stdin: Buffer.from("ls /etc\n"), timeout: 8000 },
    );
    assert(copy.exitCode !== 0, "sftp works");

    // No way to other ports of the server, in both directions.
    const forward = async (to: string, get: string) => {
      const p = Bun.spawn(
        [
          "/usr/bin/ssh",
          "-F",
          "none",
          "-i",
          key.file,
          "-o",
          "IdentitiesOnly=yes",
          "-o",
          "BatchMode=yes",
          "-o",
          `UserKnownHostsFile=${target.knownHostsFile}`,
          "-L",
          to,
          key.ssh,
          "cat",
        ],
        { stdin: "pipe", stdout: "ignore", stderr: "pipe" },
      );
      await sleep(700);
      const r = Bun.spawnSync(["curl", "-s", "-m", "3", ...get.split(" ")]);
      p.kill();
      return r.stdout.toString();
    };

    const socket = join(dir, "h");
    const reached = await forward(`${socket}:/run/avps/hostd.sock`, `--unix-socket ${socket} http://x/identity`);
    assert(/serverId/.test(reached), `even hostd is out of reach: ${reached}`);
    assert(
      (await forward("28019:localhost:2019", "http://127.0.0.1:28019/config/")) === "",
      "Caddy's admin interface can be reached",
    );
    assert(
      (await forward("28019:127.0.0.1:2019", "http://127.0.0.1:28019/config/")) === "",
      "Caddy's admin interface can be reached by address",
    );
    assert(
      (await forward(`${dir}/d:/run/docker.sock`, `--unix-socket ${dir}/d http://x/version`)) === "",
      "Docker can be reached",
    );
    assert(as("-R", "28020:127.0.0.1:1", key.ssh, "cat").exitCode !== 0, "the key can open a port on the server");
    assert(
      (await vm("id -nG avps-ci; stat -c '%U %a' /var/lib/avps-ci/.ssh/authorized_keys")) === "avps\nroot 644",
      "wrong rights",
    );

    // Several keys, and taking one away.
    const second = await addKey("other-repo");
    assert((await good(cli("ci", "list", `deploy@${IP}`))).trim() === "github\nother-repo", "wrong list");
    const again = await cli("ci", "add", `deploy@${IP}`, "github", "--yes");
    assert(again.code !== 0 && /exists already/.test(again.text), again.text);
    const open = new Connection({
      destination: key.ssh,
      identityFile: key.file,
      knownHostsFile: target.knownHostsFile,
    });
    await open.call<Identity>("GET", "/identity");
    await good(cli("ci", "remove", `deploy@${IP}`, "github", "--yes"));
    assert(
      await open.call("GET", "/identity", undefined, { retry: false }).then(
        () => false,
        () => true,
      ),
      "an open connection survived",
    );
    open.close();
    assert(as(key.ssh, "x").exitCode === 255, "the removed key still works");
    const left = new Connection({
      destination: second.ssh,
      identityFile: second.file,
      knownHostsFile: target.knownHostsFile,
    });
    await left.call<Identity>("GET", "/identity");
    left.close();
    const gone = await cli("ci", "remove", `deploy@${IP}`, "github", "--yes");
    assert(gone.code !== 0 && /no key named/.test(gone.text), gone.text);
    // A server that does not let the new user in: say so, and leave nothing behind.
    await vm(
      "echo 'AllowUsers deploy ME' > /etc/ssh/sshd_config.d/test.conf; systemctl reload ssh || systemctl restart ssh".replace(
        "ME",
        process.env.USER!,
      ),
    );
    const barred = await cli("ci", "add", `deploy@${IP}`, "barred", "--yes");
    await vm("rm /etc/ssh/sshd_config.d/test.conf; systemctl reload ssh || systemctl restart ssh");
    assert(
      barred.code !== 0 && /AllowUsers/.test(barred.text) && !existsSync(join(home, ".ssh/alchemy-vps-barred")),
      barred.text,
    );
    assert((await good(cli("ci", "list", `deploy@${IP}`))).trim() === "other-repo", "a key was left behind");
    return "reaches hostd; no shell, files, ports, Docker or other keys";
  },

  async "2-laptop-and-ci-take-turns"() {
    await reset();
    await clearKeys();
    await prepare();
    rmSync(join(home, ".ssh"), { recursive: true, force: true });
    github = await addKey();
    const all: string[] = [];

    const ci = async () => {
      const t = await good(workflow());
      all.push(t);
      return t;
    };

    const mac = async (command: string) => {
      const t = await laptop(command);
      all.push(t);
      return t;
    };

    await ci();
    assert(/opened 1 times/.test(await page()), await page());
    assert(/^GitHub Actions run/.test(await lastClient()), await lastClient());
    assert((await planned()) === "empty", "the laptop does not agree with CI after the first deploy");

    edit("Hello!", "Hello from the laptop!");
    await commit("second");
    assert((await planned()) === "1 to update", "the change is not in the plan");
    await mac("deploy");
    assert(/from the laptop! This page was opened 3 times/.test(await page()), "wrong version, or lost data");
    const nothing = await ci();
    assert(!/sending|updating/.test(nothing), `CI deployed the same commit again:\n${nothing.slice(-1500)}`);

    edit("the laptop", "CI");
    await commit("third");
    await ci();
    assert(/from CI! This page was opened 4 times/.test(await page()), "wrong version, or lost data");
    assert((await planned()) === "empty", "the laptop does not agree with CI");

    // Both at the same moment: one wins, the other stops before it changes anything.
    edit("CI", "both");
    await commit("fourth");
    writeFileSync(
      join(project, "Dockerfile"),
      readFileSync(join(project, "Dockerfile"), "utf8").replace("COPY", `RUN sleep 20 # ${Date.now()}\nCOPY`),
    );
    await commit("slow");
    const processes: string[] = [];
    let watching = true;
    const watcher = (async () => {
      while (watching) {
        processes.push(
          Bun.spawnSync(["ps", "-Awwo", "args"]).stdout.toString(),
          runner("ps -ewwo args").text,
          await vm("ps -ewwo args"),
        );
        await sleep(300);
      }
    })();
    const running = workflow();
    for (let i = 0; !(await sql("SELECT 1 FROM leases")).length; i++) {
      assert(i < 600, "CI never started");
      await sleep(200);
    }
    const loser = await here("bunx", "alchemy", "deploy", "--stage", "prod", "--yes");
    assert(
      loser.code !== 0 && /another deploy \(GitHub Actions run .*\) holds/.test(loser.text),
      loser.text.slice(-1500),
    );
    all.push(loser.text, await good(running));
    watching = false;
    await watcher;
    assert(/from both! This page was opened 5 times/.test(await page()), await page());

    // Every planted secret, everywhere it should not be. The runner was told not to hide them. Each place also has a
    // word that must be found there: a search that finds nothing proves something only if it could have found it.
    const image = `i=$(docker ps -q --filter label=avps.op | xargs docker inspect -f '{{.Image}}')`;
    const places: Record<string, [text: string, control: string]> = {
      "the output": [all.join("\n"), "sending"],
      "the process lists": [processes.join("\n"), "alchemy deploy"],
      "the server's logs": [
        await vm("journalctl -o cat --no-pager --since @$(cat /var/lib/avps-reset-at)"),
        `hostd ${version} is ready`,
      ],
      "the saved state": [
        JSON.stringify([
          await sql("SELECT * FROM state"),
          await sql("SELECT * FROM outputs"),
          await sql("SELECT spec, error, client FROM ops"),
        ]),
        "hello.test",
      ],
      "the image's description": [await vm(`${image}; docker history --no-trunc $i; docker inspect $i`), "bun"],
      "the image's files": [
        await vm(
          `cat > /tmp/avps-words; ${image}; d=$(mktemp -d); docker save $i | tar -x -C $d; for f in $d/blobs/sha256/*; do (gzip -dc $f 2>/dev/null || cat $f) | grep -aohFf /tmp/avps-words | sort -u; done; rm -r $d /tmp/avps-words`,
          ["This page was opened", ...Object.values(SECRETS), keyLine(github.key)].join("\n"),
        ),
        "This page was opened",
      ],
    };
    for (const [where, [text, control]] of Object.entries(places)) {
      assert(text.includes(control), `the search in ${where} does not work: "${control}" is not there`);
      for (const s of [...Object.values(SECRETS), keyLine(github.key)])
        assert(!text.includes(s), `a secret is in ${where}`);
    }
    // The app's own secret has one home: hostd's database, which only root can read. The passphrase and the key never get there.
    const files = await vm(
      `cat > /tmp/avps-words; grep -rlaFf /tmp/avps-words /var/lib/avps /etc/avps /etc/caddy /run/avps 2>/dev/null; rm /tmp/avps-words`,
      `${SECRETS.GREETING_TOKEN}\n`,
    );
    assert(
      files !== "" && files.split("\n").every((f) => f.startsWith("/var/lib/avps/hostd.sqlite")),
      `the app's secret is in: ${files}`,
    );
    const never = await vm(
      `cat > /tmp/avps-words; grep -rlaFf /tmp/avps-words /var/lib/avps /etc/avps /etc/caddy /run/avps 2>/dev/null; rm /tmp/avps-words`,
      `${SECRETS.ALCHEMY_STATE_PASSPHRASE}\n${keyLine(github.key)}\n`,
    );
    assert(never === "", `the passphrase or the key is in: ${never}`);
    return { deploys: (await sql("SELECT id FROM ops")).length, checked: Object.keys(places) };
  },

  async "3-a-cancelled-workflow"() {
    await prepare();
    github ??= await addKey("again");
    const before = await page();
    edit("both", "nobody");
    writeFileSync(
      join(project, "Dockerfile"),
      readFileSync(join(project, "Dockerfile"), "utf8").replace(/sleep 20.*/, `sleep 20; : ${Date.now()}`),
    );
    await commit("cancelled");
    const run = workflow();
    for (let i = 0; !/building/.test(await vm("pgrep -f '[b]uildx build' >/dev/null && echo building || true")); i++) {
      assert(i < 300, "the build never started");
      await sleep(200);
    }
    runner("pkill -KILL -u runner act; pkill -KILL -u runner bun; pkill -KILL -u runner ssh; true");
    assert((await run).code !== 0, "the workflow was not cancelled");
    for (let i = 0; (await vm("pgrep -f '[b]uildx build' || true")) !== ""; i++) {
      assert(i < 200, "the build goes on without the workflow");
      await sleep(500);
    }
    assert((await page()).split("!")[0] === before.split("!")[0], `a cancelled deploy went live: ${await page()}`);
    edit("nobody", "the next one");
    await commit("next");
    await sql("DELETE FROM leases"); // as if a minute had passed
    await laptop("deploy");
    assert(/from the next one!/.test(await page()), await page());
    return "nothing went live, and the next deploy works";
  },
});
