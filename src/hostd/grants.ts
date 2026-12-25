import { AsyncLocalStorage } from "node:async_hooks";
import { db, digest } from "./db.ts";
import { allows, entry, parsePolicy, tokenHash, type Policy, type Stage } from "./grant-policy.ts";
import { GRANTS, ownerFile } from "./owner-files.ts";
import { Refused } from "./requests.ts";

const credential = new AsyncLocalStorage<string | null>();

export const asClient = <T>(request: Request, run: () => T) =>
  credential.run(tokenHash(request.headers.get("x-avps-token")), run);

// Removing the file must never reopen a server to every deploy key.
export const enabled = () => !!db.query("SELECT 1 FROM meta WHERE name='server-grants'").get();

export function remember() {
  db.query("INSERT OR IGNORE INTO meta VALUES ('server-grants','1')").run();
}

export function policy() {
  const text = ownerFile(GRANTS, GRANTS, true);
  if (text !== undefined) return parsePolicy(text);
  if (enabled()) throw new Refused(403, `${GRANTS} is missing. Restore the grants as root.`);
}

/** Before reading anything that a client sends. Answers whose request this is, or nothing without grants. */
export function requireToken() {
  const p = policy(),
    hash = credential.getStore() ?? null;
  if (!p) return "";
  if (!p.stages.some((g) => allows(p, g, hash)))
    throw new Refused(403, "Access denied. This server needs a valid ALCHEMY_VPS_TOKEN.");
  return hash!;
}

/** Filter inventories by the deploy token. Project names are public. */
export function visible() {
  const p = policy(),
    hash = credential.getStore() ?? null;
  return (ref: Stage) => allows(p, ref, hash);
}

export function requireStage(ref: Stage, write = false) {
  const p = policy();
  if (!p) return;
  if (!allows(p, ref, credential.getStore() ?? null))
    throw new Refused(403, "Access denied. Check ALCHEMY_VPS_TOKEN and the owner's grants for this stack and stage.");
  // Also cover a file installed by hand. This is part of the caller's SQLite transaction.
  if (write) remember();
  return entry(p, ref)!;
}

// Keep untrusted build hashes, Docker tags, progress, errors and uploads apart even for identical source trees.
export const buildScope = (ref: Stage) => digest(["builder", ref.stack, ref.stage]).slice(0, 32);

/**
 * What Docker's cache may share. The first keeps cache mounts apart. The second is part of the key of every RUN step, so that
 * no stage gets the result of a step that another one ran. A project cannot choose these: see plainDockerfile.
 */
export const cacheOf = (source: string) =>
  source.startsWith("g")
    ? {
        BUILDKIT_CACHE_MOUNT_NS: digest(["cache", source.slice(1, 33)]),
        BUILDKIT_SANDBOX_HOSTNAME: `build-${digest(["build host", source.slice(1, 33)]).slice(0, 32)}`,
      }
    : undefined;

export function buildTag(ref: Stage, source: string) {
  if (typeof source !== "string" || !/^[0-9a-f]{64}$/.test(source)) throw new Refused(400, "this is not a source hash");
  return policy() ? `g${buildScope(ref)}-${source}` : source;
}

export function uploadId(ref: Stage, id: string) {
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw new Refused(400, "this is not an upload");
  return policy() ? digest(["upload", ref.stack, ref.stage, id]).slice(0, 36) : id;
}
