import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { Refused } from "./requests.ts";

export const GRANTS = "/etc/avps/grants.json";
export const MAX_BYTES = 128 * 1024;

export const ordinaryPath = (s: unknown): s is string =>
  typeof s === "string" &&
  s.length < 4096 &&
  s.startsWith("/") &&
  !/[\p{C}]/u.test(s) &&
  s
    .slice(1)
    .split("/")
    .every((part) => part && part !== "." && part !== "..");

/** Every parent is trusted before looking in it. A deploy user cannot swap a directory for a link. */
export function ownerFile(path: string, label: string, optional = false) {
  const unsafe = () =>
    new Refused(
      403,
      `Check ${label} on the server. Use a regular root-owned file of at most 128 KiB without links, mode 0600. Only root may write its parent folders.`,
    );

  let fd;
  try {
    if (!ordinaryPath(path)) throw unsafe();
    for (let i = path.indexOf("/", 1); i >= 0; i = path.indexOf("/", i + 1)) {
      const dir = lstatSync(path.slice(0, i));
      if (!dir.isDirectory() || dir.uid !== 0 || dir.mode & 0o022) throw unsafe();
    }
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file && optional) return;
    if (!file?.isFile()) throw unsafe();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || st.mode & 0o077 || st.size > MAX_BYTES) throw unsafe();
    const data = Buffer.alloc(st.size + 1);
    let at = 0;
    while (at < data.length) {
      const n = readSync(fd, data, at, data.length - at, null);
      if (!n) break;
      at += n;
    }
    if (at !== st.size || fstatSync(fd).ctimeMs !== st.ctimeMs) throw unsafe();
    return new TextDecoder("utf8", { fatal: true }).decode(data.subarray(0, at));
  } catch {
    throw unsafe();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
