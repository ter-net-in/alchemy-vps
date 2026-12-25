// test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && bun test/jobs.ts'
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { AppRef, AppStatus, DatabaseChange, JobRun, JobSpec, OpView } from "../src/protocol.ts";
import {
  api,
  ask,
  assert,
  assertNeverTwo,
  cli,
  failpoint,
  finished,
  image,
  imageIsGone,
  lease,
  pausedAt,
  point,
  refOf,
  release,
  reset,
  resume,
  settled,
  sleep,
  spec,
  sql,
  suite,
  vm,
  WORK,
} from "./lib.ts";
import { defaults as database, engine, pg } from "./database-settings.ts";
import { Cli, ok, PROMPT, refused } from "./cli.ts";

const ref = refOf("task");
const args = ["--stack", ref.stack, "--stage", ref.stage, ref.app];
const base = Date.parse("2026-03-28T12:00Z");

const move = (minute: number, advance?: number) =>
  api.call("POST", "/debug/job-clock", { time: base + minute * 60_000, advance });

const code = (source: string) => ["bun", "-e", source];

const sleepJob = code("console.log('started'); await Bun.sleep(300000)");

const request = <T>(action: string, extra = {}, r = ref, key: string = crypto.randomUUID()) =>
  api.call<T>("POST", `/jobs/${action}`, { ref: r, key, ...extra }, { retry: false });

const status = async (r = ref) => (await api.call<AppStatus[]>("POST", "/apps/status", { ref: r }))[0]!;

const history = async () => (await status()).job!.runs;

const manual = async (key?: string) => (await request<{ id: number }>("run", {}, ref, key)).id;

const result = (run: number) => api.call<JobRun>("POST", "/jobs/result", { ref, run });

const settings = async (o: Partial<JobSpec> = {}): Promise<JobSpec> => ({
  image: await image(),
  command: code("console.log(process.env.NAME)"),
  schedule: "0 1 * * *",
  env: { NAME: "hello" },
  volumes: [],
  secrets: { TOKEN: "secret-planted-12345" },
  ...o,
});

async function put(o: Partial<JobSpec> = {}, r = ref) {
  const op = await finished(await request<OpView>("release", { spec: await settings(o) }, r));
  assert(op.phase === "succeeded", `failed to deploy job: ${op.error}`);
  return op;
}

async function remove() {
  const op = await finished(await request<OpView>("delete"));
  assert(op.phase === "deleted", `failed to delete job: ${op.error}`);
}

async function setup() {
  await reset();
  await lease("task");
  await move(0);
}

async function until(check: () => Promise<boolean>, why: string, ms = 25_000) {
  const end = performance.now() + ms;
  while (!(await check())) {
    assert(performance.now() < end, why);
    await sleep(120);
  }
}

async function ended(id: number, expected = "succeeded") {
  await until(async () => (await result(id)).exitCode !== null, `run ${id} did not finish`);
  const r = await result(id);
  assert(r.result === expected, `run ${id}: wanted ${expected}, got ${JSON.stringify(r)}`);
  return r;
}

async function rejected(p: Promise<unknown>, reason: RegExp) {
  const error = await p.then(
    () => undefined,
    (e: Error) => e.message,
  );
  assert(error && reason.test(error), `expected ${reason}, got ${error ?? "success"}`);
}

async function unlock() {
  await api.call("POST", "/lease/release", api.leases.get("task"));
  api.leases.clear();
}

const running = (id: number) => until(async () => (await result(id)).result === "running", "job did not start");

const containers = () => vm("docker ps -aq --filter label=avps.run");

