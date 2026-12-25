import type { SiteSpec } from "../protocol.ts";
import { db, type Op } from "./db.ts";
import { directory, liveLink, root } from "./site-files.ts";

export const specOf = (op: Op) => JSON.parse(op.spec) as SiteSpec;

export const currentOf = (app: string) =>
  db.query("SELECT ops.* FROM static_sites JOIN ops ON current=id WHERE static_sites.app=?").get(app) as Op | null;

export const liveSites = () =>
  db.query("SELECT ops.* FROM static_sites JOIN ops ON current=id ORDER BY ops.app").all() as Op[];

/**
 * A rollback uses the files of an original release. Keep the three other distinct versions that were live last.
 * By release number, the good version that somebody rolled back to would be the first to go.
 */
export function kept(live: Op) {
  const versions = db
    .query(
      "SELECT ops.* FROM ops JOIN site_files USING(id) WHERE app=?1 AND phase='succeeded' " +
        "ORDER BY (SELECT max(o.id) FROM ops o WHERE o.app=?1 AND o.phase='succeeded' AND coalesce(o.rollback_of,o.id)=ops.id) DESC",
    )
    .all(live.app) as Op[];
  const seen = new Set([live.spec]);
  return versions.filter((op) => !seen.has(op.spec) && seen.add(op.spec)).slice(0, 3);
}

export const keep = (live: Op | null) => new Set(live ? [root(live), ...kept(live).map(root)] : []);

const asset = "(css|js|mjs|wasm|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp[34]|webm|ogg|wav)";

/** Try the live tree first. Only files with asset extensions may come from an older tree on the same domain. */
export function route(live: Op) {
  const { domain, spa, notFound } = specOf(live);
  const old = kept(live).filter((op) => specOf(op).domain === domain);
  const lines = [
    `${domain} {`,
    `\troot * ${directory(live)}`,
    "\tencode zstd gzip",
    // Eight or more digits are more likely a date, as in photo-20261224.jpg, and such a file may be replaced.
    "\t@hashed {",
    `\t\tpath_regexp hashed (?i)[/._-][0-9a-f]{8,}\\.${asset}$`,
    `\t\tnot path_regexp (?i)[/._-][0-9]{8,}\\.${asset}$`,
    "\t}",
    "\troute {",
    "\t\theader Cache-Control no-cache",
    '\t\theader @hashed Cache-Control "public, max-age=31536000, immutable"',
    "\t\tfile_server {",
    "\t\t\tpass_thru",
    "\t\t}",
  ];
  const others = [...old.map((op) => [`old${op.id}`, directory(op)] as const), ["next", liveLink(live.app)] as const];
  for (const [name, dir] of others)
    lines.push(
      `\t\t@${name} {`,
      `\t\t\tpath_regexp ${name} (?i)\\.${asset}$`,
      "\t\t\tfile {",
      `\t\t\t\troot ${dir}`,
      "\t\t\t\ttry_files {path}",
      "\t\t\t}",
      "\t\t}",
      `\t\tfile_server @${name} {`,
      `\t\t\troot ${dir}`,
      "\t\t}",
    );
  lines.push("\t\theader Cache-Control no-cache");
  if (spa)
    lines.push(
      "\t\t@page {",
      "\t\t\tmethod GET HEAD",
      "\t\t\tpath_regexp page ^/[^.]*$",
      "\t\t}",
      "\t\thandle @page {",
      "\t\t\trewrite * /index.html",
      "\t\t\tfile_server",
      "\t\t}",
    );
  // Without these, a browser that has the page already would get an empty answer.
  if (notFound)
    lines.push(
      "\t\trequest_header -If-None-Match",
      "\t\trequest_header -If-Modified-Since",
      `\t\trewrite * /${notFound}`,
      "\t\tfile_server {",
      "\t\t\tstatus 404",
      "\t\t}",
    );
  else lines.push("\t\trespond 404");
  return [...lines, "\t}", "}", ""].join("\n");
}

export const siteRoutes = () => liveSites().map(route);
