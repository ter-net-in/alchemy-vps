import type { AppSpec } from "../protocol.ts";
import { db } from "./db.ts";
import { Refused } from "./util.ts";

export type DomainOwner = { kind: "app" | "site"; id: string };

// Keep existing app IDs. Their parts are URI-encoded, so a literal colon can only belong to a site.
const key = (owner: DomainOwner) => (owner.kind === "app" ? owner.id : `site:${owner.id}`);

export function domainOwner(domain: string): DomainOwner | undefined {
  const row = db.query("SELECT app FROM domains WHERE domain=?").get(domain) as { app: string } | null;
  if (!row) return;
  return row.app.startsWith("site:") ? { kind: "site", id: row.app.slice(5) } : { kind: "app", id: row.app };
}

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export function assertDomain(domain: unknown): asserts domain is string {
  if (typeof domain !== "string" || !DOMAIN.test(domain))
    throw new Refused(
      400,
      `${JSON.stringify(domain)?.slice(0, 260)} is not a domain name. Use lower case, without a port or wildcard.`,
    );
}

type Names = Pick<AppSpec, "domain" | "alsoAt" | "redirectFrom">;

export const domainsOf = ({ domain, alsoAt = [], redirectFrom = [] }: Names) =>
  domain ? [domain, ...alsoAt, ...redirectFrom] : [];

export function assertDomains(spec: Names) {
  if (spec.domain === undefined) {
    if (spec.alsoAt !== undefined || spec.redirectFrom !== undefined)
      throw new Refused(400, "alsoAt and redirectFrom need a primary domain");
    return;
  }
  assertDomain(spec.domain);
  let count = 1;
  for (const list of [spec.alsoAt, spec.redirectFrom]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Refused(400, "alsoAt and redirectFrom must be lists of domains");
    count += list.length;
    if (count > 100) throw new Refused(400, "an app can have at most 100 domains in total");
    for (const name of list) assertDomain(name);
  }
  if (new Set(domainsOf(spec)).size !== count)
    throw new Refused(400, "list each domain only once across domain, alsoAt and redirectFrom");
}

type Owner = DomainOwner | { kind: "job"; id: string };

const refuse = (what: string, { kind, id }: Owner) => {
  throw new Refused(
    409,
    `${what} is already used by ${kind === "app" ? "" : `${kind} `}${decodeURIComponent(id)}. Moving it takes two deploys: remove it there first, then add it here.`,
  );
};

/** Apps, jobs and sites share resource names. Apps and sites also share domains. Also checked while planning, before either of the two changes. */
export function checkKinds({ kind, id }: Owner, names: readonly string[] = []) {
  for (const [other, table] of [
    ["app", "apps"],
    ["site", "static_sites"],
    ["job", "jobs"],
  ] as const)
    if (kind !== other && db.query(`SELECT 1 FROM ${table} WHERE app=?`).get(id))
      refuse("This resource name", { kind: other, id });
  for (const domain of names) {
    const held = typeof domain === "string" ? domainOwner(domain) : undefined;
    if (held && held.kind !== kind) refuse(domain, held);
  }
}

export function checkDomains(owner: DomainOwner, names: readonly string[]) {
  checkKinds(owner, names);
  for (const domain of names) {
    assertDomain(domain);
    const held = domainOwner(domain);
    if (held && key(held) !== key(owner)) refuse(domain, held);
    const move = db.query("SELECT state FROM takeovers WHERE domain=?").get(domain) as { state: string } | null;
    if (move?.state === "preparing") throw new Refused(409, `the take-over of ${domain} is still in progress`);
    if (move && owner.kind === "site")
      throw new Refused(
        409,
        `${domain} is reserved for a take-over. Only an app can take it over. If that move is done, run \`alchemy-vps take-over <server> ${domain} --finish\` first.`,
      );
    if (move?.state === "waiting" && names.length !== 1)
      throw new Refused(
        409,
        `move ${domain} first with a new app using only that domain. Add other names after the move.`,
      );
  }
}

/** In the acceptance transaction. Keep the old names too, in case this release fails. */
export function reserveDomains(owner: DomainOwner, names: readonly string[]) {
  checkDomains(owner, names);
  for (const domain of names)
    db.query("INSERT OR IGNORE INTO domains(domain,app) VALUES (?,?)").run(domain, key(owner));
}

/** In the transaction that picks the winner, free everything except its names. Pass [] on deletion. */
export function keepDomains(owner: DomainOwner, names: readonly string[]) {
  db.query("DELETE FROM domains WHERE app=? AND domain NOT IN (SELECT value FROM json_each(?))").run(
    key(owner),
    JSON.stringify(names),
  );
}
