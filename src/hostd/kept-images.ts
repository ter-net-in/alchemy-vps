// `docker image prune -a` removes every image that no container uses, whatever its tags, and many servers run that every
// night. So each release that we keep has a container that uses its image and never starts. It costs almost no disk.
import { getOp, type Op } from "./db.ts";
import { containerOf, docker, DOCKER_ROOT, forgetImage, KEEP } from "./docker.ts";
import { flush, log } from "./util.ts";

const LABEL = "avps.image";

const nameOf = (op: Op) => `${containerOf(op)}-image`;

const holder = async (op: Op) => {
  const { body } = await docker("GET", `/containers/${nameOf(op)}/json`, undefined, [404]);
  if (body?.Config?.Labels?.[LABEL] === String(op.id)) return body as { Id: string; Image: string };
};

async function drop(op: Op) {
  for (let i = 0; i < 50; i++) {
    const c = await holder(op);
    if (!c) return;
    await docker("DELETE", `/containers/${c.Id}?force=true&v=true`, undefined, [404, 409]);
    await flush(DOCKER_ROOT);
    if (!(await holder(op))) return;
    await Bun.sleep(100);
  }
  throw new Error(`${nameOf(op)} cannot be removed`);
}

async function hold(op: Op) {
  const image = `${KEEP}:r${op.id}`;
  const { status, body } = await docker("GET", `/images/${image}/json`, undefined, [404]);
  const c = await holder(op);
  if (status === 404) {
    // Docker's older image store takes all names but one from an image that is in use, and releases often share an image.
    if (c) await docker("POST", `/images/${c.Image}/tag?repo=${KEEP}&tag=r${op.id}`);
    return; // or it was pruned before we held it; a rollback says so
  }
  if (c?.Image === body.Id) return;
  if (c) await drop(op);

  const create = (folders: string[]) =>
    docker("POST", `/containers/create?name=${nameOf(op)}`, {
      Image: image,
      Entrypoint: ["never-started"],
      Labels: { [LABEL]: String(op.id) },
      HostConfig: {
        NetworkMode: "none",
        RestartPolicy: { Name: "no" },
        Mounts: folders.map((Target) => ({ Type: "tmpfs", Target })),
      },
    });

  // Without this Docker makes a volume for each folder that the image declares, and copies its files. That is still better
  // than nothing for names that Docker allows in an image but not here, such as "cache" or both "/cache" and "/cache/".
  const folders = Object.keys(body.Config?.Volumes ?? {});
  await create(folders).catch((e) => {
    if (!folders.length) throw e;
    return create([]);
  });
  await flush(DOCKER_ROOT);
}

/** Never a reason to stop a release or to keep it from finishing. */
export async function holdImages(ops: Op[]) {
  for (const op of ops)
    await hold(op).catch((e: Error) =>
      log(`a cleanup of Docker could remove the image of release ${op.id}: ${e.message}`),
    );
}

export async function dropImage(op: Op) {
  // First: Docker does not remove an image that a container uses. What it cannot remove now, `sweepImages` tries again.
  await drop(op).catch((e: Error) => log(`the image of release ${op.id} stays for now: ${e.message}`));
  await forgetImage(op);
}

/** What is left of releases that are already forgotten: Docker could not remove it, or a power loss brought it back. */
export async function sweepImages() {
  try {
    const list = async (what: string, filters: object) =>
      (await docker("GET", `/${what}/json?all=true&filters=${encodeURIComponent(JSON.stringify(filters))}`)).body as {
        Labels?: Record<string, string>;
        RepoTags?: string[];
      }[];

    const holders = (await list("containers", { label: [LABEL] })).map((c) => Number(c.Labels![LABEL]));
    const images = (await list("images", { reference: [KEEP] }))
      .flatMap((i) => i.RepoTags ?? [])
      .filter((t) => t.startsWith(`${KEEP}:r`))
      .map((t) => Number(t.slice(KEEP.length + 2)));
    for (const id of new Set([...holders, ...images])) {
      const op = getOp(id);
      if (op?.kind === "release" && op.secrets === null) await dropImage(op); // jobs look after their own
    }
  } catch (e) {
    log(`could not clean up old images: ${(e as Error).message}`);
  }
}
