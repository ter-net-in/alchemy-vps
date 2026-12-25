// The files of a Dockerfile app or a static site, their hash and the archive that is sent.
// Docker ignores a `.dockerignore` inside an archive, so what is left out here is all that keeps a file off the server.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, open, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { createGzip } from "node:zlib";
import { parseIgnoreRules } from "alchemy/Util/Ignore";
import * as Redacted from "effect/Redacted";
import { pack } from "tar-stream";
import type { SiteFile } from "./protocol.ts";
import { checkSize, MAX_FILES, siteHash, sitePath } from "./site-files.ts";

export interface DockerfileSource {
  /** The folder that is sent to the server, relative to where you run `alchemy`. */
  context: string;
  /** Inside `context`. @default "Dockerfile" */
  dockerfile?: string;
  /** The stage to build, for a Dockerfile with several. */
  target?: string;
  /** Build arguments. They are public: they stay readable in the image. */
  args?: Record<string, string>;
}

interface Entry {
  readonly path: string;
  readonly link: boolean;
}

export interface Listing {
  readonly root: string;
  readonly entries: readonly Entry[];
  /** Files that git ignores but that are sent anyway, because a `.dockerignore` decides. Worth a look. */
  readonly surprising: readonly string[];
}

const NEVER = new Set([".git", ".alchemy"]); // history and local state, at any depth
const SECRET_FILE = /^\.env(\.local|\..+\.local)?$/;

/** Sorts the same on every machine, whatever its language. */
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function git(root: string, ...args: string[]): string[] | undefined {
  const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.status === 0) return r.stdout.split("\0").filter(Boolean);
  // Without a repository every file counts. With one, guessing could send files that git was told to leave out.
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git")))
      throw new Error(`git cannot list the files of ${root}: ${r.error?.message ?? r.stderr.trim()}`);
    if (dir === dirname(dir)) return undefined;
  }
}

async function everything(root: string, prunes: (dir: string) => boolean): Promise<string[]> {
  const found: string[] = [];
  const pending = [""];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop())
    for (const child of await readdir(join(root, dir), { withFileTypes: true })) {
      if (NEVER.has(child.name)) continue;
      const path = dir ? `${dir}/${child.name}` : child.name;
      if (!child.isDirectory()) found.push(path);
      else if (!prunes(path)) pending.push(path);
    }
  return found;
}

const dockerfileOf = (source: DockerfileSource) => {
  const path = (source.dockerfile ?? "Dockerfile").replaceAll("\\", "/").replace(/^(\.\/)+/, "");
  if (path.startsWith("/") || path.split("/").includes(".."))
    throw new Error(`the Dockerfile must be inside the folder "${source.context}"`);
  return path;
};

/**
 * With a `.dockerignore`, Docker's own rules decide, as with `docker build`. Without one, everything that git does not
 * ignore is sent. Empty folders are left out: git does not know them, so laptop and CI would never agree.
 */
