// Apps from a Dockerfile, with the real Alchemy CLI against the real hostd.
//   bash test/prepare.sh && bun test/source.ts [number ...]
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grants, owner, set, a } from "./grant-lib.ts";
import { listFiles } from "../src/context.ts";
import type { BuildView, OpView } from "../src/protocol.ts";
import { Cli, ok, PROMPT, refused } from "./cli.ts";
import { api, ask, assert, cli, lease, refOf, reset, settled, sleep, spec, sql, suite, vm } from "./lib.ts";

const STACK = `${import.meta.dir}/source-stack`;
const made: string[] = [];
process.on("exit", () => made.forEach((d) => rmSync(d, { recursive: true, force: true })));

const sh = (cwd: string, ...cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { cwd });
  assert(r.exitCode === 0, `${cmd.join(" ")}: ${r.stderr}`);
  return r.stdout.toString();
};

/** A small project in its own git repository. */
class Project {
  readonly dir = mkdtempSync(join(tmpdir(), "avps-project-"));

  constructor(version = "v1", files: Record<string, string> = {}) {
    made.push(this.dir);
    cpSync(`${import.meta.dir}/source-app/Dockerfile`, join(this.dir, "Dockerfile"));
    cpSync(`${import.meta.dir}/app/server.ts`, join(this.dir, "server.ts"));
    this.write({ version, ".gitignore": "data\n", ...files });
    sh(this.dir, "git", "init", "-q");
    this.commit();
  }

  write(files: Record<string, string>) {
    for (const [p, t] of Object.entries(files)) {
      mkdirSync(join(this.dir, p, ".."), { recursive: true });
      writeFileSync(join(this.dir, p), t);
    }
    return this;
  }

  /** Adds steps before the last line of the Dockerfile. */
  steps(...lines: string[]) {
    const d = readFileSync(`${import.meta.dir}/source-app/Dockerfile`, "utf8")
      .trim()
      .split("\n");
    return this.write({ Dockerfile: [...d.slice(0, -1), ...lines, d.at(-1)].join("\n") + "\n" });
  }

