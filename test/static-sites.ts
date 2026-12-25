// test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && bun test/static-sites.ts'
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request as connect } from "node:https";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { pack, type Header } from "tar-stream";
import { uploadSource } from "../src/build.ts";
import { listSite, packSource } from "../src/context.ts";
import type { OpView, SiteSpec } from "../src/protocol.ts";
import { siteHash } from "../src/site-files.ts";
import { Cli, ok, PROMPT, refused } from "./cli.ts";
import {
  api,
  ask,
  assert,
  calmCaddy,
  cli,
  failpoint,
  finished,
  IP,
  isReset,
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
  Visitors,
  vm,
  WORK,
} from "./lib.ts";

const dir = join(WORK, "static-site");

function write(files: Record<string, string>, clean = false) {
  if (clean) rmSync(dir, { force: true, recursive: true });
  for (const [file, text] of Object.entries(files)) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

const alchemy = (args: string[], env: Record<string, string> = {}, tty = false) =>
  new Cli("sites", [...args, "--stage", "docs"], {
    folder: join(import.meta.dir, "static-stack"),
    tty,
    env: { DIR: dir, ...env },
  });

const deploy = (env?: Record<string, string>) => alchemy(["deploy", "--yes"], env);

const plan = async (env?: Record<string, string>) => (await ok(alchemy(["plan"], env))).text;

const count = async () => Number(await vm("find /etc/caddy/avps -mindepth 1 -maxdepth 1 -name 'site-*' | wc -l"));

const off = async (run: Promise<unknown>, reason: RegExp) => {
  const err = await run.then(
    () => undefined,
    (e: Error) => e.message,
  );
  assert(err && reason.test(err), `wanted ${reason}, got ${err ?? "no refusal"}`);
};

async function page(path: string, text: string, status = 200, domain = "docs.test") {
  let answer = await ask(domain, path);
  for (let i = 0; i < 5 && isDropped(answer); i++) {
    await sleep(50);
    answer = await ask(domain, path);
  } // Caddy was reloading
  assert(
    answer.status === status && answer.body === text,
    `${domain}${path} gave ${answer.status} ${answer.body.slice(0, 60)} ${answer.error ?? ""}, expected ${status} ${text.slice(0, 60)}`,
  );
}

const isDropped = (a: Awaited<ReturnType<typeof ask>>) =>
  isReset(a) || (a.status === 0 && /ConnectionRefused|ECONNREFUSED/.test(a.error ?? ""));

const again = async (path: string, extra: Record<string, string>) => {
  const r = await fetch(`https://${IP}${path}`, {
    headers: { host: "docs.test", ...extra },
    tls: { rejectUnauthorized: false },
  } as RequestInit);
  return { status: r.status, body: await r.text(), etag: r.headers.get("etag") };
};

async function headers(path: string) {
  const r = await fetch(`https://${IP}${path}`, {
    headers: { host: "docs.test", "accept-encoding": "gzip" },
    tls: { rejectUnauthorized: false },
  } as RequestInit);
  await r.text();
  return { cache: r.headers.get("cache-control"), encoding: r.headers.get("content-encoding") };
}

const post = (path: string, body: object) => api.call<OpView>("POST", "/sites/" + path, body);

async function request(version: string, options: Partial<SiteSpec> = {}, name = "docs") {
  await lease(name);
  write({ "index.html": version, "same.css": "unchanged", [`js/${version}.12345678.js`]: version }, true);
  const { listing, hash, files } = await listSite(dir);
  const ref = refOf(name);
  const spec = { domain: `${name}.test`, source: hash, ...options };
  const { needed } = await api.call<{ needed: string[] }>("POST", "/sites/compare", { ref, spec, files });
  const changed = files.filter((f) => needed.includes(f.path));
  const subset = { ...listing, entries: listing.entries.filter((f) => needed.includes(f.path)) };
  const archive = changed.length
    ? await uploadSource(api, ref, packSource(null, subset, siteHash(changed)), new AbortController().signal)
    : undefined;
  return { ref, spec, files, key: crypto.randomUUID(), upload: archive?.upload, sha256: archive?.sha256 };
}

const good = async (version: string, options?: Partial<SiteSpec>, name?: string) => {
  const body = await request(version, options, name);
  const op = await finished(await post("release", body), 30_000);
  assert(op.phase === "succeeded", `releasing ${version} failed: ${op.error}`);
  await page("/", version, 200, body.spec.domain);
  return op;
};

async function archive(header: Partial<Header> = {}, text = "next", extra = 0) {
  const tar = pack();
  tar.entry({ name: "index.html", type: "file", ...header }, Buffer.from(text));
  tar.finalize();
  const parts: Buffer[] = [];
  for await (const part of tar as AsyncIterable<Buffer>) parts.push(part);
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(extra)]));
}

