// Moving a site that the owner runs by hand: a container behind a block in their own Caddyfile.
//   1. `prepare` puts an import line in the place of the block. The text stays the same, so nothing changes yet.
//   2. The first release for that domain is the move. The old container is its previous version.
//   3. `restore` puts the block back, `finish` removes what is left of it.
// Only root can do 1 and 3: they run as a separate command, not through the socket. So a deploy key can never decide
// that a handwritten site or its data is taken.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { TakeOverCommand, TakeOverView } from "../protocol.ts";
import { adapt, CADDYFILE, finishRewrite, onServer, openFiles, reload, rewrite, toCaddy } from "./caddy.ts";
import { ROOT, ROUTES } from "./config.ts";
import { checkRoute, handoverOptions } from "./route-options.ts";
import { requireStage } from "./grants.ts";
import { activeOp, currentOf, db, setPhase, type Op } from "./db.ts";
import { domainOwner } from "./domains.ts";
import { docker, DOCKER_ROOT, endForgotten, specOf } from "./docker.ts";
import { freeIfEmpty } from "./stack-names.ts";
import { elapsed, flush, Refused, sh, writeDurably } from "./util.ts";
import { volumesOf } from "./volumes.ts";

export interface Takeover {
  domain: string;
  file: string;
  block: string;
  port: number;
  leave: string;
  /** `waiting`: the old site is live, and the next release for this domain moves it. */
  state: "preparing" | "waiting" | "moved" | "finishing";
  app: string | null;
  old: string | null;
}

interface Old {
  name: string;
  policy: { Name: string; MaximumRetryCount?: number };
  /** Which old volume goes into which volume of the app. */
  volumes: { from: string; name: string; path: string }[];
}

export const oldSite = (domain: string) =>
  db.query("SELECT * FROM takeovers WHERE domain=?").get(domain) as Takeover | null;

const oldOf = (t: Takeover) => JSON.parse(t.old!) as Old;

/** The old site that this release takes over, for as long as it is not committed. */
export const takenOverBy = (op: Op) => {
  const domain = op.kind === "release" && specOf(op).domain;
  const site = domain && oldSite(domain);
  return site && site.state === "waiting" ? site : null;
};

export const movedTo = (app: string) =>
  db.query("SELECT * FROM takeovers WHERE app=? AND state='moved'").get(app) as Takeover | null;

// ---------------------------------------------------------------- the Caddyfile

const oldFile = (domain: string) => `${dirname(ROUTES)}/${domain}.old`;

/**
 * The star matters. Without it, Caddy refuses the whole Caddyfile when our file is gone, and that can happen long after:
 * another program may put back an older copy of the Caddyfile, with this line in it.
 */
const importLine = (domain: string) => `import ${oldFile(domain)}*`;

/** What the import line stands for: the old block, or the same text as a comment once the app has the domain. */
export function writeOldSite(t: Pick<Takeover, "domain" | "block" | "file">, shown: boolean) {
  const text = shown
    ? `${t.block}\n`
    : `# This site was moved to alchemy-vps. It used to be:\n${t.block.replace(/^/gm, "# ")}\n`;
  const path = oldFile(t.domain);
  if (!existsSync(path) || readFileSync(path, "utf8") !== text) writeLike([path, t.file, CADDYFILE], path, text);
}

/** With the rights of the first of these files that exists: a block can hold password hashes. */
function writeLike(files: string[], path: string, text: string) {
  const like = files.find((f) => existsSync(f)); // hostd itself cannot see /home
  const { mode, uid, gid } = like ? statSync(like) : { mode: 0o600, uid: 0, gid: 0 };
  writeDurably(path, text, mode & 0o777, { uid, gid });
}

