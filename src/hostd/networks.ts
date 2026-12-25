import type { AppRef, ContainerSpec } from "../protocol.ts";
import { currentOf, db, digest, getOp, type Op } from "./db.ts";
import { containerOf, docker, DOCKER_ROOT, inspect, restartContainer, specOf } from "./docker.ts";
import { step } from "./failpoints.ts";
import { flush, lock, log, Refused } from "./util.ts";

const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const alias = (app: string) => app.split("/").at(-1)!.toLowerCase();

export function assertNetworks({ networks }: ContainerSpec) {
  if (networks === undefined) return;
  if (!Array.isArray(networks) || networks.length > 16 || networks.some((n) => typeof n !== "string" || !label.test(n)))
    throw new Refused(
      400,
      "use at most 16 networks with names of 1 to 63 lower-case letters, digits and interior hyphens",
    );
  if (new Set(networks).size !== networks.length) throw new Refused(400, "list each network only once");
}

// The same rows that keep the image and secrets also reserve the name, including during a release.
const users = (stack: string, stage: string, network: string) =>
  db
    .query(
      `SELECT ops.id, ops.name FROM ops, json_each(ops.spec, '$.networks') AS n
            WHERE ops.stack=? AND ops.stage=? AND ops.kind IN ('release','job') AND ops.secrets IS NOT NULL AND n.value=?`,
    )
    .all(stack, stage, network) as { id: number; name: string }[];

export function assertNamesFree({ stack, stage, app }: AppRef, { networks }: ContainerSpec) {
  if (!networks?.length) return;
  const name = alias(app);
  // Docker also registers the container name and short ID. Numeric addresses bypass DNS altogether.
  if (!label.test(name) || /^(localhost|avps-.*|[0-9]+|0x[0-9a-f]+|[0-9a-f]{12})$/.test(name))
    throw new Refused(
      400,
      "an app on a shared network needs a DNS name such as api, distinct from localhost, addresses and Docker's own names",
    );
  for (const n of networks) {
    const other = users(stack, stage, n).find((o) => o.name !== app && alias(o.name) === name);
    if (other)
      throw new Refused(
        409,
        `${other.name} already reserves "${name}" in network "${n}" for a live or kept release. Use another app name or network.`,
      );
  }
}

interface Bridge {
  network: string;
  owner: string;
  shared: boolean;
}

function own(op: Op): Bridge {
  const name = containerOf(op).replace(/-r\d+(-j\d+)?$/, "");
  const owner = op.kind === "job" ? `job:${op.app}` : op.app;
  const hash = new Bun.CryptoHasher("sha256").update(owner).digest("hex").slice(0, 8);
  return { network: `${name}-${hash}`, owner, shared: false };
}

export const networkOf = (op: Op) => own(op).network;

function shared(op: Op, name: string): Bridge {
  const owner = [op.stack, op.stage, name].map(encodeURIComponent).join("/");
  return { network: `avps-shared-${name}-${digest(owner).slice(0, 16)}`, owner, shared: true };
}

const key = (b: Bridge) => (b.shared ? "avps.network" : "avps.app");

async function lookup(b: Bridge, dropping = false): Promise<string | undefined> {
  const { status, body } = await docker("GET", `/networks/${b.network}`, undefined, [404]);
  if (status === 404) return;
  if (
    body.Name === b.network &&
    body.Labels?.[key(b)] === b.owner &&
    body.Driver === "bridge" &&
    body.Internal === b.shared
  )
    return body.Id;
  if (!dropping)
    throw new Error(
      `network ${b.network} exists but does not belong to this deployment. Check its owner before trying again.`,
    );
}

/** Creates a network, or finds that somebody just did. Check afterwards whose it is. */
export async function createBridge(name: string, internal: boolean, labels: Record<string, string>) {
  // Since Docker 29 we can ask for small subnets while Docker still chooses non-overlapping addresses. An owner who set
  // address pools in daemon.json also chose their sizes.
  const { body: info } = await docker("GET", "/info");
  const small = parseInt(info.ServerVersion) >= 29 && !info.DefaultAddressPools?.length;
  const { status, body } = await docker(
    "POST",
    "/networks/create",
    {
      Name: name,
      Driver: "bridge",
      Internal: internal,
      Labels: labels,
      ...(small && { IPAM: { Config: [{ Subnet: "0.0.0.0/24" }] } }),
    },
    [400, 409, 500],
  );
  if (status < 400 || status === 409) return;
  if (/fully subnetted|non-overlapping/i.test(body.message))
    throw new Refused(
      409,
      "Docker has no free address range for another network. Check unused networks and address pools, or upgrade to Docker 29 for smaller networks.",
    );
  throw new Error(`Docker could not create network ${name}: ${body.message}`);
}

async function ensure(b: Bridge) {
  const id = await lookup(b);
  if (id) return id;
  await createBridge(b.network, b.shared, { [key(b)]: b.owner });
  const created = await lookup(b);
  if (!created) throw new Error(`Docker did not create network ${b.network}`);
  return created;
}

async function drop(b: Bridge) {
  const id = await lookup(b, true);
  // Somebody may have put a container of their own in it. Then it stays.
  if (id) await docker("DELETE", `/networks/${id}`, undefined, [403, 404, 409]);
}

export const dropNetwork = (op: Op) => drop(own(op));