async function send(data: Uint8Array) {
  const ref = refOf("docs");
  const files = [{ path: "index.html", size: 4, hash: createHash("sha256").update("next").digest("hex") }];
  const { upload, sha256 } = await uploadSource(
    api,
    ref,
    (async function* () {
      yield data;
    })(),
    new AbortController().signal,
  );
  return {
    ref,
    files,
    key: crypto.randomUUID(),
    spec: { domain: "docs.test", source: siteHash(files) },
    upload,
    sha256,
  };
}

const tests: Record<string, () => Promise<unknown>> = {
  async "1-pages-and-assets"() {
    await reset();
    const html = "hello ".repeat(512);
    write(
      {
        "index.html": html,
        "guide/index.html": "guide",
        "error/404.html": "missing",
        "assets/app.1234abcd.js": "script",
        "plain.js": "no hash",
        "photo-20241224.jpg": "photo",
        "page.1234abcd.html": "page",
        ".env": "made-up",
        "dir/.env.local": "made-up",
        ".git/config": "made-up",
      },
      true,
    );
    const settings = { SPA: "yes", MISSING: "/error/404.html" };
    const first = await ok(deploy(settings));
    assert(/skipped 3 hidden/.test(first.text), first.text);
    for (const path of ["/", "/index.html", "/deep/link?q=1", "/nested/page/"]) await page(path, html);
    await page("/guide/", "guide");
    await page("/assets/app.1234abcd.js", "script");
    for (const path of [
      "/.env",
      "/dir/.env.local",
      "/.git/config",
      "/missing.js",
      "/missing.svg?q=1",
      "/absent.1234abcd.js",
      "/missing.html",
    ])
      await page(path, "missing", 404);
    for (const path of [
      "/",
      "/guide/",
      "/page.1234abcd.html",
      "/deep/link",
      "/plain.js",
      "/photo-20241224.jpg",
      "/absent.1234abcd.js",
    ]) {
      const h = await headers(path);
      assert(h.cache === "no-cache", `${path} cache: ${h.cache}`);
    }
    assert((await headers("/")).encoding === "gzip", "missing compression");
    assert((await headers("/assets/app.1234abcd.js")).cache?.includes("immutable"), "missing immutable cache");
    const { etag } = await again("/guide/", {});
    assert(
      (await again("/guide/", { "if-none-match": etag! })).status === 304,
      "a page that did not change was sent again",
    );
    for (const extra of <Record<string, string>[]>[
      { "if-none-match": (await again("/missing.html", {})).etag ?? "*" },
      { "if-modified-since": new Date(Date.now() + 1e6).toUTCString() },
    ]) {
      const gone = await again("/missing.html", extra);
      assert(gone.status === 404 && gone.body === "missing", `the 404 page came back as ${gone.status} "${gone.body}"`);
    }
    assert(/no changes/.test(await plan(settings)), "changed nothing but plan is not empty");
    write({ "index.html": "two" });
    rmSync(join(dir, "page.1234abcd.html"));
    rmSync(join(dir, "assets"), { recursive: true });
    const next = await ok(deploy(settings));
    assert(/sending 1 of 5 files/.test(next.text), next.text);
    await page("/", "two");
    await page("/assets/app.1234abcd.js", "script");
    await page("/page.1234abcd.html", "missing", 404);
    await ok(deploy());
    await page("/deep/link", "", 404);
    await page("/assets/app.1234abcd.js", "script");
    const status = await cli("status");
    assert(
      status.code === 0 &&
        /Static\/docs\/docs  https:\/\/docs.test/.test(status.text) &&
        /static site [0-9a-f]{12}/.test(status.text),
      status.text,
    );
    const undo = await cli("rollback", "--stack", "Static", "--stage", "docs", "docs", "--yes", "--to", "1");
    assert(undo.code === 0 && /release 1 is live/.test(undo.text), undo.text);
    await page("/path", html);
    assert(/was rolled back/.test(await plan()), "plan missed a rollback");
    await ok(alchemy(["destroy", "--yes"]));
    assert((await count()) === 0 && !(await settled()).domains.length, "destroy left files or domains");
    return "SPA, 404, compression, caching, incremental deploy, status, rollback and destroy";
  },

  async "2-plan-and-domain-ownership"() {
    await reset();
    for (const version of ["one", "two"]) {
      write({ "index.html": version }, true);
      const c = alchemy(["deploy"], {}, true);
      await c.sees(PROMPT, 30_000);
      await sleep(1000);
      write({ "index.html": "not approved" });
      c.type("\r");
      await refused(c, /changed after the plan/);
      if (version === "one") {
        assert(!(await settled()).ops.length, "the first deploy changed the server");
        write({ "index.html": version });
        await ok(deploy());
      }
      await page("/", "one");
    }
    await refused(deploy({ AS_APP: "1" }), /two deploys/);
    await page("/", "one");
    await ok(alchemy(["destroy", "--yes"]));
    await ok(deploy({ AS_APP: "1" }));
    await refused(deploy(), /two deploys/);
    assert((await ask("docs.test")).version === "app-v1", "the app lost its domain");
    return "changed files refused on create and update, both moves refused at plan";
  },

  async "3-history"() {
    await reset();
    for (let i = 1; i <= 5; i++) await good(`v${i}`);
    assert((await count()) === 4, "wrong number of release folders");
    await page("/js/v1.12345678.js", "", 404);
    await page("/js/v2.12345678.js", "v2");
    const ref = refOf("docs");
    const undo = async (to?: number) => finished(await post("rollback", { ref, to, key: crypto.randomUUID() }));
    for (const n of [4, 3]) {
      const op = await undo();
      assert(op.phase === "succeeded" && op.rollbackOf === n, JSON.stringify(op));
      await page("/", `v${n}`);
    }
    await off(undo(1), /not one of the kept/);
    await undo(5);
    await page("/", "v5");
    assert((await good("v5")).id === 8 && (await settled()).ops.length === 8, "redeployed the same site");
    await good("moved", { domain: "moved.test" });
    await page("/js/v5.12345678.js", "", 404, "moved.test");
    assert(
      (await release("a", await spec("a", "app", { domain: "docs.test" }))).phase === "succeeded",
      "old domain was never freed",
    );
    await off(undo(), /two deploys/);
    await page("/", "moved", 200, "moved.test");
    assert((await ask("docs.test")).version === "app", "rollback took the app's domain");
    return "kept three, removed older files, rollback twice, same version, domain change";
  },

  async "4-hostile-input"() {
    await reset();
    await good("safe");
    const body = await send(await archive());
    const file = body.files[0]!;
    const invalid = (spec: object) => post("release", { ...body, spec: { ...body.spec, ...spec } });
    await off(post("delete", { ref: refOf("elsewhere"), key: "key" }), /lock/);
    await off(post("release", { ...body, ref: { ...body.ref, app: "bad\nname" } }), /ordinary names/);
    await off(invalid({ unknown: 1 }), /unknown/);
    await off(invalid({ domain: "docs.test {\nrespond 200\n}" }), /domain name/);
    await off(invalid({ domain: ["docs.test"] }), /domain name/);
    await off(invalid({ spa: 1 }), /true or false/);
    await off(invalid({ source: "0".repeat(64) }), /planned site hash/);
    await off(invalid({ notFound: "../404" }), /notFound/);
    await off(invalid({ notFound: "absent.html" }), /notFound/);
    for (const path of ["../out", "/out", "a/.env", ".git/config", "a//b", "foo\\bar", "a\tb", "a.*"])
      await off(post("release", { ...body, files: [{ ...file, path }] }), /unsafe name/);
    await off(post("release", { ...body, files: [file, file] }), /duplicate/);
    await off(post("release", { ...body, files: [{ ...file, size: 65 << 20 }] }), /64 MiB/);
    await off(post("release", { ...body, files: Array(10_001).fill(file) }), /10000 files/);
    await off(
      post("release", { ...body, files: ["a", "b", "c", "d", "e"].map((path) => ({ ...file, path, size: 64 << 20 })) }),
      /256 MiB/,
    );
    const bad = [
      await archive({ name: "../escaped.txt" }),
      await archive({ name: ".env" }),
      await archive({ type: "symlink", linkname: "../outside" }, ""),
      await archive({ type: "link", linkname: "file" }, ""),
      await archive({ type: "fifo" }, ""),
      await archive({}, "fake"),
      await archive({}, "next", 8 << 20),
      (await archive()).subarray(0, 20),
    ];
    for (const data of bad) {
      const op = await finished(await post("release", await send(data)), 15_000);
      assert(
        op.phase === "failed" && /archive/.test(op.error!),
        `accepted bad archive or wrong reason: ${JSON.stringify(op)}`,
      );
      await page("/", "safe");
    }
    const wrong = await finished(await post("release", { ...body, sha256: "0".repeat(64) }));
    assert(wrong.phase === "failed" && /archive/.test(wrong.error!), "the upload checksum was ignored");
    for (const domain of ["plain.test", "x.wild.test"]) {
      const candidate = await request("other", { domain });
      const op = await finished(await post("release", candidate));
      assert(op.phase === "failed" && /already served/.test(op.error!), "an owner's domain was not protected");
    }
    await page("/", "handwritten site", 200, "plain.test");
    await page("/", "safe");
    assert(
      (await count()) === 1 && (await settled()).domains.length === 1,
      "failed sites left files or reserved domains",
    );
    const valid = await send(await archive());
    const done = await finished(await post("release", valid));
    assert(done.phase === "succeeded", `valid control after bad requests failed: ${done.error}`);
    await page("/", "next");
    await off(post("delete", { ref: valid.ref, key: valid.key }), /already used/);
    return { invalidArchives: bad.length + 1 };
  },

  async "5-disk-and-ownership"() {
    await reset();
    await good("first");
    const next = await request("second");
    try {
      await vm("fallocate -l $(( $(df -k --output=avail /etc/caddy/avps | tail -1) - 800000 ))K /var/avps-site-filler");
      await off(post("release", next), /not enough disk/);
      await page("/", "first");
      assert((await settled()).ops.length === 1 && (await count()) === 1, "a full disk changed the site");
    } finally {
      await vm("rm -f /var/avps-site-filler");
    }
    await finished(await post("release", next));
    const old = "/etc/caddy/avps/site-" + (await sql("SELECT folder FROM site_files WHERE id=1"))[0].folder;
    await vm(`rm ${old}/index.html`);
    const undo = await finished(await post("rollback", { ref: next.ref, key: "missing" }));
    assert(undo.phase === "failed" && /missing or changed/.test(undo.error!), "rolled back with missing files");
    await page("/", "second");
    await vm(`mv ${old} ${old}-aside && mkdir ${old} && echo owner > ${old}/mine`);
    const del = await finished(await post("delete", { ref: next.ref, key: "delete" }));
    assert(
      del.phase === "deleted" && (await vm(`cat ${old}/mine`)) === "owner",
      "removed a folder that was no longer ours",
    );
    return "low disk, missing file and a replaced folder";
  },

  async "6-switch"() {
    await reset();
    await good("live");
    await release("a", await spec("a", "one"));
    const body = await request("approved");
    const at = "before:site-commit";
    await failpoint(at, "pause");
    const deploying = post("release", body).then((op) => finished(op));
    try {
      await pausedAt(at);
      const other = await release("a", await spec("a", "two"));
      assert(other.phase === "succeeded", "another app could not release at the same time");
      await page("/", "live");
      await page("/js/approved.12345678.js", "", 404);
      await off(release("b", await spec("b", "bad", { domain: "docs.test" })), /two deploys/);
    } finally {
      await resume();
    }
    const op = await deploying;
    assert(op.phase === "succeeded" && (await post("release", body)).id === op.id, "release was not idempotent");
    await page("/", "approved");
    await page("/js/live.12345678.js", "live");
    const app = new Visitors("a.test", 20);
    let stop = false,
      pages = 0;
    const visiting = (async () => {
      while (!stop) {
        const answer = await ask("docs.test");
        if (!isDropped(answer)) {
          assert(
            answer.status === 200 && /^(approved|v[0-9]+)$/.test(answer.body),
            `missing page during switch: ${JSON.stringify(answer)}`,
          );
          await page(`/js/${answer.body}.12345678.js`, answer.body);
          pages++;
        }
        await sleep(20);
      }
    })();
    visiting.catch(() => {});
    try {
      for (let i = 0; i < 6; i++) await good(`v${i}`);
    } finally {
      stop = true;
      await app.stop();
      await visiting;
    }
    assert(
      pages > 0 &&
        app.answers.length > 0 &&
        app.answers.every((a) => isReset(a) || (a.status === 200 && a.version === "two")),
      "the other app failed during a switch",
    );
    return { pages, unrelated: app.answers.length, resets: app.answers.filter(isReset).length };
  },

  async "11-old-connections-during-releases"() {
    // While Caddy reloads, a page can come from the new settings and its script from the old ones, over another connection.
    await reset();
    await good("v0");

    const get = (agent: Agent, path: string) =>
      new Promise<{ status: number; body: string; error?: string }>((done) => {
        const sent = connect(
          { host: IP, path, agent, headers: { host: "docs.test" }, servername: "docs.test", rejectUnauthorized: false },
          (res) => {
            let body = "";
            res.on("data", (part) => (body += part)).on("end", () => done({ status: res.statusCode!, body }));
          },
        );
        sent.on("error", (e: NodeJS.ErrnoException) => done({ status: 0, body: "", error: e.code })).end();
      });

    let stop = false,
      pages = 0,
      dropped = 0;
    const missing: string[] = [];
    const visitors = Array.from({ length: 6 }, async () => {
      const old = new Agent({ keepAlive: true, maxSockets: 1 });
      while (!stop) {
        await get(old, "/same.css");
        const page = await get(new Agent(), "/");
        const script = page.status ? await get(old, `/js/${page.body}.12345678.js`) : page;
        if (!script.status)
          dropped++; // the connection itself, see isReset
        else if (script.status === 200 && script.body === page.body) pages++;
        else missing.push(`${page.status} ${page.body}: ${script.status}`);
        await sleep(20); // without this, a small server runs out of room to track connections
      }
      old.destroy();
    });
    try {
      for (let i = 1; i <= 25; i++) await good(`v${i}`);
    } finally {
      stop = true;
      await Promise.all(visitors);
    }
    assert(pages > 0 && !missing.length, `${missing.length} pages without their script: ${missing.slice(0, 3)}`);
    // The link follows a rollback, and goes away with the site.
    const links = () => vm("find /etc/caddy/avps -mindepth 1 -maxdepth 1 -name 'live-*' -exec cat {}/index.html \\;");
    const [site] = await api.call<{ kept: OpView[] }[]>("POST", "/apps/status", { ref: refOf("docs") });
    await finished(await post("rollback", { ref: refOf("docs"), key: crypto.randomUUID(), to: site!.kept[0]!.id }));
    const back = await links();
    assert(back === (await ask("docs.test")).body && back !== "v25", `the link has ${back}`);
    await finished(await post("delete", { ref: refOf("docs"), key: crypto.randomUUID() }));
    assert(
      (await vm("find /etc/caddy/avps -mindepth 1 -maxdepth 1 -name 'live-*' | wc -l").then(Number)) === 0,
      "the link stayed after the site",
    );
    return { pages, dropped };
  },

  async "9-the-last-good-version"() {
    await reset();
    for (let i = 1; i <= 5; i++) await good(`v${i}`);
    const ref = refOf("docs");
    const undo = async (to?: number) => finished(await post("rollback", { ref, to, key: crypto.randomUUID() }));
    assert((await undo(2)).phase === "succeeded", "could not go back to the oldest kept version");
    await good("v6");
    await page("/js/v2.12345678.js", "v2"); // a page that was open during the deploy
    await page("/js/v3.12345678.js", "", 404);
    const [site] = await api.call<{ kept: OpView[] }[]>("POST", "/apps/status", { ref });
    assert(site!.kept.map((op) => op.id).join() === "2,5,4", `kept ${site!.kept.map((op) => op.id)}`);
    assert((await undo()).rollbackOf === 2, "going back did not choose the version that was live before");
    await page("/", "v2");
    return "the version that somebody went back to outlives the bad ones";
  },

  async "10-repair"() {
    await reset();
    // The domain is a site of the owner, so the first deploy fails on the server. Then its folder disappears.
    write({ "index.html": "first" }, true);
    await refused(deploy({ DOMAIN: "plain.test" }), /already served/);
    const elsewhere = dir + "-moved";
    rmSync(dir, { recursive: true });
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, "index.html"), "moved");
    await ok(deploy({ DIR: elsewhere }));
    await page("/", "moved");
    await ok(alchemy(["destroy", "--yes"]));
    write({ "index.html": "first" }, true);
    await refused(deploy({ DOMAIN: "plain.test" }), /already served/);
    rmSync(dir, { recursive: true });
    await ok(alchemy(["destroy", "--yes"], { DOMAIN: "plain.test" }));
    await refused(deploy(), /ENOENT|does not exist/);
    assert(!(await settled()).domains.length, "a missing folder reserved a domain");
    // Files that disappeared or were cut off come back with the same deploy.
    write({ "index.html": "whole", "a.css": "style", "b.css": "other" }, true);
    await ok(deploy());
    const live = async () =>
      "/etc/caddy/avps/site-" + (await sql("SELECT folder FROM site_files ORDER BY id DESC LIMIT 1"))[0].folder;
    await vm(`rm ${await live()}/a.css; : > ${await live()}/b.css`);
    const fixed = await ok(deploy());
    assert(/sending 2 of 3 files/.test(fixed.text), fixed.text);
    await page("/a.css", "style");
    await page("/b.css", "other");
    await page("/", "whole");
    assert((await count()) === 1, "the damaged folder stayed behind");
    return "a failed first deploy without its folder, and damaged live files";
  },

  "7-crashes": matrix,

  async "8-multipart-and-reuse"() {
    await reset();
    const long = "assets/" + "a".repeat(150) + ".js";
    write({ "index.html": "first", empty: "", [long]: "long name" }, true);
    const bytes = randomBytes(5 << 20);
    writeFileSync(join(dir, "big.bin"), bytes);

    const check = async () => {
      await page("/" + long, "long name");
      const r = await fetch(`https://${IP}/big.bin`, {
        headers: { host: "docs.test" },
        tls: { rejectUnauthorized: false },
      } as RequestInit);
      assert(
        r.status === 200 && Buffer.from(await r.arrayBuffer()).equals(bytes),
        "the file changed between upload and Caddy",
      );
    };

    await ok(deploy());
    await check();

    const puts = async () =>
      (await api.call<{ method: string; path: string }[]>("GET", "/debug/requests")).filter(
        (r) => r.method === "PUT" && r.path === "/builds/upload",
      ).length;

    const before = await puts();
    assert(before >= 2, "did not cross an upload boundary");
    await ok(deploy());
    assert(
      (await puts()) === before && (await settled()).ops.length === 1,
      "an unchanged site was uploaded or deployed again",
    );
    write({ "index.html": "second" });
    await ok(deploy());
    await check();
    await page("/", "second");
    const inodes = (await vm("stat -c '%i %s' /etc/caddy/avps/site-*/big.bin")).split("\n");
    assert(inodes.length === 2 && inodes[0] === inodes[1], "the unchanged file was copied again");
    assert((await puts()) === before + 1, "an unchanged large file was uploaded again");
    return { uploadedBytes: bytes.length, parts: before };
  },
};

