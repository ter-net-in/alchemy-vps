// hostd: Alchemy's state, leases, releases and Caddy routes for one server. Listens on a Unix socket only.
import { chmodSync, chownSync, rmSync, statSync } from "node:fs";
import { PROTOCOL, type HeldLease, type Identity } from "../protocol.ts";
import * as builds from "./builds.ts";
import { config, SOCKET, TESTING, VERSION } from "./config.ts";
import { databases, recoverDatabases } from "./databases.ts";
import { joinDatabases } from "./database-docker.ts";
import { joins } from "./docker.ts";
import { debug, seen } from "./failpoints.ts";
import { moveClock } from "./job-state.ts";
import * as jobs from "./jobs.ts";
import * as leases from "./leases.ts";
import { watchMemory } from "./limits.ts";
import { logs } from "./logs.ts";
import * as releases from "./releases.ts";
import * as sites from "./sites.ts";
import { checkOwner } from "./stack-names.ts";
import { stacks } from "./stacks.ts";
import { STATE_API_VERSION, stateApi } from "./state.ts";
import { takeOverCommand } from "./takeover.ts";
import type { Handler } from "./requests.ts";
import { log, Refused } from "./util.ts";

// `alchemy-vps take-over` runs this file as root, next to the hostd that serves requests.
if (process.argv[2] === "take-over") await takeOverCommand();

const identity: Identity = { serverId: config.serverId, protocol: PROTOCOL, version: VERSION, stackNames: true };

/** What other parts do when hostd starts, after unfinished releases are finished or undone. */
const afterRecovery: (() => void | Promise<void>)[] = [sites.recover, recoverDatabases, jobs.recover, () => void watchMemory()];
joins.push(joinDatabases);
/** Requests that other parts of hostd answer. Each part has its own first word in the path, such as /databases/. */
const handlers: Record<string, Handler> = {
  logs,
  stacks,
  sites: sites.handle,
  jobs: jobs.handle,
  databases,
};

async function route(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const upload = `${request.method} ${path}` === "PUT /builds/upload" ? await request.bytes() : undefined;
  const text = request.method === "GET" || upload ? "" : await request.text();
  const body = path.startsWith("/state/") || !text ? undefined : JSON.parse(text);
  const testing = debug(path, body);
  if (testing) return testing;
  if (TESTING && path === "/debug/job-clock") { moveClock(body.time, body.advance); return Response.json({}); }
  if (TESTING && path === "/debug/sweep") { await builds.sweep(0); return Response.json({}); }
  if (path === "/version") return Response.json({ version: STATE_API_VERSION });
  if (path === "/identity") return Response.json(identity);

  const protocol = Number(request.headers.get("x-avps-protocol"));
  if (protocol !== PROTOCOL) throw new Refused(426, protocol > PROTOCOL ? "this server's hostd is too old for your alchemy-vps package; run `alchemy-vps init` again" : "your alchemy-vps package is too old for this server; update it");
  const client = (request.headers.get("x-avps-client") ?? "unknown").slice(0, 60).replace(/[^\w.@ -]/g, "");
  const project = request.headers.get("x-avps-project");
  const held = (JSON.parse(request.headers.get("x-avps-leases") ?? "[]") as HeldLease[]).map(({ number, token }) => ({ number, token, project }));

  if (path.startsWith("/state/")) return stateApi(request.method, url, held, text, project);
  if (path.startsWith("/builds/")) {
    // Building is part of a deploy, so it needs the same lock.
    const q = url.searchParams;
    leases.underLease(held, q.get("stack") ?? "", q.get("stage") ?? "", () => {});
    switch (`${request.method} ${path}`) {
      case "POST /builds/find": return Response.json(await builds.find(body.source));
      case "PUT /builds/upload": builds.receive(q.get("upload") ?? "", Number(q.get("at")), upload!); return Response.json({});
      case "POST /builds/start": return Response.json(await builds.start(body));
      case "POST /builds/wait": return Response.json(await builds.waitFor(body.source, 2000));
    }
  }
  const handler = handlers[path.split("/")[1]!];
  if (handler) return handler({ request, method: request.method, path, query: url.searchParams, body, held, client, project });
  switch (`${request.method} ${path}`) {
    case "POST /lease": return Response.json(leases.acquire(body?.stack, body?.stage, client, project));
    case "POST /lease/renew": leases.renew({ ...body, project }); return Response.json({});
    case "POST /lease/release": leases.release({ ...body, project }); return Response.json({});
    case "POST /apps/compare":
      checkOwner(body?.ref?.stack, body?.ref?.stage, project);
      return Response.json(releases.compare(body.ref, body.spec, body.domains));
    case "POST /apps/status": return Response.json([...await releases.status(body.ref), ...await sites.status(body.ref), ...jobs.status(body.ref)]);
    case "POST /apps/release": return Response.json(releases.accept(held, client, body.key, { kind: "release", ref: body.ref, spec: body.spec }));
    case "POST /apps/rollback": return Response.json(releases.accept(held, client, body.key, { kind: "rollback", ref: body.ref, to: body.to }));
    case "POST /apps/return": return Response.json(releases.accept(held, client, body.key, { kind: "return", ref: body.ref, oldData: body.oldData === true }));
    case "POST /apps/delete": return Response.json(releases.accept(held, client, body.key, { kind: "delete", ref: body.ref }));
  }
  const op = path.match(/^\/ops\/(\d+)$/);
  if (op) return Response.json(await releases.waitFor(Number(op[1]), 7000)); // Bun ends a silent request after 10 seconds
  return new Response(null, { status: 404 });
}

builds.begin();
await releases.recover();
for (const start of afterRecovery) await start();
rmSync(SOCKET, { force: true });
Bun.serve({
  unix: SOCKET,
  maxRequestBodySize: 64 * 1024 * 1024,
  async fetch(request) {
    let response: Response;
    try { response = await route(request); } catch (e) {
      if (!(e instanceof Refused)) log("request failed:", (e as Error).message);
      const [status, error] = e instanceof Refused ? [e.status, e.message] : [500, "hostd failed; see `journalctl -u avps-hostd` on the server"];
      response = Response.json({ error }, { status });
    }
    seen(request.headers.get("x-avps-client") ?? "", request.method, new URL(request.url).pathname, response.status);
    return response;
  },
});
process.on("SIGTERM", () => void releases.finishAll().then(() => process.exit(0)));
// Whoever may enter the folder (root and the avps group) may use the socket.
chownSync(SOCKET, 0, statSync("/run/avps").gid);
chmodSync(SOCKET, 0o660);
log(`hostd ${VERSION} is ready as ${config.serverId}`);
