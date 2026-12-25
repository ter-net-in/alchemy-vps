// Only the checked list decides what may be written. An archive supplies bytes for those names, in that order.
import { createHash } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  symlinkSync,
} from "node:fs";
import { link, open, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { extract } from "tar-stream";
import type { SiteFile, SiteSpec } from "../protocol.ts";
import { checkPages, checkSize, MAX_FILES, siteHash, sitePath } from "../site-files.ts";
import { checkUpload, takeUpload } from "./builds.ts";
import { ROUTES } from "./config.ts";
import { db, digest, type Op } from "./db.ts";
import { assertFields } from "./requests.ts";
import { flush, lock, log, Refused } from "./util.ts";

const parent = dirname(ROUTES);

const bytes = (files: SiteFile[]) => files.reduce((total, f) => total + f.size, 0);

export const validHash = (hash: string) => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash);

export function fields(value: unknown, names: string[]) {
  assertFields(value, names, "unknown or invalid static site settings. Check the settings and the server version.");
}

export function checkManifest(spec: SiteSpec, files: SiteFile[]) {
  if (!Array.isArray(files) || files.length > MAX_FILES)
    throw new Refused(400, `a static site needs a list of at most ${MAX_FILES} files`);
  let last = "",
    total = 0;
  const names = new Set<string>(),
    folders = new Set<string>();
  for (const f of files) {
    fields(f, ["path", "size", "hash"]);
    if (!sitePath(f.path) || f.path <= last || !validHash(f.hash))
      throw new Refused(400, "a static file has an unsafe name, a duplicate, a wrong order or an invalid hash");
    names.add((last = f.path));
    for (let dir = dirname(f.path); dir !== "." && !folders.has(dir); dir = dirname(dir)) {
      if (names.has(dir) || folders.size >= MAX_FILES)
        throw new Refused(400, "invalid or too many folders in this static site");
      folders.add(dir);
    }
    try {
      checkSize(f.size, (total += f.size));
    } catch (e) {
      throw new Refused(400, (e as Error).message);
    }
  }
  try {
    checkPages(files, spec.spa, spec.notFound);
  } catch (e) {
    throw new Refused(400, (e as Error).message);
  }
  if (siteHash(files) !== spec.source) throw new Refused(400, "the files do not match the planned site hash");
  return { files, folders };
}

interface Location {
  id: number;
  folder: string;
  inode: number | null;
}

const location = (id: number) => db.query("SELECT id,folder,inode FROM site_files WHERE id=?").get(id) as Location;

const folderOf = (row: Location) => join(parent, `site-${row.folder}`);

export const root = (op: Op) => op.rollback_of ?? op.id;

export const directory = (op: Op) => folderOf(location(root(op)));

const list = (op: Op) =>
  JSON.parse(
    (db.query("SELECT files FROM site_files WHERE id=?").get(root(op)) as { files: string }).files,
  ) as SiteFile[];

/**
 * A link to the files of the live version. While Caddy reloads, its old and new settings both answer for some milliseconds.
 * A visitor can get the new page from one and ask the other for its script. This is where the old settings find that.
 */
export const liveLink = (app: string) => join(parent, `live-${digest(app).slice(0, 32)}`);

export function pointLink(app: string, live: Op | null) {
  const path = liveLink(app);
  try {
    if (!live) return rmSync(path, { force: true });
    rmSync(`${path}.new`, { force: true });
    symlinkSync(basename(directory(live)), `${path}.new`); // relative, because Caddy's container can have another path
    renameSync(`${path}.new`, path);
  } catch {
    log(`could not write ${path}. Visitors may miss a script for a moment during a release.`);
  }
}

function owned(row: Location) {
  const stat = lstatSync(folderOf(row), { throwIfNoEntry: false });
  return stat?.isDirectory() && stat.uid === 0 && stat.ino === row.inode && !(stat.mode & 0o022);
}

export const present = (op: Op) => !!owned(location(root(op)));

/** A file that somebody removed or cut off counts as changed, so that deploying again repairs the site. Contents are checked later. */
function whole(dir: string, f: SiteFile) {
  const stat = lstatSync(join(dir, f.path), { throwIfNoEntry: false });
  return !!stat?.isFile() && stat.uid === 0 && stat.size === f.size;
}

export function complete(op: Op) {
  const dir = directory(op);
  return present(op) && list(op).every((f) => whole(dir, f));
}

export function changes(current: Op | null, manifest: ReturnType<typeof checkManifest>) {
  const dir = current ? directory(current) : "";
  const existing = new Map(current && present(current) ? list(current).map((f) => [f.path, f]) : []);
  const changed: SiteFile[] = [],
    reused: SiteFile[] = [];
  for (const f of manifest.files) {
    const old = existing.get(f.path);
    (old?.hash === f.hash && old.size === f.size && whole(dir, f) ? reused : changed).push(f);
  }
  return { ...manifest, changed, reused };
}

type Plan = ReturnType<typeof changes>;

export interface Archive {
  upload: string;
  sha256: string;
}

function space(plan: Plan) {
  const s = statfsSync(parent);
  const count = plan.changed.length + plan.folders.size + 1;
  if (s.bavail * s.bsize < (1 << 30) + bytes(plan.changed) + count * s.bsize || (s.files > 0 && s.ffree < count + 32))
    throw new Refused(
      507,
      "not enough disk space for the static site. Free space for the new files and 1 GiB to spare.",
    );
}

