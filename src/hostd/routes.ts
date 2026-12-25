// The only writer of our Caddy routes. Every change renders the complete list from the database, at that moment.
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:tls";
import { adapt, CADDYFILE, reload } from "./caddy.ts";
import { config, ROUTES } from "./config.ts";
import { activeOp, currentOf, db, type Op, type Phase } from "./db.ts";
import { inspect, isRunning, privateIp, specOf } from "./docker.ts";
import { domainOwner } from "./domains.ts";
import { siteRoutes } from "./site-routes.ts";
import { proxy } from "./route-options.ts";
import { writeOldSite, type Takeover } from "./takeover.ts";
import { elapsed, lock, writeDurably } from "./util.ts";

const CHECK = `http://127.0.0.1:${config.checkPort}`;
const DRAIN_MS = 30_000;
const HIDDEN: Phase[] = ["maintenance", "old-stopped", "snapshotted", "starting"];

const isHidden = (op: Op | null) => !!op && (HIDDEN.includes(op.phase) || (op.phase === "undoing" && !!op.old_touched));

const MAINTENANCE = `\theader Retry-After 5\n\trespond "Down for maintenance, back in a moment." 503\n`;

/** Sites that are not apps, as complete blocks for the Caddyfile. A feature adds a function here. Read them from the database. */
export const otherSites: (() => string[])[] = [siteRoutes];

function render() {
  const sites: string[] = [];
  const checks: string[] = [];

  // Lets hostd reach one exact release through Caddy, also while visitors cannot.
  const check = (op: Op) =>
    checks.push(
      `\t@r${op.id} header X-Avps-Release ${op.id}\n\thandle @r${op.id} {\n\t\treverse_proxy 127.0.0.1:${op.port}\n\t}\n`,
    );

  for (const { app } of db.query("SELECT app FROM apps ORDER BY app").all() as { app: string }[]) {
    const current = currentOf(app);
    const active = activeOp(app);
    if (active?.kind === "release" && HIDDEN.includes(active.phase) && specOf(active).domain) check(active);
    if (!current || active?.phase === "deleting") continue;
    const { domain, alsoAt = [], redirectFrom = [] } = specOf(current);
    if (!domain) continue;
    check(current);
    const serve = (name: string, content: string) =>
      sites.push(`${name} {\n${isHidden(active) ? MAINTENANCE : content}}\n`);
    for (const name of [domain, ...alsoAt]) serve(name, proxy(specOf(current), current.port));
    for (const name of redirectFrom) serve(name, `\tredir /* https://${domain}{uri} permanent\n`);
  }
  sites.push(...otherSites.flatMap((all) => all()));
  // Handwritten sites that were handed to us stay as they are until the release that moves them.
  const old = (db.query("SELECT * FROM takeovers ORDER BY domain").all() as Takeover[]).map((t) => {
    const owner = domainOwner(t.domain);
    const active = owner?.kind === "app" ? activeOp(owner.id) : null;
    const waiting = t.state === "waiting" || t.state === "preparing";
    const moving = waiting && active?.kind === "release" && isHidden(active);
    if (moving) sites.push(`${t.domain} {\n${MAINTENANCE}}\n`);
    return { t, shown: waiting && !moving };
  });
  const text = `# Written by hostd. Your changes here are lost.\n${CHECK} {\n\tbind 127.0.0.1\n${checks.join("")}\thandle {\n\t\trespond 404\n\t}\n}\n${sites.join("")}`;
  return { text, old, key: JSON.stringify([text, old.map(({ t, shown }) => [t.domain, shown])]) };
}

const oneAtATime = lock();
/** What Caddy certainly has. A reload closes WebSockets on every site, so it is skipped when nothing changed. */
let loaded: string | undefined;

/** The startup file is written before Caddy is told, so a Caddy that restarts by itself serves the same routes. */
export const publishRoutes = () =>
  oneAtATime(async () => {
    const deadline = elapsed() + 30_000;
    for (;;) {
      const { text, old, key } = render();
      if (key === loaded) return;
      loaded = undefined;
      // A crash between two files may leave a domain without a site for a moment, never with two: Caddy refuses that.
      for (const { t, shown } of old) if (!shown) writeOldSite(t, false);
      if (!existsSync(ROUTES) || readFileSync(ROUTES, "utf8") !== text) writeDurably(ROUTES, text, 0o644);
      for (const { t, shown } of old) if (shown) writeOldSite(t, true);
      try {
        await reload();
        loaded = key;
        return;
      } catch (e) {
        if (elapsed() > deadline) throw new Error(`Caddy does not accept the new routes: ${(e as Error).message}`);
        await Bun.sleep(200);
      }
    }
  });

/**
 * Refuses a domain that one of the owner's own sites already serves, before anything is stopped. An old site that comes back
 * may share its name with a wildcard site: Caddy prefers the exact name, and the owner had both.
 */
