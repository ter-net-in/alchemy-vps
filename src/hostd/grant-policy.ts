import { timingSafeEqual } from "node:crypto";
import type { ContainerSpec } from "../protocol.ts";
import { GRANTS, MAX_BYTES, ordinaryPath } from "./owner-files.ts";
import { assertFields, Refused } from "./requests.ts";

export interface Stage {
  stack: string;
  stage: string;
}

interface Registry {
  prefix: string;
  config: string;
}

export interface Grant extends Stage {
  tokenHash: string;
  externalNetworks?: string[];
  envFrom?: Record<string, string>;
  registries?: Registry[];
  takeOver?: string[];
}

export interface Policy {
  stages: Grant[];
}

const hex = /^[0-9a-f]{64}$/;
const network = /^(?!(?:bridge|host|none)$)(?!avps-)[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}$/;
const envName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const registry = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+(?::[1-9]\d{0,4})?$/;
const repository = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;

const name = (s: unknown) =>
  typeof s === "string" && s.length && s.length <= 200 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s) && s !== "." && s !== "..";

const list = (v: unknown, pattern: RegExp, max = 256) =>
  v === undefined ||
  (Array.isArray(v) &&
    v.length <= max &&
    new Set(v).size === v.length &&
    v.every((s) => typeof s === "string" && pattern.test(s)));

const problem = `Check ${GRANTS}. Expected stages with a stack, stage and SHA-256 tokenHash, and optional externalNetworks, envFrom, registries and takeOver.`;

function validPrefix(prefix: string) {
  if (typeof prefix !== "string" || prefix.length > 255) return false;
  const [host, ...path] = prefix.replace(/\/$/, "").split("/");
  // Docker normalises these names. An alias must never select a different grant.
  return (
    registry.test(host!) &&
    !host!.endsWith(":443") &&
    !/(^|\.)(docker\.io|docker\.com)(:|$)/.test(host!) &&
    path.length &&
    path.every((s) => repository.test(s))
  );
}

export function parsePolicy(text: string): Policy {
  const bad = (hint = "") => {
    throw new Refused(400, problem + hint);
  };

  let policy: Policy;
  try {
    policy = JSON.parse(text);
  } catch {
    throw new Refused(400, `Invalid JSON in ${GRANTS}.`);
  }
  assertFields(policy, ["stages"], problem);
  if (Buffer.byteLength(text) > MAX_BYTES || !Array.isArray(policy.stages) || policy.stages.length > 256) bad();
  const names = new Set<string>();
  for (const g of policy.stages) {
    assertFields(g, ["stack", "stage", "tokenHash", "externalNetworks", "envFrom", "registries", "takeOver"], problem);
    const key = JSON.stringify([g.stack, g.stage]);
    if (!name(g.stack) || !name(g.stage) || names.has(key) || typeof g.tokenHash !== "string" || !hex.test(g.tokenHash))
      bad();
    names.add(key);
    if (!list(g.externalNetworks, network) || !list(g.takeOver, /^[a-z0-9][a-z0-9.-]{1,252}$/))
      bad(" Check the network and site names.");
    if (g.envFrom !== undefined) {
      assertFields(g.envFrom, Object.keys(g.envFrom ?? {}), problem);
      for (const [k, v] of Object.entries(g.envFrom))
        if (!envName.test(k) || !ordinaryPath(v)) bad(" Use grant names and absolute file paths.");
    }
    if (g.registries !== undefined) {
      if (!Array.isArray(g.registries)) bad();
      const seen = new Set<string>();
      for (const r of g.registries) {
        assertFields(r, ["prefix", "config"], problem);
        if (
          !validPrefix(r.prefix) ||
          !ordinaryPath(r.config) ||
          r.config.startsWith("/var/lib/avps/docker/") ||
          seen.has(r.prefix)
        )
          bad(" Use a registry and repository path and an absolute config path outside hostd's builder folder.");
        seen.add(r.prefix);
      }
    }
  }
  return policy;
}

export const tokenHash = (token: string | null) =>
  token && hex.test(token) ? new Bun.CryptoHasher("sha256").update(token).digest("hex") : null;

export const entry = (p: Policy, s: Stage) => p.stages.find((g) => g.stack === s.stack && g.stage === s.stage);

export function allows(p: Policy | undefined, ref: Stage, hash: string | null) {
  if (!p) return true;
  const g = entry(p, ref);
  return !!g && !!hash && timingSafeEqual(Buffer.from(g.tokenHash), Buffer.from(hash));
}

export function checkResources(g: Grant | undefined, spec: Pick<ContainerSpec, "envFrom" | "externalNetworks">) {
  if (!list(spec.externalNetworks, network, 16) || !list(spec.envFrom, envName, 16))
    throw new Refused(
      400,
      "Use up to 16 different grant names in envFrom and externalNetworks. Docker's built-in and avps- networks are reserved.",
    );
  for (const n of spec.externalNetworks ?? [])
    if (!g?.externalNetworks?.includes(n))
      throw new Refused(403, "An external network was not granted to this stack and stage.");
  return (spec.envFrom ?? []).map((n) => {
    if (!g?.envFrom || !Object.hasOwn(g.envFrom, n))
      throw new Refused(403, "An envFrom file was not granted to this stack and stage.");
    return g.envFrom[n]!;
  });
}

/** A tag next to a digest is only a hint. Never send a login outside the granted repository. */
export function registryFor(g: Grant, image: string) {
  if (/^source:[a-f0-9]{64}$/.test(image)) return;
  const m = /^([^@]+)@sha256:[a-f0-9]{64}$/.exec(image);
  if (!m)
    throw new Refused(403, "With server grants, use a named image pinned by digest. Local image IDs have no owner.");
  const repo = m[1]!.replace(/:[\w][\w.-]{0,127}$/, "");
  if (/^(?:(?:index\.)?docker\.io\/)?(?:library\/)?avps-(?:build|job|keep)$/.test(repo))
    throw new Refused(403, "The server's local build and release tags are reserved.");
  const [first, ...rest] = repo.split("/");
  if (!rest.every((s) => repository.test(s)) || !(repository.test(first!) || registry.test(first!)))
    throw new Refused(400, "Use a lower-case repository name.");
  return g.registries
    ?.filter(({ prefix }) => (prefix.endsWith("/") ? repo.startsWith(prefix) : repo === prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
}