// One tar header, padding and at most one extended name per file, plus the end marker.
const limit = (plan: Plan) => bytes(plan.changed) + plan.changed.length * 2048 + 1024;

export function checkArchive(plan: Plan, archive: Archive) {
  space(plan);
  if (!plan.changed.length && archive.upload === undefined && archive.sha256 === undefined) return;
  if (!plan.changed.length || typeof archive.upload !== "string" || !validHash(archive.sha256))
    throw new Refused(400, "send an upload and its hash for the changed files only");
  checkUpload(archive.upload, limit(plan) + (1 << 20));
}

async function unpack(dir: string, plan: Plan, archive: Archive) {
  const file = takeUpload(archive.upload);
  const hash = createHash("sha256");
  let left = limit(plan),
    i = 0;
  const tar = extract();
  const reading = pipeline(
    createReadStream(file, { highWaterMark: 16 << 10 }),
    new Transform({
      transform(chunk, _, next) {
        hash.update(chunk);
        next(null, chunk);
      },
    }),
    createGunzip(),
    new Transform({
      transform(chunk, _, next) {
        if ((left -= chunk.length) < 0) next(new Error("too large"));
        else next(null, chunk);
      },
    }),
    tar,
  );
  reading.catch(() => {}); // awaited below, also if an entry fails
  try {
    for await (const entry of tar) {
      const expected = plan.changed[i++];
      const { name, size, type, linkname } = entry.header;
      if (!expected || name !== expected.path || type !== "file" || linkname || size !== expected.size)
        throw new Error("unexpected entry");
      const content = createHash("sha256");
      const out = await open(join(dir, expected.path), "wx", 0o600);
      try {
        let written = 0;
        for await (const chunk of entry as AsyncIterable<Buffer>) {
          if ((written += chunk.length) > size) throw new Error("too large");
          content.update(chunk);
          await out.writeFile(chunk);
        }
        if (written !== size || content.digest("hex") !== expected.hash) throw new Error("wrong contents");
        await out.chmod(0o644);
      } finally {
        await out.close();
      }
    }
    await reading;
    if (i !== plan.changed.length || hash.digest("hex") !== archive.sha256) throw new Error("damaged archive");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOSPC")
      throw new Error("the disk of the server is full. Free some space and deploy again.");
    throw new Error("the static site archive is invalid, too large or does not match the plan. Send the files again.");
  } finally {
    tar.destroy();
    await reading.catch(() => {});
    rmSync(file, { force: true });
  }
}

/** Rollback and reuse must stop if a kept file disappeared or was replaced. */
async function verify(op: Op, files: SiteFile[], dest?: string) {
  const dir = directory(op);
  try {
    if (!present(op)) throw new Error();
    for (const f of files) {
      const path = join(dir, f.path);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.uid !== 0 || stat.size !== f.size || realpathSync(path) !== path) throw new Error();
      const content = createHash("sha256");
      for await (const chunk of createReadStream(path)) content.update(chunk);
      if (content.digest("hex") !== f.hash) throw new Error();
      if (dest) await link(path, join(dest, f.path));
    }
  } catch {
    throw new Error(
      `the files of static release ${root(op)} are missing or changed. Restore them before using this release.`,
    );
  }
}

// Recheck space at the front of the queue, since another release can have started in the meantime.
const writing = lock();

export const prepare = (op: Op, current: Op | null, plan?: Plan, archive?: Archive) =>
  writing(async () => {
    if (op.rollback_of) return verify(op, list(op));
    if (!plan || !archive) throw new Error("the site release has no file list");
    space(plan);
    const dir = directory(op);
    mkdirSync(dir, { mode: 0o700 });
    db.query("UPDATE site_files SET inode=? WHERE id=?").run(lstatSync(dir).ino, op.id);
    for (const folder of plan.folders) mkdirSync(join(dir, folder), { recursive: true, mode: 0o700 });
    if (plan.reused.length) await verify(current!, plan.reused, dir);
    if (plan.changed.length) await unpack(dir, plan, archive);
    for (const folder of plan.folders) chmodSync(join(dir, folder), 0o755);
    chmodSync(dir, 0o755);
    await flush(dir);
  });

export async function prune(app: string, keep: Set<number>) {
  const rows = db.query("SELECT id,folder,inode FROM site_files JOIN ops USING(id) WHERE app=?").all(app) as Location[];
  for (const row of rows) {
    if (keep.has(row.id)) continue;
    const dir = folderOf(row);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (owned(row)) await rm(dir, { recursive: true, force: true });
    else if (stat) {
      // A crash between mkdir and recording the inode can only leave an empty, private directory.
      if (row.inode === null && stat.isDirectory() && stat.uid === 0 && (stat.mode & 0o777) === 0o700) {
        try {
          rmdirSync(dir);
        } catch {
          log(`leaving ${dir} alone because it was not empty`);
        }
      } else log(`leaving ${dir} alone because its owner or identity changed`);
    }
    await flush(parent);
    db.query("DELETE FROM site_files WHERE id=?").run(row.id);
  }
}