await suite(pg ? "jobs" : `jobs-${engine}`, {
  async "1-cli"() {
    await setup();
    await put({
      command: code(
        "console.log('before', process.env.TOKEN);await Bun.sleep(800);console.error('after');process.exit(17)",
      ),
    });
    const first = await status();
    assert(
      first.job?.next === "2026-03-29T01:00:00.000Z" && !first.job.runs.length,
      "deploy ran a job or scheduled the wrong time",
    );
    await unlock();
    const run = await cli("run", ...args);
    assert(
      run.code === 17 && /before …/.test(run.text) && /after/.test(run.text) && !run.text.includes("secret-planted"),
      `run: ${run.code} ${run.text}`,
    );
    const log = await cli("logs", ...args, "--run", "1", "--lines", "1");
    assert(log.code === 0 && /after/.test(log.text) && !/before/.test(log.text), `archive: ${log.text}`);
    const report = await cli("status");
    assert(/next +2026-03-29T01/.test(report.text) && /run 1 .*exit 17/.test(report.text), report.text);
    assert(!(await containers()), "a finished container remains");
    await lease("task");
    await put({
      command: code("for (let i=0;i<8;i++) { console.log('line', i); await Bun.sleep(700) } process.exit(7)"),
    });
    await unlock();
    const cut = cli("run", ...args);
    await until(async () => (await history())[0]?.result === "running", "the second run did not start");
    await sleep(1500);
    await vm("systemctl restart avps-hostd");
    const end = await cut;
    const lines = [...end.text.matchAll(/line (\d)/g)].map((m) => m[1]).join("");
    assert(end.code === 7 && lines === "01234567", `a restart of hostd broke the command: ${end.code} ${end.text}`);
    assert((await history()).length === 2, "the command started the job again");
    return "manual exit, output, redaction, saved logs, status and a lost connection";
  },

  async "2-clock"() {
    await setup();
    const op = await put({ schedule: "* * * * *", command: sleepJob, timeoutMinutes: 1 });
    await move(1);
    await until(async () => (await history())[0]?.result === "running", "nothing ran on schedule");
    await move(5000);
    await until(async () => (await history()).length > 1, "the next run was never considered");
    assert((await result(1)).result === "running", "a wall clock jump timed out the running job");
    assert(
      (await history()).some((r) => r.result === "skipped (busy)"),
      "a busy run was not skipped",
    );
    await rejected(manual(), /in progress/);
    await move(-5000);
    await sleep(700);
    assert(
      (await history()).length === 2 && (await result(1)).result === "running",
      "clock jump replayed or timed out a run",
    );
    await put();
    assert((await result(1)).release === op.id, "release replaced a busy job");
    await move(-5000, 65_000);
    await ended(1, "took too long");
    await move(100_000);
    await until(async () => (await history()).some((r) => r.result === "succeeded"), "missed runs were not made up");
    assert((await history()).length === 3, "a clock jump started a series of runs");
    await vm("systemctl restart avps-hostd");
    await settled();
    await sleep(600);
    assert((await history()).length === 3, "restart repeated a due time");
    assert((await assertNeverTwo()) === 2, "wrong number of actual starts");
    return "one catch-up, one skip and a monotonic timeout";
  },

  async "3-history"() {
    await setup();
    const first = await put();
    assert((await put()).id === first.id, "unchanged job released again");
    for (const NAME of ["b", "c", "d"]) await put({ env: { NAME } });
    const back = await finished(await request<OpView>("rollback", { to: first.id }));
    assert(back.rollbackOf === first.id && back.phase === "succeeded", "named rollback failed");
    await put({ env: { NAME: "e" } });
    await put({ env: { NAME: "f" } });
    assert(
      (await vm("ls -A /var/lib/avps/job-images")).split("\n").length === 1,
      "versions with one image have more than one copy",
    );
    const kept = (await status()).kept.map((o) => o.id);
    assert(kept.join() === "6,1,4", `rollback aged out early: ${kept}`);
    await unlock();
    const roll = await cli("rollback", ...args, "--to", "1", "--yes");
    assert(roll.code === 0 && (await status()).live.rollbackOf === 1, roll.text);
    await lease("task");
    await until(async () => (await sql("SELECT * FROM job_images")).length === 5, "old images not collected");
    for (let i = 0; i < 4; i++) await ended(await manual());
    assert((await sql("SELECT id FROM job_runs WHERE lines IS NOT NULL")).length === 3, "log count is not bounded");
    assert((await cli("logs", ...args)).text.includes("hello"), "rollback used other settings");
    await remove();
    await until(async () => (await sql("SELECT * FROM job_images")).length === 0, "deletion kept images");
    assert(
      !(await containers()) && !(await vm("ls -A /var/lib/avps/job-images; docker images -q avps-keep")),
      "a job image or container is left",
    );
    return kept;
  },

  async "4-prune"() {
    await setup();
    const o = {
      volumes: [{ name: "data", path: "/data" }],
      networks: ["backend"],
      command: code(`
      import { appendFileSync, readFileSync } from "node:fs";
      appendFileSync("/data/value", "x"); console.log(readFileSync("/data/value", "utf8"))
    `),
    };
    const first = await put(o);
    await ended(await manual());
    await put({ ...o, env: { NAME: "two" } });
    await vm("docker system prune -af && docker volume prune -af && docker network prune -f");
    imageIsGone();
    await ended(await manual());
    assert((await cli("logs", ...args)).text.includes("xx"), "prune lost data");
    assert(
      (await finished(await request<OpView>("rollback", { to: first.id }))).phase === "succeeded",
      "rollback after prune failed",
    );
    await remove();
    await put(o);
    await ended(await manual());
    assert((await cli("logs", ...args)).text.includes("xxx"), "removed job lost data");
    await vm("mv /var/lib/avps/job-data /var/lib/avps/lost");
    const id = await manual();
    await ended(id, "could not start: the data of a volume is missing");
    assert(!(await vm("ls /var/lib/avps/job-data 2>/dev/null || true")), "silently created an empty volume");
    await vm("cp -a /var/lib/avps/lost /var/lib/avps/job-data");
    await ended(await manual());
    assert((await cli("logs", ...args)).text.includes("xxxx"), "a restored copy of the data was refused");
    await remove();
    return "archive, rollback, networks and retained data after pruning";
  },

  async "5-settings"() {
    await setup();
    const valid = await settings();
    const unknown = /Invalid or unknown job settings/;
    for (const [bad, why] of [
      [{ schedule: "@hourly" }, /five-field cron/],
      [{ timeZone: "nowhere" }, /timeZone/],
      [{ timeoutMinutes: 0 }, /timeoutMinutes/],
      [{ command: [] }, /command must be/],
      [{ command: ["x", 1] }, /command must be/],
      [{ memory: "1m" }, /memory/],
      [{ cpus: -1 }, /cpus/],
      [{ domain: "a.test" }, unknown],
      [{ port: 4321 }, unknown],
      [{ health: "/" }, unknown],
      [{ volumes: [{ name: {}, path: "/" }] }, /volume/],
      [{ networks: ["invalid!"] }, /network/],
      [{ env: null }, /env and secrets/],
      [{ databases: { TOKEN: "notes" } }, /TOKEN/],
    ] as const)
      await rejected(request("release", { spec: { ...valid, ...bad } }), why);
    assert((await sql("SELECT * FROM jobs")).length === 0, "bad request reserved the job");
    await put();
    await rejected(release("task", await spec("task", "bad")), /resource name/);
    await rejected(
      api.call("POST", "/sites/compare", { ref, spec: { source: "a".repeat(64), domain: "task.test" } }),
      /resource name/,
    );
    await unlock();
    await rejected(manual(), /lock/);
    await lease("task");
    await remove();
    await release("task", await spec("task", "other", { volume: false }));
    await rejected(put(), /resource name/);
    return "hostile settings, names and lease";
  },

  async "6-kills"() {
    await setup();
    await put({
      memory: "64m",
      cpus: 0.5,
      command: code("globalThis.big = Buffer.alloc(240 * 1024 * 1024, 1); await Bun.sleep(1e9)"),
    });
    await ended(await manual(), "ran out of memory");
    await put({ command: sleepJob });
    const id = await manual("same");
    assert(id === (await manual("same")), "retried run got a second number");
    await running(id);
    await failpoint("before:job-drain", "pause");
    const deleting = request<OpView>("delete");
    await pausedAt("before:job-drain");
    assert(!(await status()).job?.next, "removal still has a schedule");
    await rejected(manual(), /no active/);
    await move(10_000, 31_000);
    await resume();
    assert((await finished(await deleting)).phase === "deleted", "could not drain and delete");
    assert(!(await containers()), "removed job still running");
    assert((await result(id)).exitCode === 125, "removal lost the manual run result");
    return "OOM, idempotency and bounded removal";
  },

  async "7-burst"() {
    await setup();
    for (let i = 0; i < 6; i++)
      await put({ schedule: "* * * * *", command: sleepJob, timeoutMinutes: 1 }, { ...ref, app: `job-${i}` });
    await move(1);
    const count = async (phase: string) => (await sql(`SELECT count(*) n FROM job_runs WHERE phase='${phase}'`))[0].n;
    await until(async () => (await count("running")) >= 3, "three jobs did not start");
    assert(
      (await count("queued")) === 3 && (await containers()).split("\n").length === 3,
      "too many containers at once",
    );
    const last = await finished(await request<OpView>("delete", {}, { ...ref, app: "job-5" }), 10_000);
    assert(last.phase === "deleted", "removing a queued job waited for a worker");
    await move(1, 62_000);
    await until(async () => (await count("done")) === 3 && (await count("running")) === 2, "queue did not drain");
    await move(1, 62_000);
    await until(async () => (await count("done")) === 5, "queued jobs did not finish");
    return "six jobs, three at a time, one cancelled in the queue";
  },

  async "8-database"() {
    await setup();
    const db = { stack: ref.stack, stage: ref.stage, name: "notes" };

    async function change(action: string) {
      const key = crypto.randomUUID();
      for (;;) {
        const c = await api.call<DatabaseChange>("POST", "/databases/" + action, {
          key,
          ref: db,
          ...(action === "apply" && { spec: database }),
        });
        if (c.error) throw new Error(c.error);
        if (c.done) return;
      }
    }

    await change("apply");
    const web = { ...ref, app: "api" };
    const start = await finished(
      await api.call<OpView>("POST", "/apps/release", {
        ref: web,
        key: crypto.randomUUID(),
        spec: { ...(await spec("peer", "unchanged", { volume: false })), networks: ["backend"] },
      }),
    );
    assert(start.phase === "succeeded", `peer failed: ${start.error}`);
    const webId = () =>
      vm(`docker inspect --format '{{.Id}} {{.State.StartedAt}}' $(docker ps -q --filter label=avps.op=${start.id})`);
    const id = await webId();
    const source = `
      import { SQL } from "bun";
      const conn = new SQL(process.env.DB);
      console.log(process.env.DB);
      console.log("rows", (await conn.unsafe("SELECT 1")).length);
      console.log("peer", (await fetch("http://api:3000")).headers.get("x-version"));
      await conn.close();
    `;
    const config = { command: code(source), databases: { DB: db.name }, networks: ["backend"] };
    await put(config);
    await rejected(change("keep"), /still used/);
    await vm("systemctl restart avps-hostd");
    await settled();
    const run = await manual();
    await ended(run);
    const text = (await cli("logs", ...args)).text;
    assert(
      /rows 1/.test(text) && /peer unchanged/.test(text) && /app:…@/.test(text),
      "job failed to reach database, mask login or reach peer",
    );
    assert((await webId()) === id && (await ask("peer.test")).version === "unchanged", "hostd restarted another app");
    await put({ ...config, command: sleepJob, timeoutMinutes: 1 });
    const slow = await manual();
    await running(slow);
    await put();
    await rejected(change("keep"), /still used/);
    await move(0, 62_000);
    await ended(slow, "took too long");
    await change("keep");
    await rejected(request("rollback"), /not active/);
    return "database readiness and ownership, network DNS, old run and unchanged peer";
  },

  async "9-alchemy"() {
    await reset();
    const here = `${WORK}/job`,
      there = here + "-moved";
    const command = (args: string[], env: Record<string, string> = {}, tty = false) =>
      new Cli("job", [...args, "--stage", "prod"], { folder: `${import.meta.dir}/job-stack`, tty, env });

    const write = (dir: string, value: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${dir}/Dockerfile`, 'FROM scratch\nCOPY value /value\nCMD ["/value"]\n');
      writeFileSync(`${dir}/.dockerignore`, "# test");
      writeFileSync(`${dir}/value`, value);
    };

    await refused(command(["plan"], { DB: "yes", SCHEDULE: "61 * * * *" }), /five-field/);
    await refused(command(["plan"], { SCHEDULE: "0 0 0 * * *" }), /five-field/);
    write(here, "one");
    const c = command(["deploy"], { DIR: here }, true);
    await c.sees(PROMPT, 30_000);
    await sleep(1000);
    write(here, "two");
    c.type("\r");
    await refused(c, /changed after the plan/);
    rmSync(here, { recursive: true });
    write(there, "three");
    await ok(command(["deploy", "--yes"], { DIR: there }));
    const plan = await ok(command(["plan"], { DIR: there }));
    assert(!/to (create|update|replace|delete)/.test(plan.text), "unchanged folder is not a noop");
    const job = { stack: "Jobs", stage: "prod", app: "task" };
    await rejected(api.call("POST", "/jobs/compare", { ref: job }), /belongs to project/);
    assert((await sql("SELECT * FROM job_runs")).length === 0, "Alchemy deploy ran the job");
    rmSync(there, { recursive: true });
    await ok(command(["destroy", "--yes"], { DIR: there }));
    assert(
      !(await status(job)) && !(await sql("SELECT * FROM stack_owners")).length,
      "destroy kept a job or the owner",
    );
    return "invalid plans, changed input, corrected deployment, no-op and destroy without the folder";
  },

  async "10-interruptions"() {
    await setup();
    await put({ command: code("console.log('once'); await Bun.sleep(2000); process.exit(19)") });
    const first = await manual();
    await running(first);
    await vm('pid=$(systemctl show avps-hostd -p MainPID --value); test "$pid" -gt 1 && kill -9 "$pid"');
    await settled();
    await ended(first, "exit 19");
    assert(
      (await cli("logs", ...args, "--run", String(first))).text.match(/once/g)?.length === 1,
      "hostd lost or repeated the run",
    );
    await put({ command: sleepJob });
    for (const action of ["kill-docker", "power-loss"]) {
      const boot = await vm("cat /proc/sys/kernel/random/boot_id");
      await failpoint("after:job-start", action);
      const id = await manual();
      if (action === "power-loss")
        await until(
          async () =>
            vm("cat /proc/sys/kernel/random/boot_id").then(
              (now) => now !== boot,
              () => false,
            ),
          "no reboot",
          90_000,
        );
      await settled();
      await ended(id, "interrupted");
    }
    await put();
    await ended(await manual());
    assert((await history()).length === 4 && !(await containers()), "a dead run started again or left a container");
    return "hostd kept the result, Docker and power loss interrupted";
  },

  async "11-crash-matrix"() {
    await setup();
    const peer = await release("web", await spec("web", "stays", { volume: false }));
    assert(peer.phase === "succeeded", "other app failed");
    const pid = () => vm("systemctl show avps-hostd -p MainPID --value");
    let cases = 0,
      starts = 0;
    const boundaries = (...steps: string[]) => steps.flatMap((step) => [`before:${step}`, `after:${step}`]);

    async function crash(at: string, start: () => Promise<unknown>) {
      const before = await pid();
      await failpoint(at, "kill-hostd");
      await start().catch(() => {});
      await until(
        async () =>
          (await point().then(
            (p) => !p.armed,
            () => true,
          )) && (await pid()) !== before,
        `${at} did not kill hostd`,
      );
      await settled();
      assert((await ask("web.test")).version === "stays", `${at} disturbed another app`);
      cases++;
    }

    let live = (await put()).id;
    for (const at of boundaries(
      "job-accept",
      "job-check",
      "job-image",
      "job-save",
      "job-volumes",
      "job-commit",
      "job-undo",
    )) {
      const bad = at.endsWith("job-undo");
      const spec = await settings({ env: { NAME: at }, ...(bad && { image: "sha256:" + "0".repeat(64) }) });
      // Without a copy the next version makes one. A real crash also leaves what Docker had written so far.
      if (at.endsWith("job-save"))
        await vm("rm /var/lib/avps/job-images/*; touch /var/lib/avps/job-images/.tmp-new123");
      const key = crypto.randomUUID();
      await crash(at, () => request("release", { spec }, ref, key));
      const op = (await sql(`SELECT id,phase FROM ops WHERE key='${key}'`))[0];
      if (at === "after:job-commit") live = op.id;
      assert(
        at === "before:job-accept" ? !op : op?.phase === (live === op?.id ? "succeeded" : "failed"),
        `bad outcome at ${at}`,
      );
      assert((await status()).live.id === live && !(await history()).length, `wrong live job after ${at}`);
      await until(
        async () => !/new/.test(await vm("ls -A /var/lib/avps/job-images")),
        `half a copy is left after ${at}`,
      );
    }
    await put({
      volumes: [{ name: "test", path: "/data" }],
      command: code("import {appendFileSync} from 'node:fs'; appendFileSync('/data/count','x'); console.log('ran')"),
    });
    for (const at of boundaries(
      "job-manual",
      "job-ready",
      "job-create",
      "job-intent",
      "job-start",
      "job-result",
      "job-stop",
      "job-log",
      "job-remove",
      "job-done",
    )) {
      const key = crypto.randomUUID();
      await crash(at, () => manual(key));
      const id = await manual(key);
      const uncertain = at === "after:job-intent" || at === "before:job-start";
      await ended(id, uncertain ? "interrupted" : "succeeded");
      if (uncertain) continue;
      starts++;
      assert((await sql(`SELECT lines FROM job_runs WHERE id=${id}`))[0]?.lines?.includes("ran"), `${at} lost the log`);
      assert((await vm("cat /var/lib/avps/job-data/*/count")) === "x".repeat(starts), `${at} repeated or lost a run`);
    }
    for (const at of boundaries("job-due")) {
      await put({ schedule: "* * * * *", env: { NAME: at } });
      await crash(at, () => move(cases + 1));
      await until(
        async () => (await history())[0]?.manual === false && (await history())[0]?.exitCode === 0,
        `missed ${at}`,
      );
      starts++;
      assert((await history())[0]?.id === starts + 2, `repeated ${at}`);
    }
    for (const at of boundaries("job-drain", "job-delete", "job-clean")) {
      await put();
      await crash(at, () => request("delete"));
      assert(!(await status()), `still scheduled after ${at}`);
      await until(async () => !(await sql("SELECT * FROM job_images")).length, `images left after ${at}`);
    }
    assert((await assertNeverTwo()) === starts + 1, "more starts than scheduled, or one missing");
    return { cases, starts };
  },

  async "12-settle"() {
    await setup();
    await put();
    // A final cleanup failure must not reserve the name forever, or settle a second time after recreation.
    await sql("CREATE TRIGGER broken_cleanup BEFORE DELETE ON job_images BEGIN SELECT raise(FAIL, 'busy disk'); END");
    await remove();
    const next = await put({ env: { NAME: "replacement" } });
    assert((await status()).live.id === next.id, "cleanup kept the job busy");
    assert(!(await status()).kept.length, "recreated job inherited a deleted version");
    await sql("DROP TRIGGER broken_cleanup");
    await vm("systemctl restart avps-hostd");
    await settled();
    await until(async () => (await sql("SELECT * FROM job_images")).length === 1, "cleanup not resumed");
    assert((await status()).live.id === next.id, "cleanup took the replacement's name");
    await ended(await manual());
    await remove();
    return "a broken cleanup was retried without resettling";
  },

  async "13-planning"() {
    await reset();
    const dir = `${WORK}/job-unresolved`;

    const command = (args: string[], tty = false) =>
      new Cli("job", [...args, "--stage", "prod"], {
        folder: `${import.meta.dir}/job-stack`,
        tty,
        env: { DIR: dir, DB: "yes" },
      });

    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/Dockerfile`, 'FROM scratch\nCOPY value /value\nCMD ["/value"]\n');
    writeFileSync(`${dir}/.dockerignore`, "# test");
    writeFileSync(`${dir}/value`, "before");
    const c = command(["deploy"], true);
    await c.sees(PROMPT, 30_000);
    await sleep(1000);
    writeFileSync(`${dir}/value`, "after");
    c.type("\r");
    await refused(c, /changed after the plan/);
    assert(!(await sql("SELECT * FROM jobs")).length, "unapproved source was deployed");
    rmSync(dir, { recursive: true });
    await ok(command(["destroy", "--yes"]));
    assert(!(await sql("SELECT * FROM state")).length, "destroy needed a missing folder");
    return "planned source with unresolved database output, then destroy after a failed first deploy";
  },

  async "14-alchemy-logs"() {
    await reset();
    const currentImage = await image();

    const command = (...args: string[]) =>
      new Cli("job", [...args, "--stage", "prod"], {
        folder: `${import.meta.dir}/job-stack`,
        env: { IMAGE: currentImage },
      });

    const deploying = command("deploy", "--yes");
    assert((await deploying.exit()) === 0, deploying.text.slice(0, 1300));
    const ran = await cli("run", "--stack", "Jobs", "--stage", "prod", "task");
    assert(ran.code === 0 && /hello from a job/.test(ran.text), ran.text);
    const logs = await ok(command("logs", "--resource", "task"));
    assert(/hello from a job/.test(logs.text), "missing job log in Alchemy");
    await ok(command("destroy", "--yes"));
    return "a manual run of a claimed stack and Alchemy logs";
  },

  async "15-prune-at-start"() {
    await setup();
    await image();
    const program = code(`
      import { appendFileSync, readFileSync } from "node:fs";
      appendFileSync("/data/count","x");
      console.log("first line");
      for (let i=0; i<5000; i++) console.log("z".repeat(90));
      console.log("last line", readFileSync("/data/count", "utf8"));
    `);
    const custom = await vm(
      "docker build -q -t avps-test:task -",
      `FROM avps-test:one\nVOLUME ["/scratch"]\nCMD ${JSON.stringify(program)}\n`,
    );
    await put({ command: undefined, image: custom, volumes: [{ name: "data", path: "/data" }] });
    await ended(await manual());
    const size = (await sql("SELECT length(CAST(lines AS BLOB)) n FROM job_runs"))[0].n;
    assert(size > 250_000 && size <= 262144, `log tail is ${size} bytes`);
    assert(
      !(await vm("docker volume ls -q --filter dangling=true | grep -E '^[0-9a-f]{64}$' || true")),
      "anonymous job volume was left behind",
    );
    await failpoint("after:job-create", "pause");
    const id = await manual();
    await pausedAt("after:job-create");
    await vm("docker system prune -af && docker volume prune -af && docker network prune -f");
    imageIsGone();
    await resume();
    await ended(id, "interrupted");
    await ended(await manual());
    const log = await cli("logs", ...args, "--lines", "1");
    assert(
      log.code === 0 && log.text.trim().endsWith("last line xx"),
      "a prune during startup broke the next run or lost data",
    );
    return "image CMD, bounded tail, anonymous volume cleanup and recovery after a prune at start";
  },

  async "16-due-times"() {
    await setup();
    const every = { schedule: "* * * * *" };
    const next = async () => (Date.parse((await status()).job!.next!) - base) / 60_000;
    const silent = code("await Bun.sleep(300000)");
    await put({ ...every, command: silent, timeoutMinutes: 1 });
    await move(1);
    await until(async () => (await history())[0]?.result === "running", "nothing ran on schedule");
    for (let i = 2; i < 16; i++) {
      await move(i);
      await until(async () => (await next()) === i + 1, `minute ${i} was not considered`);
    }
    await move(15, 65_000);
    await ended(1, "took too long");
    const runs = (await history()).map((r) => r.result);
    assert(runs.join() === "skipped (busy),took too long", `skips hid the real run: ${runs}`);

    // A clock that was years ahead for a moment, for example before the first time sync.
    await put({ ...every });
    await move(5 * 525_600);
    await until(async () => (await history())[0]?.exitCode === 0, "no run after the jump");
    await move(20);
    await until(async () => (await next()) === 21, "the job waits for years");
    await move(21);
    await until(
      async () => (await history()).filter((r) => r.exitCode === 0).length === 2,
      "no run after the correction",
    );

    // A deploy that commits just after a due time, before the timer has seen it.
    const old = (await status()).live.id;
    await failpoint("before:job-due", "pause");
    await move(22);
    await pausedAt("before:job-due");
    await put({ ...every, command: sleepJob });
    await resume();
    await until(
      async () =>
        (await history()).some(
          (r) => r.release === old && Date.parse(r.start) === base + 22 * 60_000 && r.exitCode === 0,
        ),
      "the deploy swallowed a due time",
    );

    // A time that passed while the server was off, during a run that died with it.
    await move(23);
    await until(async () => (await history())[0]?.result === "running", "the run before the restart did not start");
    const dead = (await history())[0]!.id;
    await failpoint("before:job-due", "pause");
    await move(24);
    await pausedAt("before:job-due");
    await vm("systemctl kill -s KILL avps-hostd; systemctl restart docker");
    await settled();
    await until(async () => (await history())[0]?.result === "running", "the missed time was not made up", 60_000);
    const [made, before] = await history();
    assert(
      made!.id === dead + 1 && before!.id === dead && before!.result === "interrupted",
      `after the restart: ${JSON.stringify([made, before])}`,
    );
    return "long runs, a corrected clock, a deploy at the due time and a missed time";
  },

  async "17-registry-image"() {
    await setup();
    // An image for several platforms, of which Docker has only ours.
    const ref =
      "docker.io/library/busybox@" +
      (await vm("docker buildx imagetools inspect busybox:1.37 --format '{{.Manifest.Digest}}'"));
    await put({ image: ref, command: ["echo", "from a registry"] });
    await vm("docker system prune -af");
    imageIsGone();
    assert(
      !(await vm("docker images -q busybox; docker images -q avps-keep")),
      "prune kept the image, so this proves nothing",
    );
    await ended(await manual());
    assert((await cli("logs", ...args)).text.includes("from a registry"), "wrong output");
    await sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<60)
      INSERT INTO job_runs(app,op,start,phase,result,code,lines) SELECT 'other'||i,1,0,'done','succeeded',0,'{}' FROM n`);
    await ended(await manual());
    assert(
      (await sql("SELECT count(*) n FROM job_runs WHERE lines IS NOT NULL"))[0].n === 50,
      "too many logs on the server",
    );
    return "a pruned registry image came back, and at most 50 logs";
  },
});
