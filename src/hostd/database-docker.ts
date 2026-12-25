import { db, type Op } from "./db.ts";
import { databasesOf, dockerName, networkName, openedBy, volumeName, type Row } from "./database-state.ts";
import { docker, DOCKER_ROOT, downloadImage, endForgotten, imageId, specOf } from "./docker.ts";
import type { Engine, Initialize, Service } from "./engines/engine.ts";
import { previous } from "./engines/versions.ts";
import { configure } from "./engines/index.ts";
import { step } from "./failpoints.ts";
import { createBridge } from "./networks.ts";
import { flush, log, Refused, sh } from "./util.ts";

const labels = (r: Row) => ({
  "avps.database": r.id,
  "avps.stack": r.stack,
  "avps.stage": r.stage,
  "avps.name": r.name,
});

const hash = (x: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(x)).digest("hex");

// Keep recognizing existing Docker labels after the numeric settings migration.
function revision(r: Row) {
  const spec = JSON.parse(r.spec);
  const old = previous[spec.engine as keyof typeof previous];
  if (old && r.image === old.image && spec.version === old.version) spec.version = old.number;
  return hash([JSON.stringify(spec), r.image]);
}

/** What this hostd would give the container, such as its command. Another one alone waits for a deploy, like a new image. */
const setup = (s: Service) => hash({ ...s, tag: undefined });

const holder = (r: Row) => `${dockerName(r)}-pin`;

const initializer = (r: Row) => `${dockerName(r)}-init`;

/** The container that is being replaced. Docker's prune deletes a volume that no container has, so one always has it. */
const retired = (r: Row) => `${dockerName(r)}-old`;

async function ours(row: Row, kind: "containers" | "networks" | "volumes", name: string) {
  const { status, body } = await docker(
    "GET",
    `/${kind}/${name}${kind === "containers" ? "/json" : ""}`,
    undefined,
    [404],
  );
  if (status === 404) return;
  const found = kind === "containers" ? body.Config.Labels : body.Labels;
  if (!Object.entries(labels(row)).every(([k, v]) => found?.[k] === v))
    throw new Refused(409, `${name} belongs to somebody else. Nothing of theirs was changed`);
  return body;
}

const container = (row: Row, name = dockerName(row)) => ours(row, "containers", name);

const network = (row: Row) => ours(row, "networks", networkName(row));

async function volume(row: Row) {
  const v = await ours(row, "volumes", volumeName(row));
  if (
    v &&
    (v.Driver !== "local" ||
      v.Mountpoint !== `${DOCKER_ROOT}/volumes/${volumeName(row)}/_data` ||
      Object.keys(v.Options ?? {}).length)
  )
    throw new Refused(409, `the volume for ${row.name} is not a local volume managed by hostd`);
  return v;
}

export async function directory(row: Row): Promise<string> {
  const v = await volume(row);
  if (!v)
    throw new Refused(
      409,
      `the volume of database ${row.name} is missing (${volumeName(row)}). Restore it before deploying. Refusing to start an empty database`,
    );
  return v.Mountpoint;
}

async function ensureVolume(row: Row, plan: Engine) {
  if (!row.volume_ready) {
    if (!(await volume(row))) await docker("POST", "/volumes/create", { Name: volumeName(row), Labels: labels(row) });
    await directory(row);
    await pin(row, plan);
    await flush(DOCKER_ROOT);
    db.query("UPDATE databases SET volume_ready=1 WHERE id=?").run(row.id);
  }
  return directory(row);
}

async function ensureNetwork(row: Row) {
  if (!(await network(row))) {
    await createBridge(networkName(row), true, labels(row));
    await flush(DOCKER_ROOT);
  }
  const n = await network(row);
  if (!n?.Internal) throw new Refused(409, `the network for ${row.name} is not private`);
  return n.Id as string;
}

