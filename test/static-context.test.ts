import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { listSite, packSource } from "../src/context.ts";
import { checkPages, checkSize, MAX_FILE, MAX_SITE, sitePath } from "../src/site-files.ts";

const work = join(import.meta.dir, "work");
mkdirSync(work, { recursive: true });
const folder = mkdtempSync(join(work, "sites-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function put(dir: string, file: string, text = "") {
  const name = join(folder, dir, file);
  mkdirSync(dirname(name), { recursive: true });
  writeFileSync(name, text);
  return name;
}

async function archive({ listing, hash }: Awaited<ReturnType<typeof listSite>>) {
  const parts: Uint8Array[] = [];
  for await (const part of packSource(null, listing, hash, 512)) parts.push(part);
  return gunzipSync(Buffer.concat(parts));
}

test("git-ignored build output is public, hidden names never enter the archive", async () => {
  const dir = join(folder, "dist");
  put("dist", ".git/config", "private-1");
  put("dist", "sub/.env", "private-2");
  put("dist", ".env.local", "private-3");
  const path = put("dist", "index.html", "public");
  put("dist", "sub/main-aB32.js");
  const first = await listSite(dir);
  expect(first.hidden).toBe(3);
  await expect(listSite(join(dir, ".git"))).rejects.toThrow("cannot be served from .git");
  expect(first.files.map((f) => f.path)).toEqual(["index.html", "sub/main-aB32.js"]);
  const tar = await archive(first);
  expect(tar.includes("private-")).toBe(false);
  expect(tar.includes("public")).toBe(true);
  chmodSync(path, 0o755);
  utimesSync(path, 1, 1);
  put("dist", ".env.local", "other");
  expect((await listSite(dir)).hash).toBe(first.hash);
  writeFileSync(path, "other!");
  await expect(archive(first)).rejects.toThrow("changed after the plan");
});

test("refuses symlinks, including a folder replaced between listing and upload", async () => {
  put("links", "sub/index.html", "public");
  const dir = join(folder, "links");
  const first = await listSite(dir);
  renameSync(join(dir, "sub"), join(folder, "outside"));
  symlinkSync("../outside", join(dir, "sub"));
  await expect(archive(first)).rejects.toThrow("changed after the plan");
  await expect(listSite(dir)).rejects.toThrow("link or special file");
  await expect(listSite(join(dir, "sub"))).rejects.toThrow("symbolic link");
});

test("refuses a FIFO, invalid names and excessive file sizes", async () => {
  const dir = join(folder, "odd");
  mkdirSync(dir);
  const fifo = join(dir, "fifo");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  await expect(listSite(dir)).rejects.toThrow("link or special file");
  rmSync(fifo);
  for (const path of [
    "/abs",
    "",
    ".env",
    "a/.git/x",
    "a//b",
    "a/../b",
    "a/./b",
    "a\\b",
    "a\nb",
    "a b",
    "a{b}",
    "a#b",
    "x".repeat(241),
  ])
    expect(sitePath(path)).toBe(false);
  const odd = put("odd", "line\nbreak");
  await expect(listSite(dir)).rejects.toThrow("not a safe file name");
  rmSync(odd);
  const big = put("odd", "big");
  truncateSync(big, MAX_FILE + 1);
  await expect(listSite(dir)).rejects.toThrow("64 MiB");
  expect(() => checkSize(1, MAX_SITE + 1)).toThrow("256 MiB");
  expect(() => checkPages([], true)).toThrow("no public files");
  const files = [{ path: "hello", size: 2, hash: "test" }];
  expect(() => checkPages(files, true)).toThrow("index.html");
  expect(() => checkPages(files, false, "404.html")).toThrow("notFound");
});
