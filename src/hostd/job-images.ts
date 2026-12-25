// Between two runs nothing uses a job's image, so `docker system prune -a` removes it, whatever its tags. We keep a copy
// of the live version outside Docker. Versions with the same image share one file.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync } from "node:fs";
import { ROOT } from "./config.ts";
import { db, SETTLED, type Op } from "./db.ts";
import { docker, forgetImage, imageId, KEEP, prepareImage } from "./docker.ts";
import { step } from "./failpoints.ts";
import { flush, lock, sh } from "./util.ts";

const FOLDER = `${ROOT}/job-images`;
/** The only name an image has inside its file. Loading the file gives the image this name back. */
const SAVED = "avps-job:saved";
const FREE_DISK = 1024 ** 3;

const file = (image: string) => `${image.replace(":", "-")}.tar`;

const path = (image: string) => `${FOLDER}/${file(image)}`;

const tag = (id: number) => `${KEEP}:r${id}`;

const imageOf = (id: number) =>
  (db.query("SELECT image FROM job_images WHERE op=?").get(id) as { image: string | null } | null)?.image ?? null;

/** One at a time: SAVED is one name, and a sweep must not take the file that a save is writing. */
const serial = lock();

const nameIt = (image: string, name: string) => {
  const [repo, version] = name.split(":");
  return docker("POST", `/images/${image}/tag?repo=${repo}&tag=${version}`);
};

const forgetSaved = () => docker("DELETE", `/images/${SAVED}`, undefined, [404, 409]);

export function available(op: Op) {
  const image = imageOf(op.id);
  return !!image && existsSync(path(image));
}

export const restoreImage = (id: number) =>
  serial(async () => {
    const image = imageOf(id);
    const existing = await imageId(tag(id));
    if (image && existing === image) return;
    if (!image || existing) throw new Error("the image of this job changed. Deploy the job again");
    if ((await imageId(image)) !== image) {
      if (!existsSync(path(image)))
        throw new Error(`the image of release ${id} is no longer on the server. Deploy that version again`);
      await sh("docker", "image", "load", "--quiet", "-i", path(image));
      if ((await imageId(SAVED)) !== image) throw new Error("Docker could not restore the saved image of this job");
    }
    await nameIt(image, tag(id));
    await forgetSaved();
  });

export async function saveImage(op: Op) {
  if (op.rollback_of) await restoreImage(op.rollback_of);
  await prepareImage(op);
  await serial(async () => {
    const { body } = await docker("GET", `/images/${tag(op.id)}/json`);
    const image = body.Id as string;
    if (op.rollback_of && image !== imageOf(op.rollback_of))
      throw new Error("the image changed during the rollback. Try again");
    db.query("UPDATE job_images SET image=? WHERE op=?").run(image, op.id);
    if (existsSync(path(image))) return;
    const disk = statfsSync(ROOT);
    if (disk.bavail * disk.bsize < body.Size + FREE_DISK)
      throw new Error(
        `not enough disk space for a copy of the job's image (${Math.ceil(body.Size / 1e6)} MB, and 1 GB must stay free)`,
      );
    mkdirSync(FOLDER, { recursive: true, mode: 0o700 });
    await nameIt(image, SAVED);
    await sh("docker", "image", "save", "-o", `${FOLDER}/new`, SAVED);
    await flush(FOLDER);
    await step("job-save", () => renameSync(`${FOLDER}/new`, path(image))); // the name says that the file is complete
    await flush(FOLDER);
    await forgetSaved();
  });
}

export async function discardImage(op: Op) {
  const image = await imageId(tag(op.id));
  if (image && image === (imageOf(op.id) ?? image)) await forgetImage(op);
}

/** Removes every file that no live, busy or new version needs, and what a crash left of a save. */
export const sweepImages = (starting = false) =>
  serial(async () => {
    if (starting) await forgetSaved();
    if (!existsSync(FOLDER)) return;
    const wanted = db
      .query(
        `SELECT image FROM job_images JOIN ops ON ops.id=op WHERE image IS NOT NULL AND
    (op IN (SELECT current FROM jobs) OR op IN (SELECT op FROM job_runs WHERE phase!='done') OR phase NOT IN ${SETTLED})`,
      )
      .all() as { image: string }[];
    const keep = new Set(wanted.map((w) => file(w.image)));
    for (const name of readdirSync(FOLDER)) if (!keep.has(name)) rmSync(`${FOLDER}/${name}`, { force: true });
  });