async function create(row: Row, service: Service, init?: string[], asRoot = false) {
  const name = init ? initializer(row) : dockerName(row);
  const [entry, ...args] = init ?? service.command;
  await directory(row); // Docker would silently create a missing volume.
  await docker("POST", `/containers/create?name=${name}`, {
    Image: row.image,
    User: asRoot ? "root" : service.user,
    Entrypoint: [entry],
    Cmd: args,
    Env: service.env,
    Labels: { ...labels(row), "avps.revision": revision(row), "avps.setup": setup(service) },
    StopSignal: service.stopSignal,
    StopTimeout: 60,
    HostConfig: {
      NetworkMode: init ? "none" : networkName(row),
      Mounts: [{ Type: "volume", Source: volumeName(row), Target: service.mount, VolumeOptions: { NoCopy: true } }],
      Memory: service.memory,
      MemorySwap: service.memory,
      ShmSize: service.sharedMemory,
      PidsLimit: 256,
      SecurityOpt: ["no-new-privileges"],
      CapDrop: ["NET_RAW"],
      RestartPolicy: { Name: init ? "no" : "always" },
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } },
    },
  });
  await flush(DOCKER_ROOT);
  const c = await container(row, name);
  await directory(row);
  return c.Id as string;
}

async function ensureImage(image: string) {
  if (await imageId(image)) return;
  try {
    await downloadImage(image);
  } catch {
    throw new Refused(
      409,
      `The download of ${image} failed. Check Docker Hub access and free space, then redeploy the same version`,
    );
  }
}

/** A stopped container alone survives volume prune, but system prune removes it first. */
async function pin(row: Row, { holdVolume, service }: Engine) {
  if (!holdVolume || !service) return;
  await step("db-pin", async () => {
    const name = holder(row);
    let c = await container(row, name);
    if (!c) {
      await directory(row);
      const image = openedBy(row)?.image ?? row.image!; // which is here, unlike that of a change that still waits
      await ensureImage(image);
      const [entry, ...args] = holdVolume;
      await docker("POST", `/containers/create?name=${name}`, {
        Image: image,
        User: service.user,
        Entrypoint: [entry],
        Cmd: args,
        Labels: labels(row),
        StopSignal: "SIGKILL", // it ignores others, and there is nothing to save
        HostConfig: {
          NetworkMode: "none",
          RestartPolicy: { Name: "always" },
          CapDrop: ["ALL"],
          ReadonlyRootfs: true,
          Mounts: [
            {
              Type: "volume",
              Source: volumeName(row),
              Target: service.mount,
              ReadOnly: true,
              VolumeOptions: { NoCopy: true },
            },
          ],
        },
      });
      c = await container(row, name);
      await directory(row);
    }
    if (!c.State.Running) {
      await docker("POST", `/containers/${c.Id}/start`, undefined, [304]);
      await flush(DOCKER_ROOT);
    }
  });
}

async function unpin(row: Row, plan: Engine) {
  if (!plan.holdVolume) return;
  await step("db-unpin", async () => {
    const c = await container(row, holder(row));
    if (c) {
      await endForgotten(c.Id);
      await docker("DELETE", `/containers/${c.Id}?force=true`, undefined, [404]);
      await flush(DOCKER_ROOT);
    }
  });
}

/** Disable automatic restarts durably before stopping. Keep a stopped container to pin the volume even during prune -a. */
async function stop(row: Row, remove: boolean, name = dockerName(row)) {
  const c = await container(row, name);
  if (!c) return;
  if (c.HostConfig.RestartPolicy.Name !== "no") {
    await docker("POST", `/containers/${c.Id}/update`, { RestartPolicy: { Name: "no" } });
    await flush(DOCKER_ROOT);
    await step("db-stopping", () => {});
  }
  await docker("POST", `/containers/${c.Id}/stop?t=60`, undefined, [304, 404]);
  // Docker cannot tell how one that it forgot has ended. Without the container, `settle` does not take its word for it.
  const forgotten = await endForgotten(c.Id);
  if (remove || forgotten) await docker("DELETE", `/containers/${c.Id}`, undefined, [404]);
  await flush(DOCKER_ROOT);
}

async function isolated(row: Row, service?: Service): Promise<Initialize> {
  await stop(row, true, initializer(row));
  return async (command, setup, asRoot) => {
    if (!service) throw new Error("this database has no initializer image");
    const id = await create(row, service, command, asRoot);
    await docker("POST", `/containers/${id}/start`, undefined, [304]);
    if (setup) {
      try {
        await setup(id);
      } finally {
        await stop(row, false, initializer(row));
      }
    }
    const { body } = await docker("POST", `/containers/${id}/wait`);
    await stop(row, true, initializer(row));
    if (body.StatusCode !== 0)
      throw new Refused(409, `could not initialize ${row.name}. Check free space and try again`);
  };
}

