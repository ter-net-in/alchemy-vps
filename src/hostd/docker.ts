import { readFileSync, writeFileSync } from "node:fs";
import type { AppSpec } from "../protocol.ts";
import { security } from "./container-options.ts";
import { db, type Op } from "./db.ts";
import { databaseBindings, databasesOf } from "./database-state.ts";
import { limitsOf } from "./limits.ts";
import {
  ensureNetwork,
  externalNetworks,
  forgetAddresses,
  networkOf,
  NoExternalNetwork,
  publishNames,
  sharedNetworks,
} from "./networks.ts";
import { recheck } from "./release-grants.ts";
import { buildScope, buildTag } from "./grants.ts";
import { masked, pullReason } from "./docker-errors.ts";
import { registryAuth } from "./registry.ts";
import { elapsed, flush, log, Refused } from "./util.ts";
import { assertVolumes, mountsOf, volumeOwner } from "./volumes.ts";

export const DOCKER_ROOT = "/var/lib/docker";
/** A release's private tag. Jobs also have a saved copy for system prune -a. */
export const KEEP = "avps-keep";
/** What we built from a Dockerfile, tagged with the hash of its source. */
const BUILT = "avps-build";

/** Retry lost connections while Docker restarts. Use once for a request that must never be repeated. */
export async function docker(
  method: string,
  path: string,
  body?: unknown,
  allow: number[] = [],
  once = false,
  auth?: string,
): Promise<{ status: number; body: any }> {
  const deadline = elapsed() + 40_000;
  for (;;) {
    let status: number, text: string, type: string | null;
    try {
      const response = await fetch(`http://docker${path}`, {
        method,
        unix: "/var/run/docker.sock",
        headers: { "content-type": "application/json", ...(auth && { "X-Registry-Auth": auth }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        timeout: false,
        signal: AbortSignal.timeout(once ? 15_000 : 30 * 60_000), // a download or a slow stop can take minutes, but not for ever
      } as RequestInit);
      [status, text, type] = [response.status, await response.text(), response.headers.get("content-type")];
    } catch (e) {
      if (once || elapsed() > deadline) throw new Error(`Docker does not answer (${(e as Error).message})`);
      await Bun.sleep(300);
      continue;
    }
    let parsed: any = text;
    // A download answers with several JSON values, one per line.
    if (text && type?.includes("json"))
      try {
        parsed = JSON.parse(text);
      } catch {
        /* keep the text */
      }
    if (status >= 400 && !allow.includes(status))
      throw new Error(`Docker: ${parsed?.message ?? `${method} ${path.split("?")[0]} gave ${status}`}`);
    return { status, body: parsed };
  }
}

export const containerOf = (op: Op) => {
  const readable = `${op.stack}-${op.stage}-${op.name}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `avps-${readable || "app"}-r${op.id}${op.run ? `-j${op.run}` : ""}`;
};

export const specOf = (op: Op) => JSON.parse(op.spec) as Omit<AppSpec, "secrets">;

// ---------------------------------------------------------------- images

export const imageId = async (ref: string) => {
  const r = await docker("GET", `/images/${ref}/json`, undefined, [404]);
  return r.status === 404 ? undefined : (r.body.Id as string);
};

/** An image for this source: just built, or still kept for a release. Then an unchanged source is never built again. */
export async function hasBuiltImage(source: string): Promise<boolean> {
  if (await imageId(`${BUILT}:${source}`)) return true;
  const releases = db
    .query(
      "SELECT id,stack,stage FROM ops WHERE kind IN ('release','job') AND secrets IS NOT NULL AND json_extract(spec,'$.image')=? ORDER BY id DESC",
    )
    .all(`source:${source.slice(-64)}`) as Op[];
  for (const op of releases) {
    if (source.startsWith("g") && !source.startsWith(`g${buildScope(op)}-`)) continue;
    const { id } = op;
    if (!(await imageId(`${KEEP}:r${id}`))) continue;
    await docker("POST", `/images/${KEEP}:r${id}/tag?repo=${BUILT}&tag=${source}`);
    return true;
  }
  return false;
}

export async function forgetBuiltImages(which: (source: string) => boolean) {
  const { body } = await docker(
    "GET",
    `/images/json?filters=${encodeURIComponent(JSON.stringify({ reference: [BUILT] }))}`,
  );
  for (const tag of (body as { RepoTags?: string[] }[]).flatMap((i) => i.RepoTags ?? []))
    if (tag.startsWith(`${BUILT}:`) && which(tag.slice(BUILT.length + 1)))
      await docker("DELETE", `/images/${tag}`, undefined, [404, 409]);
}

export async function downloadImage(image: string, auth?: string) {
  if (image.includes("@")) {
    const { body } = await docker(
      "POST",
      `/images/create?fromImage=${encodeURIComponent(image)}`,
      undefined,
      [404, 500],
      false,
      auth,
    );
    const lines =
      typeof body === "string"
        ? body
            .trim()
            .split("\n")
            .map((l) => {
              try {
                return JSON.parse(l);
              } catch {
                return {};
              }
            })
        : [body];
    const error = lines.map((l) => l.error ?? l.message).find(Boolean);
    if (error) throw new Error(`the image cannot be downloaded: ${error}`);
  }
  const id = await imageId(image);
  if (!id) throw new Error(`the image ${image} is not on the server`);
  return id;
}

/** Gets the image and keeps it. Runs before anything is stopped. */
export async function prepareImage(op: Op): Promise<void> {
  const { registry } = recheck(op, specOf(op));
  const asked = specOf(op).image.replace(/:[\w][\w.-]{0,127}@/, "@");
  const source = asked.startsWith("source:") ? buildTag(op, asked.slice(7)) : undefined;
  if (source && !op.rollback_of && !(await hasBuiltImage(source)))
    throw new Error("the image of this release is no longer on the server. Run the deploy again.");
  const image = source ? `${BUILT}:${source}` : asked;
  // A rollback uses the very image of that release, if it is still here.
  const existing = (op.rollback_of && (await imageId(`${KEEP}:r${op.rollback_of}`))) || (await imageId(image));
  if (!existing && op.rollback_of && !image.includes("@"))
    throw new Error(`the image of release ${op.rollback_of} is no longer on the server. Deploy that version again`);
  const login = !existing && registry ? registryAuth(registry.prefix, registry.config) : undefined;
  const id =
    existing ||
    (await downloadImage(image, login?.header).catch((e: Error) => {
      if (!login) throw e;
      // A registry controls the text and may echo parts of the login.
      log("Registry pull failed:", masked(e.message, login.secrets));
      throw new Error(`Cannot pull the image. ${pullReason(e.message, image)}`);
    }));
  await docker("POST", `/images/${id}/tag?repo=${KEEP}&tag=r${op.id}`);
  // Our tag is now the only name of what we downloaded, so the image goes away with it.
  if (!existing) await docker("DELETE", `/images/${image}`, undefined, [404, 409]);
  await flush(DOCKER_ROOT);
}

export const forgetImage = (op: Op) => docker("DELETE", `/images/${KEEP}:r${op.id}`, undefined, [404, 409]);

// ---------------------------------------------------------------- containers

export const labelsOf = (op: Op) => ({
  "avps.op": String(op.id),
  "avps.app": op.app,
  ...(op.run && { "avps.run": String(op.run) }),
});

export const inspect = async (op: Op) => {
  const r = await docker("GET", `/containers/${containerOf(op)}/json`, undefined, [404]);
  const labels = r.body?.Config?.Labels;
  if (labels && Object.entries(labelsOf(op)).every(([k, v]) => labels[k] === v)) return r.body;
};

export const isRunning = async (op: Op) => (await inspect(op))?.State.Running === true;

/**
 * Ends a container that Docker has forgotten. When Docker is killed while it starts a container, it says afterwards that this
 * one does not run, and neither a stop nor a removal ends it. So ask Linux. Only call this for a container that must not run.
 * Answers whether there was one.
 */
export async function endForgotten(id: string) {
  let ended = false;
  const c = await docker("GET", `/containers/${id}/json`, undefined, [404]);
  if (c.status === 404 || c.body.State.Running) return ended;
  for (const group of [`/sys/fs/cgroup/system.slice/docker-${c.body.Id}.scope`, `/sys/fs/cgroup/docker/${c.body.Id}`]) {
    const runs = () => {
      try {
        return readFileSync(`${group}/cgroup.events`, "utf8").includes("populated 1");
      } catch {
        return false;
      }
    };

    for (let i = 0; runs(); i++) {
      ended = true;
      if (i === 0) log(`Docker had forgotten that ${c.body.Name.slice(1)} runs. Ending it.`);
      if (i === 100)
        throw new Error(`${c.body.Name.slice(1)} still runs, but Docker does not know it. Restart the server`);
      try {
        writeFileSync(`${group}/cgroup.kill`, "1");
      } catch {
        /* it just ended */
      }
      await Bun.sleep(100);
    }
  }
  return ended;
}

/** Gone, not merely stopped: a start request that is still in flight can no longer succeed. */
export async function removeContainer(op: Op) {
  for (let i = 0; i < 50; i++) {
    const c = await inspect(op);
    if (!c) return void (await flush(DOCKER_ROOT));
    await endForgotten(c.Id);
    await docker("DELETE", `/containers/${c.Id}?force=true${op.run ? "&v=true" : ""}`, undefined, [404, 409]);
    if (!(await inspect(op))) return void (await flush(DOCKER_ROOT));
    await Bun.sleep(100);
  }
  throw new Error(`${containerOf(op)} cannot be removed`);
}

/** hostd runs on the Linux host and can reach the app's own bridge without publishing a port. */
export async function privateIp(op: Op): Promise<string> {
  const ip = (await inspect(op))?.NetworkSettings.Networks[networkOf(op)]?.IPAddress;
  if (!ip) throw new Error("the container has no address on its private network");
  return ip;
}

/**
 * Networks that an app joins next to its own. A feature adds a function here; it says which networks a release needs, with
 * the names that the app has in them, and makes sure that they exist. It runs again before a stopped container starts.
 */
export const joins: ((op: Op) => Promise<{ network: string; aliases?: string[]; id?: string }[]>)[] = [
  sharedNetworks,
  externalNetworks,
];

const joinedBy = async (op: Op) => (await Promise.all(joins.map((j) => j(op)))).flat();

async function hasNetworks(op: Op, endpoints: Record<string, { NetworkID: string }>) {
  // Prune may have replaced just one bridge. The saved ID is stale even when the name exists again.
  if (endpoints[networkOf(op)]?.NetworkID !== (await ensureNetwork(op))) return false;
  for (const { network } of await joinedBy(op)) {
    const r = await docker("GET", `/networks/${network}`, undefined, [404]);
    if (r.status === 404 || endpoints[network]?.NetworkID !== r.body.Id) return false;
  }
  return true;
}

export async function createContainer(op: Op) {
  const spec = specOf(op);
  if (op.secrets === null) throw new Refused(409, "the settings of this release are no longer kept");
  const limits = await limitsOf(spec); // refuses before the old container is gone
  await removeContainer(op);
  await assertVolumes(volumeOwner(op));
  await ensureNetwork(op);
  const joined = await joinedBy(op);
  const databases = databaseBindings(op, spec);
  const env = { ...spec.env, ...(JSON.parse(op.secrets) as Record<string, string>), ...databases.env };
  await docker("POST", `/containers/create?name=${containerOf(op)}`, {
    Image: `${KEEP}:r${op.id}`,
    Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    Labels: labelsOf(op),
    Cmd: spec.command,
    ...(op.run && { Healthcheck: { Test: ["NONE"] } }),
    ExposedPorts: spec.port ? { [`${spec.port}/tcp`]: {} } : undefined,
    NetworkingConfig: {
      EndpointsConfig: {
        [networkOf(op)]: {},
        ...Object.fromEntries(joined.map((n) => [n.network, { NetworkID: n.id, Aliases: n.aliases ?? [] }])),
      },
    },
    HostConfig: {
      Init: true, // passes on the stop signal, which a program that runs as process 1 ignores unless it handles it
      RestartPolicy: { Name: "no" }, // only the winner restarts by itself, after the commit
      PortBindings: spec.domain
        ? { [`${spec.port}/tcp`]: [{ HostIp: "127.0.0.1", HostPort: String(op.port) }] }
        : undefined,
      NetworkMode: networkOf(op),
      Mounts: [...mountsOf(op), ...databases.mounts],
      SecurityOpt: ["no-new-privileges"],
      ...security(spec),
      PidsLimit: 4096, // a program that keeps starting programs cannot take the server down
      ...limits,
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
    },
  }).catch((e) => containerError(op, e));
  if (op.run) {
    await assertVolumes(volumeOwner(op));
    for (const { name } of spec.volumes)
      db.query("UPDATE volumes SET copied=1 WHERE app=? AND name=?").run(volumeOwner(op), name);
  }
  await flush(DOCKER_ROOT);
}

const setRestart = async (op: Op, name: "no" | "always") => {
  await docker("POST", `/containers/${containerOf(op)}/update`, { RestartPolicy: { Name: name } });
  await flush(DOCKER_ROOT);
};

function containerError(op: Op, e: Error): never {
  const values: string[] = Object.values(JSON.parse(op.secrets ?? "{}"));
  for (const { row } of databasesOf(op, specOf(op))) values.push(row.password);
  const reason = masked(e.message, values);
  log(`Docker refused release ${op.id}:`, reason);
  // Usually the owner's bridge is the full one: ours have room for thousands. Any other error can pass, so those are tried again.
  if (specOf(op).externalNetworks?.length && /\bno available (IPv[46] )?addresses\b/i.test(e.message))
    throw new NoExternalNetwork(409, reason);
  throw new Error(reason);
}

function start(op: Op, action: "start" | "restart?t=10") {
  return docker("POST", `/containers/${containerOf(op)}/${action}`, undefined, [304]).catch((e) =>
    containerError(op, e),
  );
}

export const restartContainer = (op: Op) => start(op, "restart?t=10");

export const startContainer = (op: Op) => start(op, "start");

/** Stopped for good: a restart of Docker or of the machine does not bring it back. */
export async function stopForGood(op: Op) {
  if (!(await inspect(op))) return;
  await setRestart(op, "no");
  await docker("POST", `/containers/${containerOf(op)}/stop?t=10`, undefined, [304]);
  await endForgotten(containerOf(op));
  if (await isRunning(op)) throw new Error("the old version did not stop");
}

/** Brings a committed version up, whatever state the machine is in. */
export async function ensureRunning(op: Op) {
  let c = await inspect(op);
  // `docker network prune` removes the network of an app that is stopped, and a container cannot start without its own.
  if (!c || (!c.State.Running && !(await hasNetworks(op, c.NetworkSettings.Networks)))) {
    await createContainer(op);
    c = await inspect(op);
  }
  if (!c.State.Running) await startContainer(op);
  // Not "unless-stopped": if dockerd crashes, Docker 29 leaves those containers down. "always" is safe because the old
  // version is set to "no" before it is stopped.
  if (c.HostConfig.RestartPolicy.Name !== "always") await setRestart(op, "always");
  // Docker may restart during the name change. The winner must already be set to come back on its own.
  if (await publishNames(op)) return;
  // Docker changes no network of a container that keeps crashing. A new one has the name from the start.
  await createContainer(op);
  await startContainer(op);
  await setRestart(op, "always");
  forgetAddresses(op);
}

export const ourContainers = async () =>
  (
    (await docker("GET", `/containers/json?all=true&filters=${encodeURIComponent('{"label":["avps.op"]}')}`)).body as {
      Labels: Record<string, string>;
    }[]
  )
    .filter((c) => !c.Labels["avps.run"])
    .map((c) => Number(c.Labels["avps.op"]));