export async function listFiles(source: DockerfileSource): Promise<Listing> {
  const root = resolve(source.context);
  const dockerfile = dockerfileOf(source);
  if (!existsSync(root)) throw new Error(`the folder ${root} does not exist`);
  if (!existsSync(join(root, dockerfile))) throw new Error(`there is no ${dockerfile} in ${root}`);
  const ignoreFile = [`${dockerfile}.dockerignore`, ".dockerignore"].find((f) => existsSync(join(root, f)));
  const tracked = git(root, "ls-files", "-z", "--cached");

  let paths: string[];
  let surprising: string[] = [];
  if (ignoreFile) {
    const rules = parseIgnoreRules(await readFile(join(root, ignoreFile), "utf8"), "dockerignore");
    // The ignore file itself is of no use in the image.
    paths = (await everything(root, rules.prunes)).filter((p) => p !== ignoreFile && !rules.ignores(p));
    const ignored = new Set(tracked && git(root, "ls-files", "-z", "--others", "--ignored", "--exclude-standard"));
    surprising = paths.filter((p) => ignored.has(p)).sort(byCode);
  } else
    paths = tracked
      ? git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard")!
      : await everything(root, () => false);

  const known = new Set(tracked);
  const entries: Entry[] = [];
  for (const path of [...new Set([...paths, dockerfile])].sort(byCode)) {
    if (path.split("/").some((part) => NEVER.has(part))) continue;
    const stat = await lstat(join(root, path)).catch(() => undefined);
    if (!stat) continue; // deleted, but git still lists it
    if (SECRET_FILE.test(basename(path)) && !known.has(path))
      throw new Error(
        `${path} would be sent to the server and end up in the image. Add it to ${ignoreFile ?? ".gitignore or .dockerignore"}, and pass secrets through \`env\` with Redacted.`,
      );
    if (stat.isDirectory())
      throw new Error(
        `${path} is a repository of its own, so git does not list its files. Add a .dockerignore to decide yourself what is sent.`,
      );
    if (stat.isFile() || stat.isSymbolicLink()) entries.push({ path, link: stat.isSymbolicLink() });
  }
  return { root, entries, surprising };
}

/** Built files are often ignored by git. Send the contents of the chosen folder, except for hidden names at any depth. */
export async function listSite(dir: string) {
  if (!dir || !(await lstat(resolve(dir))).isDirectory()) throw new Error("dir must be a folder, not a symbolic link");
  const root = await realpath(resolve(dir));
  if (root.split("/").some((part) => NEVER.has(part)))
    throw new Error("a static site cannot be served from .git or .alchemy");
  const entries: Entry[] = [];
  let hidden = 0,
    folders = 0;

  const visit = async (prefix: string) => {
    const folder = resolve(root, prefix);
    if ((await realpath(folder)) !== folder) throw new Changed();
    for (const child of await readdir(folder, { withFileTypes: true })) {
      if (child.name.startsWith(".")) {
        hidden++;
        continue;
      }
      const path = prefix + child.name;
      if (!sitePath(path))
        throw new Error(
          `${JSON.stringify(path)} is not a safe file name for a static site. Use letters, numbers, _, -, ., +, ~ and @, up to 240 characters per path.`,
        );
      if (child.isDirectory()) {
        if (++folders > MAX_FILES) throw new Error(`a static site may have at most ${MAX_FILES} folders`);
        await visit(path + "/");
      } else {
        if (!child.isFile())
          throw new Error(`${path} is a link or special file. A static site can only contain ordinary files.`);
        if (entries.length >= MAX_FILES) throw new Error(`a static site may have at most ${MAX_FILES} files`);
        entries.push({ path, link: false });
      }
    }
  };

  await visit("");
  entries.sort((a, b) => byCode(a.path, b.path));
  const listing: Listing = { root, entries, surprising: [] };
  return { listing, hidden, ...(await read(null, listing)) };
}

type Meta = {
  readonly entry: Entry;
  readonly mode: number;
  readonly size: number;
  readonly mtime: Date;
  readonly target?: string;
};

interface Sink {
  start(meta: Meta): void;
  data(chunk: Buffer): Promise<void> | void;
  end(): Promise<void>;
}