/** From here the new image may write, so there is no way back to an older one. Not if another version was asked for meanwhile. */
function open(row: Row) {
  const now = JSON.stringify({ spec: row.spec, image: row.image });
  if (row.opened === now) return;
  row.opened = now;
  if (
    !db
      .query("UPDATE databases SET opened=? WHERE id=? AND image=? AND state='active'")
      .run(row.opened, row.id, row.image).changes
  )
    throw new Refused(409, `the settings of ${row.name} changed meanwhile`);
}

/**
 * A new version gets files that were closed properly. After a crash, a power loss or a stop that took too long, the old
 * version first repairs them, without a network.
 */
async function settle(row: Row, plan: Engine) {
  const old = openedBy(row);
  if (!old || old.image === row.image) return;
  const last = await container(row, retired(row));
  if (last?.Config.Image === old.image && last.State.Status === "exited" && last.State.ExitCode === 0) return;
  log(
    `database ${row.stack}/${row.stage}/${row.name}: ${old.version} did not stop cleanly. Starting it once more before the change`,
  );
  const before = { ...row, ...old };
  try {
    const { service, started } = configure(JSON.parse(old.spec), old);
    await ensureImage(old.image);
    const run = await isolated(before, service);
    await step("db-repair", () => run(service!.command, (id) => started!(id, true)));
    await flush(DOCKER_ROOT);
  } catch (e) {
    if (plan.needsCleanStop?.(old.version))
      throw new Refused(
        409,
        `${row.name} must be stopped cleanly on ${old.version} first, and that failed: ${e instanceof Refused ? e.message : "Docker did not run it"}`,
      );
    log(
      `database ${row.name}: ${old.version} did not start. Going on, because the new version can repair the files itself`,
    );
  }
}

async function start(row: Row, plan: Engine, networkId: string, deploying: boolean) {
  const service = plan.service!;
  let c = await container(row);
  const endpoint = c?.NetworkSettings.Networks[networkName(row)];
  if (
    c &&
    (c.Config.Labels["avps.revision"] !== revision(row) ||
      (deploying && c.Config.Labels["avps.setup"] !== setup(service)) ||
      !endpoint ||
      (endpoint.NetworkID && endpoint.NetworkID !== networkId) ||
      c.HostConfig.RestartPolicy.Name !== "always")
  ) {
    await pin(row, plan);
    await step("db-replace", async () => {
      await stop(row, true, retired(row)); // from an earlier attempt; the current one has the volume too
      await stop(row, false);
      await docker("POST", `/containers/${c.Id}/rename?name=${retired(row)}`, undefined, [404]);
      await flush(DOCKER_ROOT);
    });
    c = undefined;
  }
  if (!c) {
    await step("db-settle", () => settle(row, plan));
    // A repair can outlive the hostd that started it, and the request too. Never start a server next to it.
    await stop(row, true, initializer(row));
    open(row);
  }
  if (!c && row.initialized && plan.upgrade)
    await step("db-upgrade", async () => {
      await plan.upgrade!(await directory(row), await isolated(row, service));
    });
  const id = c?.Id ?? (await step("db-create", () => create(row, service)));
  await step("db-retire", () => stop(row, true, retired(row)));
  if (!c?.State.Running)
    await step("db-start", async () => {
      await directory(row);
      await docker("POST", `/containers/${id}/start`, undefined, [304]);
      await flush(DOCKER_ROOT);
    });
  return id as string;
}

/** With `serving` also while a change is waiting, for example for a download: the apps can use what still runs. */
export async function isCurrent(row: Row, serving = false) {
  const plan = configure(JSON.parse(row.spec), row);
  if (row.volume_ready) {
    const path = await directory(row);
    if (row.initialized) plan.check(path);
  }
  if (!row.initialized || row.state !== "active") return false;
  if (!row.image) return true;
  const c = await container(row);
  // Docker calls a container "running" while it keeps crashing.
  const wanted =
    c?.Config.Labels["avps.revision"] === revision(row) || (serving && c?.Config.Image === openedBy(row)?.image);
  if (!c?.State.Running || c.State.Restarting || !wanted || !(await network(row))?.Internal) return false;
  try {
    await plan.verify?.(c.Id, row.password);
  } catch (e) {
    if (e instanceof Refused) throw e;
    return false; // it does not answer, which a deploy may repair
  }
  return true;
}

/** Whether a deploy with the same settings would still change the container, because hostd has better ones now. */
export async function hasOldSetup(row: Row) {
  const { service } = configure(JSON.parse(row.spec), row);
  return !!service && (await container(row))?.Config.Labels["avps.setup"] !== setup(service);
}