export const ensureNetwork = (op: Op) => ensure(own(op));

// An app can be joining the network just as another one drops its last reference.
const serial = lock();

export async function sharedNetworks(op: Op) {
  const networks = specOf(op).networks ?? [];
  if (!networks.length) return [];
  return serial(async () => {
    const result = [];
    for (const name of networks) {
      const bridge = shared(op, name);
      await ensure(bridge);
      // A candidate can call its peers during startup, but they must not resolve its name until commit.
      result.push({
        network: bridge.network,
        aliases: op.run || currentOf(op.app)?.id === op.id ? [alias(op.name)] : [],
      });
    }
    return result;
  });
}

/** Reserve address space before pulling an image, making volumes or stopping the old version. */
export async function prepareNetworks(op: Op) {
  await externalNetworks(op);
  await ensureNetwork(op);
  await sharedNetworks(op);
}

/** Only the owner can put this right, so nothing that must finish may wait for it. */
export class NoExternalNetwork extends Refused {}

/** Only look up the owner's bridges. Docker also accepts short IDs, so check the exact name. */
export async function externalNetworks(op: Op) {
  return Promise.all(
    (specOf(op).externalNetworks ?? []).map(async (network) => {
      const { status, body } = await docker("GET", `/networks/${network}`, undefined, [404]);
      if (status === 404 || body.Name !== network)
        throw new NoExternalNetwork(409, `The granted external network ${network} is missing. Create it first.`);
      if (body.Driver !== "bridge" || Object.keys(body.Labels ?? {}).some((key) => key.startsWith("avps.")))
        throw new NoExternalNetwork(
          409,
          `The granted external network ${network} must be an existing Docker bridge outside hostd.`,
        );
      return { network, id: body.Id as string };
    }),
  );
}

/** A bridge can disappear while the app stays up, if somebody disconnected its endpoints first. */
export async function repairBridges(op: Op, start: () => Promise<void>) {
  const c = await inspect(op);
  if (!c?.State.Running) {
    await externalNetworks(op);
    return step("repair-external", start);
  }
  const endpoints = c.NetworkSettings.Networks;
  if (specOf(op).externalNetworks!.every((name) => endpoints[name])) return;
  for (const { id, network } of await externalNetworks(op)) {
    if (endpoints[network]) continue;
    await step("repair-external", async () => {
      await docker("POST", `/networks/${id}/connect`, { Container: c.Id, EndpointConfig: { Aliases: [] } });
      await flush(DOCKER_ROOT);
    });
  }
}

export async function forgetNetworks(op: Op, forget: () => void) {
  const names = specOf(op).networks;
  if (!names?.length) return forget();
  await step("forget-networks", () =>
    serial(async () => {
      for (const name of names) {
        const refs = users(op.stack, op.stage, name);
        if (refs.every((r) => r.id === op.id)) await drop(shared(op, name));
      }
      await flush(DOCKER_ROOT);
      forget(); // release the claim before another removal can count references
    }),
  );
}

export const forgetAddresses = (op: Op) => void db.query("UPDATE ops SET addresses=NULL WHERE id=?").run(op.id);

/**
 * Docker has no in-place change of aliases: the container leaves the network and joins it again, perhaps with another address.
 * What the app connected at startup would then hang without an error, so it starts again. Its addresses are saved first, so
 * a crash in between does not forget that. Answers false if Docker cannot do it, as while the app keeps crashing.
 */
export async function publishNames(op: Op): Promise<boolean> {
  const names = specOf(op).networks;
  if (!names?.length) return true;
  if (currentOf(op.app)?.id !== op.id) throw new Error("only the live release can publish its network name");
  const bridges = [];
  for (const name of names) {
    const bridge = shared(op, name);
    bridges.push({ network: bridge.network, id: await ensure(bridge) });
  }
  const c = await inspect(op);
  if (!c) return false;
  const endpoints = c.NetworkSettings.Networks;
  const dns = alias(op.name);
  const unnamed = bridges.filter(
    ({ network, id }) => endpoints[network]?.NetworkID !== id || !endpoints[network].Aliases?.includes(dns),
  );
  const saved = getOp(op.id).addresses;
  if (!unnamed.length && !saved) return true;
  if (c.State.Restarting) return false;
  const before: Record<string, string> = saved
    ? JSON.parse(saved)
    : Object.fromEntries(unnamed.map(({ network }) => [network, endpoints[network]?.IPAddress ?? ""]));
  if (!saved) db.query("UPDATE ops SET addresses=? WHERE id=?").run(JSON.stringify(before), op.id);
  try {
    for (const { network, id } of unnamed) {
      if (endpoints[network])
        await step("disconnect-network", () => docker("POST", `/networks/${id}/disconnect`, { Container: c.Id }));
      await step("publish-network", async () => {
        await docker("POST", `/networks/${id}/connect`, { Container: c.Id, EndpointConfig: { Aliases: [dns] } });
        await flush(DOCKER_ROOT);
      });
    }
    const now = (await inspect(op))?.NetworkSettings.Networks;
    if (Object.entries(before).some(([network, ip]) => !ip || now?.[network]?.IPAddress !== ip))
      await step("restart-app", () => restartContainer(op));
  } catch (e) {
    log(`${op.app} gets a new container, because its network name could not be set: ${(e as Error).message}`);
    return false;
  }
  forgetAddresses(op);
  return true;
}