/** A site (source = null) uses names and contents. Builds also hash links and executable bits. Neither uses dates. */
async function read(source: DockerfileSource | null, listing: Listing, sink?: Sink) {
  const files: SiteFile[] = [];
  let bytes = 0;
  const total = createHash("sha256");
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const add = (value: unknown) => total.update(JSON.stringify(value) + "\n");
  if (source)
    add([
      "alchemy-vps source 1",
      dockerfileOf(source),
      source.target ?? null,
      Object.entries(source.args ?? {}).sort(([a], [b]) => byCode(a, b)),
    ]);
  for (const entry of listing.entries) {
    const path = join(listing.root, entry.path);
    if (!source && (entry.link || !sitePath(entry.path) || (await realpath(path)) !== path)) throw new Changed();
    if (entry.link) {
      const target = await readlink(path);
      add([entry.path, "link", target]);
      sink?.start({ entry, mode: 0o777, size: 0, mtime: (await lstat(path)).mtime, target });
      await sink?.end();
      continue;
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | (source ? 0 : constants.O_NONBLOCK));
    try {
      const stat = await file.stat();
      const { size, mode, mtime } = stat;
      if (!source) {
        if (!stat.isFile() || (await realpath(path)) !== path) throw new Changed();
        checkSize(size, (bytes += size));
      }
      const executable = (mode & 0o100) !== 0;
      const content = createHash("sha256");
      // The dates are sent as they are: web servers use them to tell browsers whether a file changed.
      sink?.start({ entry, mode: executable ? 0o755 : 0o644, size, mtime });
      for (let left = size; left > 0;) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, left));
        if (!bytesRead) throw new Changed();
        const chunk = buffer.subarray(0, bytesRead);
        content.update(chunk);
        await sink?.data(Buffer.from(chunk));
        left -= bytesRead;
      }
      await sink?.end();
      if (source) add([entry.path, executable ? "program" : "file", content.digest("hex")]);
      else files.push({ path: entry.path, size, hash: content.digest("hex") });
    } finally {
      await file.close();
    }
  }
  return { hash: source ? total.digest("hex") : siteHash(files), files };
}

export class Changed extends Error {
  constructor() {
    super("the files changed after the plan was made. Nothing was deployed. Run the deploy again.");
  }
}

export function assertSource(source: DockerfileSource) {
  for (const [name, value] of Object.entries(source.args ?? {}))
    if (Redacted.isRedacted(value))
      throw new Error(
        `the build argument ${name} is a secret, but build arguments stay readable in the image. Use \`env\` instead.`,
      );
}

export async function hashSource(source: DockerfileSource): Promise<string> {
  assertSource(source);
  return (await read(source, await listFiles(source))).hash;
}

/** The compressed archive in parts. Ends with an error if the files no longer have the hash that was planned. */
export async function* packSource(
  source: DockerfileSource | null,
  listing: Listing,
  expected: string,
  partSize = 4 << 20,
): AsyncGenerator<Uint8Array> {
  const tar = pack();
  const gzip = createGzip();
  tar.on("error", (e: Error) => gzip.destroy(e));
  tar.pipe(gzip);
  const stopped = new Promise<void>((ok) => gzip.once("close", ok)); // nobody reads any more
  let entry: Writable;
  let written: Promise<void>;
  const reading = read(source, listing, {
    start: ({ entry: { path }, target, ...header }) => {
      let done: (e?: Error | null) => void;
      written = new Promise((ok, no) => {
        done = (e) => (e ? no(e) : ok());
      });
      written.catch(() => {}); // seen below, or in the error of the stream
      entry =
        target === undefined
          ? (tar.entry({ name: path, type: "file", ...header }, (e) => done(e)) as unknown as Writable)
          : (tar.entry({ name: path, type: "symlink", linkname: target, ...header }, (e) =>
              done(e),
            ) as unknown as Writable);
    },

    data: (chunk) =>
      entry.write(chunk) ? undefined : Promise.race([new Promise<void>((ok) => entry.once("drain", ok)), stopped]),

    end: () => {
      entry.end();
      return written;
    },
  }).then(({ hash }) => {
    if (hash !== expected) throw new Changed();
    tar.finalize();
  });
  reading.catch((e: Error) => gzip.destroy(e));
  try {
    let parts: Buffer[] = [],
      length = 0;
    for await (const chunk of gzip as AsyncIterable<Buffer>) {
      parts.push(chunk);
      if ((length += chunk.length) < partSize) continue;
      yield Buffer.concat(parts);
      [parts, length] = [[], 0];
    }
    await reading;
    if (length) yield Buffer.concat(parts);
  } finally {
    tar.destroy(null);
    gzip.destroy();
  }
}