  commit() {
    sh(this.dir, "git", "add", "-A");
    sh(this.dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
  }
}

let count = 0;

const alchemy = (args: string[], p: Project | string, stage = "prod", env: Record<string, string> = {}, tty = false) =>
  new Cli(`S${++count}`, [...args, "--stage", stage], {
    folder: STACK,
    tty,
    env: { CONTEXT: typeof p === "string" ? p : p.dir, ...env },
  });

const deploy = (p: Project | string, stage?: string, env?: Record<string, string>) =>
  alchemy(["deploy", "--yes"], p, stage, env);

const plan = async (p: Project | string, env?: Record<string, string>) => {
  const { text } = await ok(alchemy(["plan"], p, "prod", env));
  return /to (create|update|replace|delete)/.test(text) ? text.match(/\d+ to \w+/)![0] : "empty";
};

const version = async (domain = "prod.test") => (await ask(domain)).version;

const is = async (expected: string, domain?: string) => {
  const v = await version(domain);
  assert(v === expected, `${v} is live, expected ${expected}`);
};

const same = (what: string, got: unknown, want: unknown) =>
  assert(
    JSON.stringify(got) === JSON.stringify(want),
    `${what}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`,
  );

const built = async () => (await vm("docker images avps-build -q | wc -l")).trim();

const uploads = () => vm("ls /var/lib/avps/uploads | wc -l");

const contents = (label = "api") =>
  vm(`docker exec $(docker ps -q --filter label=avps.app=Source/prod/${label}) find /app -type f -o -type l | sort`);

/** Regular visitors of another app, while something else happens. */
async function visiting<T>(domain: string, run: () => Promise<T>) {
  const bad: string[] = [];
  let stop = false;

  const visitor = async (request: () => ReturnType<typeof ask>, status: number) => {
    const times: number[] = [];
    while (!stop) {
      const a = await request();
      a.status === status ? times.push(a.end - a.start) : bad.push(`${a.status} ${a.error ?? ""}`);
      await sleep(50);
    }
    times.sort((x, y) => x - y);
    return {
      answers: times.length,
      medianMs: Math.round(times[times.length >> 1]!),
      slowestMs: Math.round(times.at(-1)!),
    };
  };

  const reads = visitor(() => ask(domain, "/", {}, 60_000), 200);
  const writes = visitor(() => ask(domain, `/rows?id=${crypto.randomUUID()}`, { method: "POST" }, 60_000), 201); // each one waits for the disk
  try {
    await run();
  } finally {
    stop = true;
  }
  return { reads: await reads, writes: await writes, bad };
}

await suite("source", {
  async "1-deploy-from-a-dockerfile"() {
    await reset();
    const p = new Project("v1", { "data/real.txt": "made-up personal data" });
    const first = await ok(deploy(p));
    await is("v1");
    same(
      "files in the image",
      (await contents()).split("\n"),
      ["Dockerfile", ".gitignore", "flavor", "server.ts", "version"].map((f) => `/app/${f}`).sort(),
    );
    same("the plan after it", await plan(p), "empty");
    utimesSync(join(p.dir, "version"), 1000, 1000);
    same("the plan after touching a file", await plan(p), "empty");
    // Another machine with the same commit agrees.
    const copy = `${p.dir}-ci`;
    made.push(copy);
    sh(p.dir, "git", "clone", "-q", p.dir, copy);
    same("the plan from a fresh checkout", await plan(copy), "empty");

    p.write({ version: "v2" });
    same("the plan after a change", await plan(p), "1 to update");
    await ok(deploy(p));
    await is("v2");
    same("the plan after it", await plan(p), "empty");
    // Back to the old code: that image is still here.
    p.write({ version: "v1" });
    const back = await ok(deploy(p));
    await is("v1");
    assert(!/sending/.test(back.text), `it was built again:\n${back.text.slice(-500)}`);
    same("the plan with another build argument", await plan(p, { FLAVOR: "vanilla" }), "1 to update");
    await ok(deploy(p, "prod", { FLAVOR: "vanilla" }));
    same(
      "the build argument",
      await vm("docker exec $(docker ps -q --filter label=avps.app=Source/prod/api) cat /app/flavor"),
      "vanilla",
    );
    const status = await cli("status");
    assert(/built from source [0-9a-f]{12}/.test(status.text), status.text);
    // Rolling back uses the kept image, also after the build's own tag is gone.
    await api.call("POST", "/debug/sweep", {});
    same("build tags after the clean-up", await built(), "0");
    const undo = await cli("rollback", "--stack", "Source", "--stage", "prod", "api", "--yes");
    assert(undo.code === 0, undo.text);
    same(
      "the build argument",
      await vm("docker exec $(docker ps -q --filter label=avps.app=Source/prod/api) cat /app/flavor"),
      "plain",
    );
    same("the plan with the code of that version", await plan(p), "1 to update"); // only the saved state
    const adopt = await ok(deploy(p));
    assert(/already runs this version/.test(adopt.text) && !/sending/.test(adopt.text), adopt.text.slice(-500));
    same("the last plan", await plan(p), "empty");
    return {
      printed: first.text
        .split("\n")
        .filter((l) => /sending|sent|building/.test(l))
        .map((l) => l.trim())
        .slice(0, 4),
    };
  },

  async "2-same-files-as-docker"() {
    // Docker itself, on a folder, is the judge of what a .dockerignore means.
    const p = new Project("v1", {
      ".dockerignore":
        "# comment\n**/node_modules\n*.log\nsecret*\n!secret-but-wanted\n/data\ndocs/**\n!docs/keep\nsrc/*/tmp\n**/.git\na?c\n[xy].txt\nspaces in name\n.dockerignore\n",
      "node_modules/a/x.js": "x",
      "sub/node_modules/y.js": "y",
      "a.log": "l",
      "sub/b.log": "kept: the pattern is only for the top",
      secret1: "s",
      "secret-but-wanted": "w",
      "data/real": "d",
      "sub/data/kept": "k",
      "docs/a.md": "a",
      "docs/keep/b.md": "b",
      "src/one/tmp/t": "t",
      "src/one/ok": "o",
      abc: "x",
      "ab/c": "kept",
      "x.txt": "x",
      "z.txt": "z",
      "spaces in name": "s",
      "é ü.txt": "u",
      "deep/er/ünï": "u",
    });
    Bun.spawnSync(["ln", "-s", "z.txt", "link"], { cwd: p.dir });
    const ours = (await listFiles({ context: p.dir })).entries.map((e) => e.path).sort();
    const tar = Bun.spawnSync(["tar", "--no-xattrs", "--exclude", "./.git", "-cf", "-", "."], {
      cwd: p.dir,
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    }).stdout;
    const encoded = Buffer.from(tar).toString("base64");
    const theirs = (
      await vm(
        "rm -rf /tmp/parity; mkdir /tmp/parity; cd /tmp/parity; base64 -d | tar -xf - 2>/dev/null; printf 'FROM oven/bun:1.4.4-slim\\nCOPY . /x\\n' > /tmp/parity.Dockerfile; docker build -q -f /tmp/parity.Dockerfile -t avps-parity . >/dev/null; docker run --rm avps-parity sh -c 'cd /x && find . -type f -o -type l'; docker rmi avps-parity >/dev/null",
        encoded,
      )
    )
      .split("\n")
      .map((f) => f.slice(2).normalize("NFC"))
      .sort();
    same(
      "the files",
      ours.map((f) => f.normalize("NFC")),
      theirs,
    );
    return { files: ours.length };
  },

  async "3-files-change-while-waiting"() {
    await reset();
    const p = new Project("v1");
    for (const [first, next] of [
      [true, "v1"],
      [false, "v2"],
    ] as const) {
      if (!first) p.write({ version: next });
      const c = alchemy(["deploy"], p, "prod", {}, true);
      await c.sees(PROMPT, 30_000);
      await sleep(1000);
      p.write({ version: "sneaked-in" });
      c.type("\r");
      await refused(c, /changed after the plan was made/);
      if (first) {
        assert(
          (await sql("SELECT * FROM ops")).length === 0 && (await built()) === "0",
          "something was built or deployed",
        );
        p.write({ version: "v1" });
        await ok(deploy(p));
      }
      await is("v1");
    }
    return "both a first deploy and an update stop";
  },

  async "3b-the-folder-is-gone"() {
    await reset();
    // The first deploy fails on the server, and then its folder disappears.
    for (const end of ["destroy", "deploy"]) {
      const p = new Project();
      await refused(deploy(p, "prod", { DOMAIN: "plain.test" }), /already served/);
      rmSync(p.dir, { recursive: true });
      if (end === "destroy") await ok(alchemy(["destroy", "--yes"], p, "prod", { DOMAIN: "plain.test" }));
      else {
        await ok(deploy(new Project("moved")));
        await is("moved");
      }
    }
    await refused(deploy("/nowhere", "other"), /ENOENT|does not exist/);
    return "destroyed, and deployed from another folder";
  },

  async "4-a-build-that-fails"() {
    await reset();
    const p = new Project("v1");
    await ok(deploy(p));
    p.steps("RUN echo the-reason-is-here && exit 7").write({ version: "v2" });
    const c = deploy(p);
    await refused(c, /the build failed[\s\S]*the-reason-is-here/);
    await is("v1");
    same("releases", (await sql("SELECT id FROM ops")).length, 1);
    same("uploads left", await uploads(), "0");
    // The same source again: a real second try, not the remembered answer.
    const again = deploy(p);
    await refused(again, /the build failed/);
    assert(/sending/.test(again.text), "it was not tried again");
    p.write({ Dockerfile: "FROM nothing-like-this.invalid/x\n" });
    await refused(deploy(p), /the build failed/);
    await refused(deploy(p, "prod", { DOCKERFILE: "nope" }), /there is no nope/);
    await refused(deploy(p, "prod", { TARGET: "nope" }), /the build failed/);
    p.steps().write({ ".env": "TOKEN=planted-env-secret\n" });
    await refused(alchemy(["plan"], p), /\.env would be sent/);
    await refused(alchemy(["deploy", "--yes"], p, "fresh"), /\.env would be sent/);
    p.write({ ".gitignore": "data\n.env\n" });
    await ok(deploy(p));
    await is("v2");
    assert(!(await contents()).includes(".env"), ".env is in the image");
    // A Dockerfile somewhere else, with several stages.
    p.write({
      "deploy/web.Dockerfile": `${readFileSync(join(p.dir, "Dockerfile"), "utf8").replace("slim\n", "slim AS good\n")}FROM good AS bad\nCMD ["false"]\n`,
      version: "v3",
    });
    await ok(deploy(p, "prod", { DOCKERFILE: "./deploy/web.Dockerfile", TARGET: "good" }));
    await is("v3");
    return "the old version stays, and the reason is shown";
  },

  async "5-crashes-during-a-build"() {
    await reset();
    await emptyCache();
    const p = new Project("v0");
    await ok(deploy(p));
    const big = Buffer.concat(
      Array.from({ length: 800 }, () => Buffer.from(crypto.getRandomValues(new Uint8Array(65_536)))),
    );
    const outcome: Record<string, number> = {};

    const during = async (what: string, wait: (c: Cli) => Promise<unknown>, act: () => Promise<unknown>) => {
      const v = `after-${what}`;
      p.steps(`RUN sleep 5 # ${what}`).write({ version: v });
      const c = deploy(p);
      await wait(c);
      const at = Date.now();
      await act().catch(() => {});
      await ok(c);
      await is(v);
      outcome[what] = Date.now() - at;
      same("uploads left", await uploads(), "0");
    };

    const inBuild = (c: Cli) => c.sees(/RUN sleep 5/, 60_000);
    await during("hostd-killed-while-building", inBuild, () => vm("systemctl kill -s KILL avps-hostd"));
    await during("power-loss-while-building", inBuild, () =>
      vm("echo 1 > /proc/sys/kernel/sysrq; (sleep .1; echo b > /proc/sysrq-trigger) >/dev/null 2>&1 &"),
    );
    writeFileSync(join(p.dir, "big.bin"), big);

    const sending = async () => {
      for (let i = 0; !(Number(await vm("cat /var/lib/avps/uploads/* 2>/dev/null | wc -c")) > 4e6); i++) {
        assert(i < 200, "nothing was sent");
      }
    };

    await during("hostd-killed-while-sending", sending, () => vm("systemctl kill -s KILL avps-hostd"));
    rmSync(join(p.dir, "big.bin"));

    // The client disappears. Nothing of its build goes live, and the next deploy just works.
    p.steps("RUN sleep 5 # client").write({ version: "client-killed" });
    const lost = deploy(p);
    await inBuild(lost);
    lost.signal("SIGKILL");
    await lost.exit();
    await is("after-hostd-killed-while-sending");
    p.write({ version: "after-client" });
    await sql("DELETE FROM leases"); // as if its lock had ended
    await ok(deploy(p));
    await is("after-client");

    // Docker itself dies: this build fails, the app comes back, the next try works.
    p.steps("RUN sleep 5 # docker").write({ version: "after-docker" });
    const d = deploy(p);
    await inBuild(d);
    await vm("systemctl kill -s KILL docker || true");
    const code = await d.exit();
    if (code !== 0) {
      assert(/the build failed/.test(d.text), d.text.slice(-600));
      await settled();
      await ok(deploy(p));
    }
    await is("after-docker");
    await assertRunning();
    return { ...outcome, dockerKilled: code === 0 ? "deployed" : "failed, second try works" };
  },

  async "6-greedy-builds"() {
    await reset();
    await emptyCache();
    const protectedDeploy = (p: Project, stage = "prod") => deploy(p, stage, { ALCHEMY_VPS_TOKEN: a });
    await set({ stages: ["prod", "other"].map((stage) => ({ stack: "Source", stage, tokenHash: owner.tokenHash })) });
    try {
      const p = new Project("v1"),
        other = new Project("w1");
      await ok(protectedDeploy(p));
      await ok(protectedDeploy(other, "other"));
      const quiet = await visiting("other.test", () => sleep(5000));
      const result: Record<string, unknown> = { quiet };

      const greedy = async (what: string, step: string, why?: RegExp) => {
        p.steps(step).write({ version: what });
        const seen = await visiting("other.test", async () => {
          const c = protectedDeploy(p);
          if (why) await refused(c, why);
          else await ok(c);
        });
        assert(!seen.bad.length, `${what}: the other app failed ${seen.bad.length} times: ${seen.bad[0]}`);
        if (why) await is(live);
        else {
          await is(what);
          live = what;
        }
        result[what] = seen;
      };

      let live = "v1";
      await greedy(
        "processor",
        `RUN for i in 1 2 3 4 5 6 7 8; do (timeout 8 sh -c 'while :; do :; done' &) ; done; sleep 9`,
      );
      await greedy(
        "memory",
        `RUN bun -e 'const a=[]; for(;;) a.push(Buffer.alloc(50e6, 1))'`,
        /needed more memory than/,
      );
      await greedy(
        "hidden-memory",
        `RUN bun -e 'const a=[]; for(;;) a.push(Buffer.alloc(50e6, 1))' || true`,
        /needed more memory than/,
      );
      const retry = protectedDeploy(p);
      await refused(retry, /needed more memory than/); // not saved by Docker's cache
      await greedy(
        "disk",
        `RUN for i in $(seq 100); do head -c 200M /dev/zero > /fill$i || exit 1; done`,
        /filling the disk/,
      );
      const free = Number(await vm("df --output=avail -B1M / | tail -1"));
      assert(free > 1024, `only ${free} MB is free after the build that filled the disk`);
      await greedy("normal", "RUN true");
      return { ...result, freeMbAfterwards: free };
    } finally {
      await vm(`rm -f ${grants}`);
    }
  },

  async "7-several-at-once"() {
    await reset();
    const p = new Project("v1").steps("RUN sleep 3");
    const both = [deploy(p, "one"), deploy(p, "two")];
    for (const c of both) await ok(c);
    await is("v1", "one.test");
    await is("v1", "two.test");
    same(
      "builds of the same source",
      await vm(
        "journalctl -u avps-hostd -b --since @$(cat /var/lib/avps-reset-at) -o cat | grep -c 'build .*: ready' || true",
      ),
      "1",
    );
    const second = new Project("w1").steps("RUN sleep 2");
    p.write({ version: "v2" });
    await ok(deploy(p, "prod", { SECOND_CONTEXT: second.dir }));
    await is("v2");
    await is("w1", "web.test");
    // One of two builds fails: the other app is deployed all the same.
    p.write({ version: "v3" });
    second.steps("RUN false").write({ version: "w2" });
    await refused(deploy(p, "prod", { SECOND_CONTEXT: second.dir }), /the build failed/);
    await is("v3");
    await is("w1", "web.test");
    return "same source is built once; two apps in one stack both arrive";
  },

  async "8-hostd-refuses"() {
    await reset();
    const source = "a".repeat(64),
      where = "stack=T&stage=a";

    const why = async (run: Promise<unknown>) =>
      run.then(
        () => "accepted",
        (e: { status?: number }) => e.status ?? String(e),
      );

    const call = (path: string, body: unknown) =>
      why(api.call("POST", `/builds/${path}?${where}`, body, { retry: false }));

    const put = (upload: string, at: number, bytes = 10) =>
      why(
        api.call("PUT", `/builds/upload?${where}&upload=${upload}&at=${at}`, new Uint8Array(bytes), { retry: false }),
      );

    same(
      "without a lock",
      [await call("find", { source }), await put(crypto.randomUUID(), 0), await call("start", {})],
      [409, 409, 409],
    );
    await lease("a");
    const upload = crypto.randomUUID();
    same(
      "odd uploads",
      [
        await put("../../etc/passwd", 0),
        await put(upload, 5),
        await put(upload, -1),
        await put(upload, 0),
        await put(upload, 10),
        await put(upload, 10),
        await put(upload, 21),
      ],
      [400, 410, 410, "accepted", "accepted", "accepted", 410],
    );
    // `take-over` starts the same program next to hostd. It must leave a deploy that is running alone.
    await cli("take-over", "nowhere.test", "--yes");
    same("its size", await vm(`stat -c %s /var/lib/avps/uploads/${upload}`), "20");
    const start = { source, upload, sha256: "b".repeat(64), dockerfile: "Dockerfile", args: {} };
    same(
      "odd builds",
      [
        await call("start", { ...start, source: "x" }),
        await call("start", { ...start, dockerfile: "../../etc/passwd" }),
        await call("start", { ...start, dockerfile: "/etc/passwd" }),
        await call("start", { ...start, target: "--privileged" }),
        await call("start", { ...start, args: { "a b": "c" } }),
        await call("start", start),
      ],
      [400, 400, 400, 400, 400, 410],
    );
    const s = await spec("a", "v1");
    const op = await api.call<OpView>("POST", "/apps/release", {
      key: crypto.randomUUID(),
      ref: refOf("a"),
      spec: { ...s, image: `source:${source}` },
    });
    let done = op;
    while (!done.settled) done = await api.call<OpView>("GET", `/ops/${op.id}`);
    assert(done.phase === "failed" && /no longer on the server/.test(done.error ?? ""), JSON.stringify(done));
    same(
      "nothing is left",
      [
        await vm("docker ps -aq --filter label=avps.app | wc -l"),
        (await api.call<BuildView>("POST", `/builds/find?${where}`, { source })).state,
      ],
      ["0", "missing"],
    );
    return "no lock, no build; odd names, places and parts are refused";
  },

  async "9-secrets-stay-out"() {
    await reset();
    const p = new Project("v1");
    const c = await ok(deploy(p));
    const history = await vm(
      "docker history --no-trunc $(docker ps -q --filter label=avps.app=Source/prod/api | xargs docker inspect -f '{{.Image}}')",
    );
    const logs = await vm("journalctl -b -u avps-hostd -u docker -u caddy -o cat");
    const state = JSON.stringify([
      await sql("SELECT * FROM state"),
      await sql("SELECT * FROM outputs"),
      await sql("SELECT spec, error FROM ops"),
    ]);
    const files = await vm(
      "grep -rl planted-secret /var/lib/avps/uploads /var/lib/avps/docker /etc/avps /tmp 2>/dev/null || true",
    );
    for (const [where, text] of Object.entries({ output: c.text, history, logs, state }))
      assert(!text.includes("planted-secret"), `a secret is in the ${where}`);
    assert(!files, `a secret is in ${files}`);
    return "not in output, image, logs, state or files of the build";
  },
});

/** A step that Docker remembers from an earlier run would not run again. */
function emptyCache() {
  return vm("docker buildx prune -af >/dev/null");
}

async function assertRunning() {
  await assertContainersOf(["Source/prod/api"]);
}

async function assertContainersOf(want: string[]) {
  const got = (await vm(`docker ps --filter label=avps.app --format '{{.Label "avps.app"}}'`)).split("\n").sort();
  same("running apps", got, want);
}