export async function assertDomainFree(names: string | readonly string[], how?: "taking over" | "going back") {
  // A commit frees names before its reload. Read both views together so a retiring route
  // cannot disappear from our file halfway through this check and look like the owner's site.
  const { adapted, ours } = await oneAtATime(async () => ({
    adapted: await adapt(),
    ours: new Set(existsSync(ROUTES) ? readFileSync(ROUTES, "utf8").split("\n") : []),
  }));
  if (ours.has(`${CHECK} {`) && !JSON.stringify(adapted).includes(`127.0.0.1:${config.checkPort}`))
    throw new Error(`${CADDYFILE} no longer imports our routes. Run \`alchemy-vps init\` to repair that.`);
  const hosts = new Set<string>();

  const walk = (node: any) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    for (const m of Array.isArray(node.match) ? node.match : [])
      for (const h of m?.host ?? []) hosts.add(String(h).toLowerCase());
    Object.values(node).forEach(walk);
  };

  walk(adapted.apps?.http);
  for (const domain of typeof names === "string" ? [names] : names) {
    const wildcard = `*.${domain.split(".").slice(1).join(".")}`;
    if (
      (hosts.has(wildcard) && how !== "going back") ||
      (hosts.has(domain) && how !== "taking over" && !ours.has(`${domain} {`))
    )
      throw new Error(
        `${domain} is already served by a site in ${CADDYFILE}. Remove it there first, or hand it over with \`alchemy-vps take-over\`.`,
      );
  }
}

/** Caddy keeps counting requests that began before a reload. Wait until the old version has none. */
export async function drain(port: number) {
  const deadline = elapsed() + DRAIN_MS;
  let quiet = 0;
  while (quiet < 3 && elapsed() < deadline) {
    try {
      const all = (await (await fetch("http://127.0.0.1:2019/reverse_proxy/upstreams")).json()) as {
        address: string;
        num_requests: number;
      }[];
      quiet = all.some((u) => u.address.endsWith(`:${port}`) && u.num_requests > 0) ? 0 : quiet + 1;
    } catch {
      quiet++;
    } // Caddy is down, so it has no open requests either
    await Bun.sleep(50);
  }
}

/** Docker's start timestamp detects restarts between checks. Measure uptime with the monotonic clock. */
async function waitRunning(op: Op, seconds: number) {
  let since = elapsed(),
    started: string | undefined;
  const deadline = since + seconds * 1000;
  for (;;) {
    const state = (await inspect(op))?.State;
    if (!state?.Running || state.Restarting || state.Paused) throw new Error("the new version stopped by itself");
    const now = elapsed();
    if (started && started !== state.StartedAt) since = now;
    started = state.StartedAt;
    if (now >= since + 10_000 && since + 10_000 <= deadline) return;
    if (now >= deadline)
      throw new Error(
        `a worker must stay running for 10 seconds before the health deadline (healthSeconds is ${seconds})`,
      );
    await Bun.sleep(Math.min(250, deadline - now));
  }
}

/** Three healthy answers in a row, directly or through Caddy. */
export async function waitHealthy(op: Op, viaCaddy = false) {
  const { domain, port, health, healthSeconds } = specOf(op);
  if (port === undefined) return waitRunning(op, healthSeconds);
  const deadline = elapsed() + healthSeconds * 1000;
  const address = domain ? (viaCaddy ? CHECK : `http://127.0.0.1:${op.port}`) : `http://${await privateIp(op)}:${port}`;
  let last = "no answer";
  for (let good = 0; good < 3;) {
    if (elapsed() > deadline) throw new Error(`not healthy within ${healthSeconds} seconds (${last})`);
    if (!(await isRunning(op))) throw new Error("the new version stopped by itself");
    try {
      const r = await fetch(`${address}${health}`, {
        headers: { "x-avps-release": String(op.id) },
        redirect: "manual",
        keepalive: false,
        signal: AbortSignal.timeout(5000),
      });
      last = `${health} gives status ${r.status}`;
      good = r.status >= 200 && r.status < 400 ? good + 1 : 0;
    } catch {
      good = 0;
      last = viaCaddy ? "Caddy does not answer" : "no answer";
    }
    await Bun.sleep(100);
  }
}

/** Does Caddy present a certificate for this domain yet? Reported apart: a slow certificate is not a broken app. */
export const hasCertificate = (domain: string) =>
  new Promise<boolean>((done) => {
    const socket = connect(
      { host: "127.0.0.1", port: 443, servername: domain, rejectUnauthorized: false, timeout: 3000 },
      () => {
        const names = socket.getPeerCertificate()?.subjectaltname ?? "";
        socket.destroy();
        done(names.toLowerCase().split(/,\s*/).includes(`dns:${domain}`));
      },
    );
    socket.on("error", () => done(false));
    socket.on("timeout", () => {
      socket.destroy();
      done(false);
    });
  });