/** The Caddyfile and everything it imports, except our own folder. */
function caddyFiles(): string[] {
  const found = new Set<string>();

  const visit = (path: string) => {
    const real = realpathSync(path);
    if (found.has(real) || dirname(path) === dirname(ROUTES)) return;
    found.add(real);
    finishRewrite(real);
    for (const [, pattern] of readFileSync(path, "utf8").matchAll(/^\s*import\s+([^\s{]+)/gm)) {
      const files = onServer(resolve(dirname(toCaddy(path)), pattern!));
      if (files)
        for (const file of new Bun.Glob(files.slice(1)).scanSync({ cwd: "/", absolute: true, followSymlinks: true }))
          visit(file);
    }
  };

  visit(CADDYFILE);
  return [...found];
}

/** The lines of the block that serves this domain and nothing else. */
function findBlock(domain: string): { file: string; text: string; block: string } {
  const found: { file: string; text: string; block: string; names: string[] }[] = [];
  for (const file of caddyFiles()) {
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    const bare = lines.map((l) => l.replace(/(^|\s)#.*$/, "").trim());
    let depth = 0,
      start = 0,
      names: string[] = [];
    bare.forEach((line, i) => {
      if (
        line === "}" &&
        --depth === 0 &&
        names.some(
          (n) =>
            n
              .replace(/^https:\/\//, "")
              .replace(/:443$/, "")
              .toLowerCase() === domain,
        )
      )
        found.push({ file, text, block: lines.slice(start, i + 1).join("\n"), names });
      if (/(^|\s)\{$/.test(line) && depth++ === 0) {
        start = i;
        for (let above = i - 1; above >= 0 && (!bare[above] || bare[above]!.endsWith(",")); above--)
          if (bare[above]) start = above;
        names = bare
          .slice(start, i + 1)
          .join(" ")
          .slice(0, -1)
          .split(/[\s,]+/)
          .filter(Boolean);
      }
    });
  }
  const [site, second] = found;
  if (!site) throw new Refused(404, `no block for ${domain} was found in ${CADDYFILE} or the files it imports`);
  if (second) throw new Refused(409, `${domain} has more than one block`);
  if (site.names.length > 1)
    throw new Refused(
      409,
      `the block of ${domain} also serves other names (${site.names.join(", ")}). Give ${domain} a block of its own first.`,
    );
  return site;
}

type Route = { match?: { host?: string[] }[] };

/** Every route of every site, without those of this domain. */
const otherRoutes = (adapted: any, domain: string) =>
  JSON.stringify(
    Object.values((adapted.apps?.http?.servers ?? {}) as Record<string, { listen: string[]; routes?: Route[] }>)
      .map((s) => [s.listen, (s.routes ?? []).filter((r) => !r.match?.some((m) => m.host?.includes(domain)))] as const)
      .filter(([, routes]) => routes.length),
  );

/** Other sites that also need this port. They would lose it when the old container stops. */
function alsoOnPort(adapted: any, domain: string, port: number): string[] {
  const address = new RegExp(`^(tcp/)?(localhost|127\\.[\\d.]+|\\[::1?\\]|0\\.0\\.0\\.0)?:${port}$`);

  const uses = (part: unknown) => {
    let found = false;
    JSON.stringify(part, (_k, v) => {
      if (typeof v === "string" && address.test(v)) found = true;
      return v;
    });
    return found;
  };

  const routes = Object.values((adapted.apps?.http?.servers ?? {}) as Record<string, { routes?: Route[] }>).flatMap(
    (s) => s.routes ?? [],
  );
  const names = routes
    .filter((r) => !r.match?.some((m) => m.host?.includes(domain)) && uses(r))
    .map((r) => r.match?.flatMap((m) => m.host ?? []).join(", ") || "a site without a name");
  const { http: _, ...others } = adapted.apps ?? {};
  return [...new Set(uses(others) ? [...names, "something that is not a website"] : names)];
}

const assertAlone = (adapted: any, domain: string, port: number) => {
  const others = alsoOnPort(adapted, domain, port);
  if (others.length)
    throw new Refused(
      409,
      `Caddy also uses port ${port} for ${others.join(" and ")}. That would stop working after the move. Change it first, for example into a redirect to ${domain}`,
    );
};

/** The private port behind the block. */
async function portOf(domain: string): Promise<number> {
  const adapted = await adapt();
  const sites = Object.values((adapted.apps?.http?.servers ?? {}) as Record<string, { routes?: Route[] }>)
    .flatMap((s) => s.routes ?? [])
    .filter((r) => r.match?.some((m) => m.host?.includes(domain)));
  if (sites.length !== 1) throw new Refused(409, `Caddy has ${sites.length} routes for ${domain}, expected 1`);
  const addresses: string[] = [];
  JSON.parse(JSON.stringify(sites[0]), (_k, v) => {
    if (v?.handler === "reverse_proxy")
      addresses.push(...((v.upstreams ?? []) as { dial: string }[]).map((u) => u.dial));
    return v;
  });
  const port =
    addresses.length === 1 ? /^(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)$/.exec(addresses[0]!)?.[1] : undefined;
  if (!port)
    throw new Refused(
      409,
      `only a site that passes everything to one port on this server can be moved. ${domain} uses: ${addresses.join(", ") || "no reverse_proxy"}`,
    );
  assertAlone(adapted, domain, Number(port));
  return Number(port);
}

// ---------------------------------------------------------------- the old container

type Mount = { Type: string; Name?: string; Driver?: string; Destination: string };

/** Running containers that use this volume, apart from one. */
const usersOf = async (volume: string, except: string) =>
  (
    (await docker("GET", `/containers/json?filters=${encodeURIComponent(JSON.stringify({ volume: [volume] }))}`))
      .body as { Names: string[] }[]
  )
    .map((c) => c.Names[0]!.slice(1))
    .filter((n) => n !== except);

/** The running container behind a port, and the volumes that hold its data. */
async function findOld(port: number, leave: readonly string[]) {
  const running = (await docker("GET", "/containers/json")).body as {
    Id: string;
    Labels: Record<string, string>;
    Ports: { PublicPort?: number; PrivatePort: number; Type: string }[];
  }[];
  const behind = (c: (typeof running)[number]) => c.Ports.find((p) => p.PublicPort === port && p.Type === "tcp");
  const container = running.find(behind);
  if (!container) throw new Refused(409, `no running container publishes port ${port}`);
  if (container.Labels["avps.op"]) throw new Refused(409, `the container on port ${port} is already one of ours`);
  const c = (await docker("GET", `/containers/${container.Id}/json`)).body;
  if (c.HostConfig.AutoRemove)
    throw new Refused(
      409,
      `the container ${c.Name.slice(1)} was started with --rm, so it would be gone after the move`,
    );
  const mounts = (c.Mounts as Mount[]).filter((m) => m.Type !== "tmpfs" && !leave.includes(m.Destination));
  for (const m of mounts) {
    if (m.Type !== "volume" || m.Driver !== "local")
      throw new Refused(
        409,
        `the old container uses ${m.Destination} from outside Docker's volumes. That cannot be copied. If the app does not need it, add --leave ${m.Destination}`,
      );
    const [other] = await usersOf(m.Name!, c.Name.slice(1));
    if (other)
      throw new Refused(
        409,
        `the data in ${m.Destination} is also used by the container ${other}. Stop that one first.`,
      );
  }
  // A later build with the same content can replace the image of a running container. Then the name leads to the new one.
  const image = new Set<string>();
  for (const name of [c.Image, c.Config.Image] as string[])
    for (const e of (await docker("GET", `/images/${name}/json`, undefined, [404])).body?.Config?.Env ?? [])
      image.add(e);
  return {
    name: (c.Name as string).slice(1),
    policy: c.HostConfig.RestartPolicy as Old["policy"],
    port: behind(container)!.PrivatePort,
    volumes: mounts.map((m) => ({ volume: m.Name!, path: m.Destination })),
    env: ((c.Config.Env ?? []) as string[]).filter((e) => !image.has(e)).map((e) => e.slice(0, e.indexOf("="))),
  };
}

export function checkHandOver(ref: { stack: string; stage: string }, domain: string) {
  const grant = requireStage(ref);
  if (grant && !grant.takeOver?.includes(domain))
    throw new Refused(403, "The owner must grant takeOver for this domain to this stack and stage.");
}

/** Everything that can be refused before the old site is touched. */
export async function checkMove(op: Op, t: Takeover) {
  checkHandOver(op, t.domain);
  if (op.previous) throw new Error(`${t.domain} is still a handwritten site. Only a new app can take it over.`);
  assertAlone(await adapt(), t.domain, t.port); // again: the owner may have added a site since the hand-over
  const old = await findOld(t.port, JSON.parse(t.leave));
  const spec = specOf(op);
  checkRoute(t.block, spec);
  const volumes = old.volumes.map(({ volume, path }) => {
    const to = spec.volumes.find((v) => v.path === path);
    if (!to)
      throw new Error(
        `the old container keeps data in ${path}, but the app has no volume there. Add { name: "...", path: "${path}" } to its volumes`,
      );
    return { from: volume, name: to.name, path };
  });
  await assertRoom(
    volumes.map((v) => v.from),
    1,
  );
  db.query("UPDATE takeovers SET old=? WHERE domain=?").run(
    JSON.stringify({ name: old.name, policy: old.policy, volumes } satisfies Old),
    t.domain,
  );
}

const place = async (volume: string) => (await docker("GET", `/volumes/${volume}`)).body.Mountpoint as string;

async function assertRoom(volumes: string[], copies: number) {
  let used = 0;
  for (const v of volumes) used += Number((await sh("du", "-sk", await place(v))).split(/\s/)[0]);
  const free = Number((await sh("df", "-k", "--output=avail", DOCKER_ROOT)).trim().split("\n")[1]);
  if (free < used * copies + 200_000)
    throw new Error(
      `not enough disk space to copy the data: ${Math.round(used / 1024)} MB of data, ${Math.round(free / 1024)} MB free`,
    );
}

/** Names, kinds, rights, owners, times and contents of all files. */
const fingerprint = (folder: string) =>
  sh(
    "bash",
    "-c",
    `set -euo pipefail; cd "$1"; { find . -printf '%P\\0%y %m %U %G %T@ %l\\0' | sort -z; find . -type f -print0 | sort -z | xargs -0r sha256sum -z; } | sha256sum`,
    "-",
    folder,
  );

async function replaceData(from: string, to: string) {
  await sh("find", to, "-mindepth", "1", "-delete");
  await sh("cp", "-a", `${from}/.`, to);
  await flush(to);
  if ((await fingerprint(from)) !== (await fingerprint(to)))
    throw new Error("the copy of the data is not the same as the original");
}

/** Only while neither container runs. The old volume is only read. */
export async function copyData(op: Op, t: Takeover) {
  const ours = volumesOf(op.app);
  for (const v of oldOf(t).volumes) await replaceData(await place(v.from), await place(ours.get(v.name)!));
}

const oldExists = async (t: Takeover) =>
  (await docker("GET", `/containers/${oldOf(t).name}/json`, undefined, [404])).status !== 404;

export async function stopOld(t: Takeover) {
  const { name } = oldOf(t);
  await docker("POST", `/containers/${name}/update`, { RestartPolicy: { Name: "no" } });
  await flush(DOCKER_ROOT); // a reboot must not bring it back
  await docker("POST", `/containers/${name}/stop`, undefined, [304]);
  await endForgotten(name);
  if ((await docker("GET", `/containers/${name}/json`)).body.State.Running)
    throw new Error("the old container did not stop");
}

export async function startOld(t: Takeover) {
  const { name, policy } = oldOf(t);
  await docker("POST", `/containers/${name}/update`, { RestartPolicy: policy });
  await flush(DOCKER_ROOT);
  await docker("POST", `/containers/${name}/start`, undefined, [304]);
}

export async function oldAnswers(t: Takeover) {
  const deadline = elapsed() + 60_000;
  for (let good = 0; good < 3; await Bun.sleep(100)) {
    if (elapsed() > deadline) throw new Error("the old container does not answer");
    const { State } = (await docker("GET", `/containers/${oldOf(t).name}/json`)).body;
    if (!State.Running || State.Restarting) throw new Error("the old container stopped by itself");
    try {
      const r = await fetch(`http://127.0.0.1:${t.port}/`, {
        redirect: "manual",
        keepalive: false,
        signal: AbortSignal.timeout(5000),
      });
      good = r.status < 500 ? good + 1 : 0;
    } catch {
      good = 0;
    }
  }
}

// ---------------------------------------------------------------- going back

/** The volumes that hold the app's data today. A release may have given a volume another name since the move. */
function todaysData(op: Op, t: Takeover): { from: string; to: string }[] {
  const last = db
    .query("SELECT * FROM ops WHERE app=? AND kind='release' AND phase='succeeded' ORDER BY id DESC LIMIT 1")
    .get(op.app) as Op | null;
  const ours = volumesOf(op.app);
  return oldOf(t).volumes.map((v) => {
    const names = new Set(
      (last ? specOf(last).volumes : []).filter((n) => n.path === v.path || n.name === v.name).map((n) => n.name),
    );
    const [name] = names;
    if (names.size !== 1 || !ours.has(name!))
      throw new Error(
        `it is not clear which volume holds the data of ${v.path} now: ${names.size ? [...names].join(" or ") : "the app no longer has one"}. Go back with --old-data and copy what is missing by hand, or deploy the app once more with a volume named "${v.name}" there`,
      );
    return { from: ours.get(name!)!, to: v.from };
  });
}

export async function checkReturn(op: Op, t: Takeover) {
  const { name, volumes } = oldOf(t);
  if (!(await oldExists(t))) throw new Error(`the old container ${name} no longer exists`);
  if (keepsOldData(op)) return;
  for (const v of volumes) {
    const [other] = await usersOf(v.from, name);
    if (other) throw new Error(`the old data is in use by the container ${other}. Stop that one first`);
  }
  await assertRoom([...volumes.map((v) => v.from), ...todaysData(op, t).map((v) => v.from)], 1);
}

export const keepsOldData = (op: Op) => (JSON.parse(op.spec) as { oldData?: boolean }).oldData === true;

const saved = (op: Op) => `${ROOT}/returned/${op.id}`;

/** After a return that failed: everything is back where it was, so the extra copy goes. */
export const dropSaved = (op: Op) => {
  for (const path of [saved(op), `${saved(op)}.tmp`]) rmSync(path, { recursive: true, force: true });
};

/** The data from before the move stays available, also after the new data went into the old volume. */
export async function saveOldData(op: Op, t: Takeover) {
  const target = saved(op);
  rmSync(`${target}.tmp`, { recursive: true, force: true });
  mkdirSync(`${target}.tmp`, { recursive: true, mode: 0o700 });
  for (const v of oldOf(t).volumes) await sh("cp", "-a", await place(v.from), `${target}.tmp/${v.name}`);
  await flush(ROOT);
  renameSync(`${target}.tmp`, target);
  await flush(ROOT);
  setPhase(op, "snapshotted", { snapshot: target });
}

export async function copyDataBack(op: Op, t: Takeover) {
  for (const v of todaysData(op, t)) await replaceData(await place(v.from), await place(v.to));
}

/** Before and after its data is replaced: somebody may have started it by hand. It may also be gone. */
export const stopOldAgain = async (t: Takeover) => {
  if (await oldExists(t)) await stopOld(t);
};

export async function restoreOldData(op: Op, t: Takeover) {
  for (const v of oldOf(t).volumes) await replaceData(`${op.snapshot}/${v.name}`, await place(v.from));
}

// ---------------------------------------------------------------- the command, as root

async function look(domain: string, leave: readonly string[]) {
  const site = findBlock(domain);
  const port = await portOf(domain);
  // What else the block does. Our own route only passes requests on.
  let depth = 0;
  const extras = site.block
    .split("\n")
    .map((l) => l.replace(/(^|\s)#.*$/, "").trim())
    .flatMap((l) => {
      if (l === "}") {
        depth--;
        return [];
      }
      const at = depth;
      if (/(^|\s)\{$/.test(l)) depth++;
      return l && ((at === 1 && !l.startsWith("reverse_proxy")) || at > 1) ? [l.split(/\s/)[0]!] : [];
    });
  const options = handoverOptions(site.block);
  return { site, port, options, extras: options ? [] : [...new Set(extras)], old: await findOld(port, leave) };
}

function view(domain: string): TakeOverView | undefined {
  const t = oldSite(domain);
  if (!t) return undefined;
  const [stack, stage, app] = (t.app ?? "").split("/").map(decodeURIComponent);
  const old = t.old ? oldOf(t) : undefined;
  return {
    state: t.state,
    file: t.file,
    block: t.block,
    ref: t.app ? { stack: stack!, stage: stage!, app: app! } : undefined,
    live: !!t.app && !!currentOf(t.app),
    container: old?.name,
    volumes: old?.volumes.map((v) => v.from),
  };
}

/** Puts `next` in the place of one line. False when somebody removed that line. */
function replaceLine(t: Takeover, next: string[]) {
  for (const file of new Set([t.file, ...caddyFiles()].filter(existsSync))) {
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    const at = lines.findIndex((l) => l.trim() === importLine(t.domain));
    if (at < 0) continue;
    lines.splice(at, 1, ...next);
    rewrite(file, text, lines.join("\n"));
    return true;
  }
  return false;
}

/** From here on no release can touch the domain, or the change is refused. */
const claim = (domain: string, from: Takeover["state"][], to: Takeover["state"]) =>
  db
    .transaction(() => {
      const t = oldSite(domain);
      if (!t || !from.includes(t.state))
        throw new Refused(409, `${domain} is not in the right state for this (${t?.state ?? "not taken over"})`);
      const owner = domainOwner(domain);
      if ((t.app && activeOp(t.app)) || (owner?.kind === "app" && activeOp(owner.id)))
        throw new Refused(423, "a release for this domain is running; try again when it is done");
      db.query("UPDATE takeovers SET state=? WHERE domain=?").run(to, domain);
      return t;
    })
    .immediate();

const hasImportLine = (domain: string) =>
  caddyFiles().some((f) =>
    readFileSync(f, "utf8")
      .split("\n")
      .some((l) => l.trim() === importLine(domain)),
  );

/** All sites, with and without the old block of this one, to see what depends on it. */
async function withAndWithout(t: Takeover) {
  if (t.file !== realpathSync(CADDYFILE)) {
    // A file that the Caddyfile imports: only the real files can show it. Another program that makes Caddy load them at
    // this very moment takes the site away until the reload at the end of `prepare`.
    const all = await adapt();
    writeOldSite(t, false);
    return [all, await adapt().finally(() => writeOldSite(t, true))];
  }
  const text = readFileSync(t.file, "utf8");
  return [
    await adapt(text),
    await adapt(
      text
        .split("\n")
        .filter((l) => l.trim() !== importLine(t.domain))
        .join("\n"),
    ),
  ];
}

async function prepare(domain: string, leave: readonly string[]) {
  let t = oldSite(domain);
  if (t && t.state !== "preparing") return;
  let before: string | undefined;
  // An earlier run that was interrupted may have come this far already.
  if (!t || !hasImportLine(domain)) {
    const { site, port } = await look(domain, leave);
    db.query("INSERT OR REPLACE INTO takeovers VALUES (?,?,?,?,?,'preparing',NULL,NULL)").run(
      domain,
      site.file,
      site.block,
      port,
      JSON.stringify(leave),
    );
    t = oldSite(domain)!;
    before = JSON.stringify(await adapt());
    writeOldSite(t, true);
    writeLike([site.file], `${CADDYFILE}.before-take-over`, site.text);
    try {
      rewrite(
        site.file,
        site.text,
        site.text.replace(site.block, () => importLine(domain)),
      );
    } catch (e) {
      forget(domain);
      throw e;
    }
  }
  try {
    writeOldSite(t, true);
    if (before !== undefined && JSON.stringify(await adapt()) !== before)
      throw new Error(
        "the result is not the same as before. If another program edited the file at this moment, run this again",
      );
    // Without the block, exactly this site must be gone. Otherwise these were not the right lines.
    const [all, without] = await withAndWithout(t);
    if (JSON.stringify(without).includes(`"${domain}"`) || otherRoutes(without, domain) !== otherRoutes(all, domain))
      throw new Error("other sites depend on this block");
  } catch (e) {
    replaceLine(t, t.block.split("\n"));
    forget(domain);
    throw new Refused(409, `the block of ${domain} cannot be moved out of ${t.file}: ${(e as Error).message}`);
  }
  db.query("UPDATE takeovers SET state='waiting' WHERE domain=? AND state='preparing'").run(domain);
  await settleCaddy();
}

/** Nothing changed for Caddy, so it does nothing. Unless a release made it load our files in the middle of the checks above. */
const settleCaddy = reload;

async function restore(domain: string) {
  const t = claim(domain, ["preparing", "waiting"], "preparing");
  writeOldSite(t, true);
  if (!replaceLine(t, t.block.split("\n")) && !readFileSync(t.file, "utf8").includes(t.block))
    throw new Refused(
      409,
      `the line "${importLine(domain)}" is no longer in ${t.file}. Put it back and run this again.`,
    );
  forget(domain);
  await settleCaddy();
}

function finish(domain: string) {
  const t = claim(domain, ["moved", "finishing"], "finishing");
  replaceLine(t, []);
  forget(domain);
}

function forget(domain: string) {
  db.transaction(() => {
    const app = db
      .query("SELECT stack, stage FROM ops WHERE app=(SELECT app FROM takeovers WHERE domain=?) LIMIT 1")
      .get(domain) as { stack: string; stage: string } | null;
    db.query("DELETE FROM takeovers WHERE domain=?").run(domain);
    if (app) freeIfEmpty(app.stack, app.stage);
  }).immediate();
  rmSync(oldFile(domain), { force: true });
}

/** `hostd.js take-over`: one request on standard input, one answer on standard output. */
export async function takeOverCommand(): Promise<never> {
  let answer: { error: string } | { view?: TakeOverView; found?: unknown };
  try {
    const { action, domain, leave = [] } = JSON.parse(await Bun.stdin.text()) as TakeOverCommand;
    await openFiles();
    if (action === "look") {
      if (oldSite(domain) && (oldSite(domain)!.state !== "preparing" || hasImportLine(domain)))
        answer = { view: view(domain) };
      else {
        const { site, options, extras, old } = await look(domain, leave);
        answer = {
          found: {
            file: site.file,
            block: site.block,
            options,
            extras,
            container: old.name,
            port: old.port,
            volumes: old.volumes,
            env: old.env,
          },
        };
      }
    } else {
      if (action === "prepare") await prepare(domain, leave);
      else if (action === "restore") await restore(domain);
      else if (action === "finish") finish(domain);
      answer = { view: view(domain) };
    }
  } catch (e) {
    answer = { error: (e as Error).message };
  }
  console.log(JSON.stringify(answer));
  process.exit(0);
}
