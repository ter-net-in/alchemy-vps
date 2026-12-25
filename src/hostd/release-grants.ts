import type { ContainerSpec } from "../protocol.ts";
import { digest } from "./db.ts";
import { parseEnv } from "./env-file.ts";
import { checkResources, entry, registryFor, type Stage } from "./grant-policy.ts";
import { policy } from "./grants.ts";
import { ownerFile } from "./owner-files.ts";
import { Refused } from "./requests.ts";

/** Rollback and manual runs need the names again. Never open today's env file for yesterday's release. */
export function recheck(ref: Stage, spec: Omit<ContainerSpec, "secrets">) {
  const p = policy();
  const grant = p && entry(p, ref);
  if (p && !grant) throw new Refused(403, "The server no longer grants access to this stack and stage.");
  return { paths: checkResources(grant, spec), registry: grant && registryFor(grant, spec.image) };
}

export function materialize(ref: Stage, spec: ContainerSpec, approved?: string) {
  const { paths } = recheck(ref, spec);
  const { secrets, ...rest } = spec;
  const files = paths.map((path) => ownerFile(path, "the granted envFrom file")!);
  // Overriding a file key must count as a change even if the caller guessed the same value.
  const envVersion = files.length
    ? digest(["envFrom", ref.stack, ref.stage, spec.envFrom, Object.keys(secrets).sort(), files])
    : undefined;
  if (approved !== undefined && approved !== envVersion)
    throw new Refused(409, "An envFrom file changed after planning. Review the plan again.");
  const hidden: Record<string, string> = Object.create(null);
  for (const text of files) Object.assign(hidden, parseEnv(text));
  for (const k of Object.keys(spec.env)) delete hidden[k];
  for (const k of Object.keys(spec.databases ?? {})) delete hidden[k];
  return {
    settings: { ...rest, ...(envVersion && { envVersion }) },
    secrets: { ...hidden, ...secrets },
    envVersion,
  };
}