const boot = () => vm("cat /proc/sys/kernel/random/boot_id");

async function until(check: () => Promise<boolean>, why: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (!(await check().catch(() => false))) {
    assert(Date.now() < end, why);
    await sleep(100);
  }
}

async function matrix() {
  const before = ["site-check", "site-files", "site-commit"];
  const after = ["site-open", "site-clean", "site-finish"];
  const cases = {
    release: [...before, ...after],
    rollback: ["site-commit", "site-open"],
    fail: ["site-undo"],
    delete: after,
  };
  const victims = (process.env.VICTIMS ?? "client,kill-hostd,kill-caddy,kill-docker,power-loss").split(",");
  let live = "start",
    n = 0;
  await reset();
  await good(live);
  await release("a", await spec("a", "steady"));
  const versions = new Map<number, string>([[1, live]]);
  for (const victim of victims)
    for (const [flow, steps] of Object.entries(cases))
      for (const step of steps)
        for (const side of ["before", "after"]) {
          const at = `${side}:${step}`;
          const key = `crash-${++n}`;
          const deleting = flow === "delete";
          const name = deleting ? "remove" : "docs";
          if (deleting) await good("remove", {}, name);
          const held = await lease(name);
          let version = `v${n}`;
          const path = "/sites/" + (flow === "fail" ? "release" : flow);
          let body: object = { ref: refOf(name), key };
          if (flow === "rollback") {
            const all = await api.call<{ kept: OpView[] }[]>("POST", "/apps/status", { ref: refOf(name) });
            if (!all[0]!.kept.length) {
              live = `seed${n}`;
              versions.set((await good(live)).id, live);
            }
            const [site] = await api.call<{ kept: OpView[] }[]>("POST", "/apps/status", { ref: refOf(name) });
            const to = site!.kept[0]!.id;
            version = versions.get(to)!;
            body = { ...body, to };
          } else if (!deleting) {
            const data = await request(version);
            body = { ...data, key, sha256: flow === "fail" ? "0".repeat(64) : data.sha256 };
          }
          const previous = live;
          const bootBefore = victim === "power-loss" ? await boot() : "";
          await failpoint(at, victim === "client" ? "pause" : victim);
          const client = Bun.spawn(
            [
              "bun",
              join(import.meta.dir, "client.ts"),
              JSON.stringify(api.target),
              JSON.stringify(held),
              path,
              JSON.stringify(body),
            ],
            { stdout: "ignore", stderr: "ignore" },
          );
          try {
            if (victim === "client") {
              await pausedAt(at);
              client.kill("SIGKILL");
              await client.exited;
              await resume();
            } else if (victim === "power-loss")
              await until(async () => (await boot()) !== bootBefore, "the VM did not reboot");
            else await until(async () => !(await point()).armed, `never reached ${at}`);
            const state = await settled();
            const op = state.ops.at(-1)!;
            assert(op.key === key, `missing release ${key}`);
            const committed = after.includes(step) || at === "after:site-commit";
            const restarted = victim === "kill-hostd" || victim === "power-loss";
            if (deleting) {
              assert(
                op.phase === "deleted" && !state.domains.some((d) => d.domain === "remove.test"),
                "a deleted site was left behind",
              );
            } else {
              const interruptedCheck =
                ["kill-caddy", "kill-docker"].includes(victim) && at === "before:site-check" && op.phase === "failed";
              const success = flow !== "fail" && (committed || (!restarted && !interruptedCheck));
              assert(
                op.phase === (success ? "succeeded" : "failed"),
                `expected ${success ? "success" : "failure"}, got ${JSON.stringify(op)}`,
              );
              if (success) {
                live = version;
                if (flow === "release") versions.set(op.id, version);
              }
            }
            await until(async () => (await ask("docs.test")).body === live, `expected ${live}, prior ${previous}`);
            await until(async () => (await ask("a.test")).version === "steady", "the other app did not return");
            await page(`/js/${live}.12345678.js`, live);
            await page("/same.css", "unchanged");
            if (deleting) assert((await ask("remove.test")).body !== "remove", "deleted site still answers");
            const again = await api.call<OpView>("POST", path, body);
            assert(again.id === op.id && again.phase === op.phase, "retry changed the result");
            const folders = (await sql("SELECT * FROM site_files")).length;
            assert(folders <= 4 && (await count()) === folders, "stray or missing folders after a crash");
            console.log(`  ok ${victim} ${flow} ${at} ${live}`);
          } catch (e) {
            throw new Error(`${victim} ${flow} ${at}: ${(e as Error).message}`);
          } finally {
            client.kill("SIGKILL");
            await client.exited;
          }
          if (victim === "kill-caddy") await calmCaddy();
        }
  return { cases: n, victims };
}

await suite("static-sites", tests);
