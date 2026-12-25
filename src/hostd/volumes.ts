// Volumes and the snapshots that undo a failed release. A snapshot is taken while nothing uses the volume.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { ROOT, SNAPSHOTS } from "./config.ts";
import { db, setPhase, type Op } from "./db.ts";
import { docker, specOf } from "./docker.ts";
import { flush, sh } from "./util.ts";

interface Row {
  docker_name: string;
  app: string;
  name: string;
  state: "creating" | "ready";
  created_by: number;
  copied: number;
}

export const volumeOwner = (op: Op) => (op.kind === "job" ? `job:${op.app}` : op.app);

const rows = (app: string) => db.query("SELECT * FROM volumes WHERE app=? ORDER BY name").all(app) as Row[];

export const volumesOf = (app: string) => new Map(rows(app).map((v) => [v.name, v.docker_name]));

const exists = async (name: string) => (await docker("GET", `/volumes/${name}`, undefined, [404])).status === 200;

const mountpoint = async (name: string) => (await docker("GET", `/volumes/${name}`)).body.Mountpoint as string;

// Between two runs nothing uses the volume of a job, so `docker volume prune -a` removes it. Its data is in a folder of ours.
const JOB_DATA = `${ROOT}/job-data`;

const ofJob = (v: Row) => v.app.startsWith("job:"); // an app never has a colon: see idOf

const device = (v: Row) => `${JOB_DATA}/${v.docker_name}`;

const options = (v: Row) => ({ type: "none", o: "bind", device: device(v) });

const labels = (v: Row) => ({ "avps.app": v.app, "avps.volume": v.name });

async function jobVolume(v: Row) {
  if (!lstatSync(device(v), { throwIfNoEntry: false })?.isDirectory())
    throw new Error(
      `the data of job volume "${v.name}" is missing. Put it back in ${device(v)} before starting the job`,
    );
  if (!(await exists(v.docker_name)))
    await docker("POST", "/volumes/create", { Name: v.docker_name, Labels: labels(v), DriverOpts: options(v) });
  const { body } = await docker("GET", `/volumes/${v.docker_name}`);
  if (
    body.Driver !== "local" ||
    !Object.entries(labels(v)).every(([k, value]) => body.Labels?.[k] === value) ||
    !Object.entries(options(v)).every(([k, value]) => body.Options?.[k] === value)
  )
    throw new Error(`volume "${v.name}" no longer belongs to this job`);
}

/** Docker creates a missing volume by itself when a container uses it. That would silently replace lost data by nothing. */
export async function assertVolumes(app: string) {
  for (const v of rows(app)) {
    if (v.state !== "ready") continue;
    if (ofJob(v)) await jobVolume(v);
    else if (!(await exists(v.docker_name)))
      throw new Error(
        `the data of volume "${v.name}" is missing (${v.docker_name}); refusing to start with an empty one`,
      );
  }
}

/**
 * Docker copies what an image has in a folder into an empty volume. That is right for a new volume, which gets its first
 * files and its owner that way. It would be wrong for one that is in use: a version that fails would leave its files behind.
 */
export const mountsOf = (op: Op) => {
  const all = rows(volumeOwner(op));
  return specOf(op).volumes.map(({ name, path }) => {
    const v = all.find((r) => r.name === name)!;
    return {
      Type: "volume",
      Source: v.docker_name,
      Target: path,
      VolumeOptions: !ofJob(v)
        ? { NoCopy: v.created_by !== op.id }
        : { NoCopy: !!v.copied, Labels: labels(v), DriverConfig: { Name: "local", Options: options(v) } },
    };
  });
};

