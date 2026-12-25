// The same rules on both sides. A name is a relative path, never a URL, a glob or Caddyfile syntax.
import { createHash } from "node:crypto";
import type { SiteFile } from "./protocol.ts";

export const MAX_FILES = 10_000;
export const MAX_FILE = 64 << 20;
export const MAX_SITE = 256 << 20;

export const sitePath = (path: string) =>
  typeof path === "string" && path.length <= 240 && path.split("/").every((part) => /^[\w@+~-][\w.@+~-]*$/.test(part));

export const siteHash = (files: readonly SiteFile[]) =>
  createHash("sha256")
    .update(JSON.stringify(files.map((f) => [f.path, f.size, f.hash])))
    .digest("hex");

export function checkSize(size: number, total: number) {
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE)
    throw new Error("each file of a static site must be at most 64 MiB");
  if (total > MAX_SITE) throw new Error("a static site must be at most 256 MiB unpacked");
}

export function checkPages(files: readonly SiteFile[], spa?: boolean, notFound?: string) {
  if (!files.length) throw new Error("the static site has no public files");
  if (spa && !files.some((f) => f.path === "index.html"))
    throw new Error("spa needs index.html in the root of the static site");
  if (notFound !== undefined && (!sitePath(notFound) || !files.some((f) => f.path === notFound)))
    throw new Error("notFound must name a public file inside the static site, such as 404.html");
}