/**
 * Data that hostd does not know, which happens after going back to an older copy of its own database. Never start an empty
 * database next to it.
 */
export async function assertNoLostData({ stack, stage, name }: Pick<Row, "stack" | "stage" | "name">) {
  const filters = JSON.stringify({
    label: [`avps.stack=${stack}`, `avps.stage=${stage}`, `avps.name=${name}`, "avps.database"],
  });
  const { body } = await docker("GET", `/volumes?filters=${encodeURIComponent(filters)}`);
  const lost = (body.Volumes ?? [])
    .map((v: { Name: string }) => v.Name)
    .filter((v: string) => !db.query("SELECT 1 FROM databases WHERE ? = 'avps-db-' || id || '-data'").get(v));
  if (lost.length)
    throw new Refused(
      409,
      `the server still has data of a database ${name} in this stack and stage, in the Docker volume ${lost.join(", ")}, but hostd does not know it. Was an older copy of hostd.sqlite restored? Restore the newest one. If you do not need that data, remove its container and that volume first`,
    );
}

/** Repeat the recorded intent. On recovery use the recorded pin, even if a newer hostd offers another one. */
export async function reconcile(row: Row, deploying: boolean) {
  const plan = configure(JSON.parse(row.spec), row);
  if (row.state !== "active") {
    const erase = row.state === "deleting";
    if (!erase) {
      // A foreign volume needs no pin. If Docker cannot tell us, leave the server running.
      const ownedVolume = await volume(row).catch((e) => {
        if (!(e instanceof Refused)) throw e;
      });
      if (ownedVolume) await pin(row, plan);
    }
    await step("db-stop", async () => {
      await stop(row, true, initializer(row));
      await stop(row, erase);
      // Between two containers the old one can be the only one that has the volume.
      if (erase || (await container(row))) await stop(row, true, retired(row));
    });
    if (erase) {
      await unpin(row, plan);
      await step("db-drop-network", async () => {
        const n = await network(row);
        if (n) await docker("DELETE", `/networks/${n.Id}`, undefined, [404]);
        await flush(DOCKER_ROOT);
      });
      await step("db-drop-volume", async () => {
        if (await volume(row)) await docker("DELETE", `/volumes/${volumeName(row)}`, undefined, [404]);
        await flush(DOCKER_ROOT);
      });
    }
    return;
  }

  const service = plan.service;
  if (row.image) await step("db-image", () => ensureImage(row.image!));
  // That can take minutes. Do not restart anything for a change that was cancelled meanwhile.
  if (
    !db
      .query("SELECT 1 FROM databases WHERE id=? AND spec=? AND image IS ? AND state='active'")
      .get(row.id, row.spec, row.image)
  )
    throw new Refused(409, `the settings of ${row.name} changed meanwhile`);
  if (row.image && !row.opened) open(row);
  const path = await step("db-volume", () => ensureVolume(row, plan));
  if (!row.initialized && plan.prepare)
    await step("db-prepare", async () => {
      if (row.volume_ready) await pin(row, plan);
      await plan.prepare!(path, await isolated(row, service), row.password);
    });
  plan.check(path);
  if (service) {
    const networkId = await step("db-network", () => ensureNetwork(row));
    const id = await start(row, plan, networkId, deploying);
    await step("db-ready", async () => {
      await plan.ready?.(id, row.password, !row.initialized);
      await plan.verify?.(id, row.password);
    });
    await unpin(row, plan);
  }
  if (!row.initialized)
    await step("db-initialized", async () => {
      await flush(path);
      db.query("UPDATE databases SET initialized=1 WHERE id=?").run(row.id);
    });
}

const bound = (op: Op) => [...new Map(databasesOf(op, specOf(op)).map(({ row }) => [row.id, row])).values()];

/** Before anything of a release is stopped. */
export async function assertDatabasesReady(op: Op) {
  for (const row of bound(op))
    if (!(await isCurrent(row, true))) throw new Refused(409, `database ${row.name} is not ready. Deploy it first`);
}

/** Without a word about the database itself: an app that comes back must not wait for one that is broken. */
export async function joinDatabases(op: Op) {
  const rows = bound(op).filter((row) => row.image);
  for (const row of rows) await ensureNetwork(row);
  return rows.map((row) => ({ network: networkName(row) }));
}

export async function size(row: Row) {
  const path = await directory(row);
  return Number((await sh("du", "-sk", path)).split(/\s/)[0]) * 1024;
}