export async function createVolumes(op: Op) {
  const owner = volumeOwner(op);
  await assertVolumes(owner);
  for (const { name } of specOf(op).volumes) {
    let row = rows(owner).find((v) => v.name === name);
    if (row?.state === "ready") continue;
    if (!row) {
      const { n } = db.query("SELECT coalesce(max(rowid),0)+1 AS n FROM volumes").get() as { n: number };
      const readable = `${op.stack}-${op.stage}-${op.name}-${name}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+/, "")
        .slice(0, 80);
      const docker_name = `avps-${readable}-${op.id}-${n}`;
      if (await exists(docker_name)) throw new Error(`a volume called ${docker_name} exists already and is not ours`);
      db.query("INSERT INTO volumes(docker_name,app,name,state,created_by) VALUES (?,?,?,'creating',?)").run(
        docker_name,
        owner,
        name,
        op.id,
      );
      row = rows(owner).find((v) => v.name === name)!;
    }
    if (ofJob(row)) {
      // Only a new volume gets a new folder. Its mode is the one Docker gives: the job may not run as root.
      mkdirSync(JOB_DATA, { recursive: true, mode: 0o700 });
      mkdirSync(device(row), { recursive: true });
      chmodSync(device(row), 0o755);
      await flush(ROOT);
      await jobVolume(row);
    } else await docker("POST", "/volumes/create", { Name: row.docker_name, Labels: labels(row) });
    await flush("/var/lib/docker");
    db.query("UPDATE volumes SET state='ready' WHERE docker_name=?").run(row.docker_name);
  }
}

/** Data from before this release. What the release created itself has nothing to go back to. */
const older = (op: Op) => rows(op.app).filter((v) => v.created_by !== op.id && v.state === "ready");

export const needsSnapshot = (op: Op) => older(op).length > 0;

export async function assertSpace(op: Op) {
  let used = 0;
  for (const v of older(op)) used += Number((await sh("du", "-sk", await mountpoint(v.docker_name))).split(/\s/)[0]);
  const free = Number((await sh("df", "-k", "--output=avail", ROOT)).trim().split("\n")[1]);
  if (used && free < used * 2 + 200_000)
    throw new Error(
      `not enough disk space for a snapshot: ${Math.round(used / 1024)} MB of data, ${Math.round(free / 1024)} MB free`,
    );
}

const folder = (op: Op) => `${SNAPSHOTS}/${Bun.hash(op.app).toString(16)}`;

export async function takeSnapshot(op: Op) {
  const target = `${folder(op)}/${op.id}`;
  rmSync(`${target}.tmp`, { recursive: true, force: true });
  mkdirSync(`${target}.tmp`, { recursive: true, mode: 0o700 });
  for (const v of older(op)) await sh("cp", "-a", await mountpoint(v.docker_name), `${target}.tmp/${v.name}`);
  await flush(ROOT);
  rmSync(target, { recursive: true, force: true });
  renameSync(`${target}.tmp`, target);
  await flush(ROOT);
  setPhase(op, "snapshotted", { snapshot: target }); // recorded only once it is complete on disk
}

export async function restoreSnapshot(op: Op) {
  for (const v of older(op)) {
    const source = `${op.snapshot}/${v.name}`;
    if (!existsSync(source)) throw new Error(`the snapshot of volume "${v.name}" is missing`);
    const data = await mountpoint(v.docker_name);
    await sh("find", data, "-mindepth", "1", "-delete");
    await sh("cp", "-a", `${source}/.`, data);
    await flush(data);
  }
}

export async function dropNewVolumes(op: Op) {
  for (const v of rows(volumeOwner(op)).filter((v) => v.created_by === op.id)) {
    await docker("DELETE", `/volumes/${v.docker_name}`, undefined, [404]);
    if (ofJob(v)) rmSync(device(v), { recursive: true, force: true });
    db.query("DELETE FROM volumes WHERE docker_name=?").run(v.docker_name);
  }
}

/** Keeps the last three snapshots of an app. Half a snapshot, left by a crash, is of no use. */
export function pruneSnapshots(op: Op) {
  if (!existsSync(folder(op))) return;
  const all = readdirSync(folder(op)).sort((a, b) => Number(b) - Number(a));
  for (const old of [...all.filter((n) => n.endsWith(".tmp")), ...all.filter((n) => !n.endsWith(".tmp")).slice(3)])
    rmSync(`${folder(op)}/${old}`, { recursive: true, force: true });
}

/** For an app that is gone. Its volumes stay, and they have the newest data. */
export const dropSnapshots = (op: Op) => rmSync(folder(op), { recursive: true, force: true });
