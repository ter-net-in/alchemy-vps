// Writes a project's source again before a protected build, so that Docker sees exactly the files that we checked.
import { posix } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { extract, pack } from "tar-stream";

const MAX_DOCKERFILE = 4 << 20;

/**
 * A first line such as `# syntax=` picks another program to read the Dockerfile. That program can open every image on the
 * server by name, and choose its own cache keys. With one more `#` it is an ordinary comment, and Docker looks no further.
 * BuildKit also accepts `//`, a line with `#!` before it, and JSON.
 */
export function plainDockerfile(text: string) {
  const plain = text.replace(/^\uFEFF+/, "");
  return /^(#|\/\/|\s*\{)/.test(plain) ? `#${plain}` : plain;
}

export class BadSource extends Error {}

/** Only what our client sends: files and links, each name once, and nothing through a link. */
export function plainSource(source: Readable, dockerfile: string) {
  const from = extract(),
    to = pack(),
    tar = new PassThrough();
  const names = new Set<string>(),
    links = new Set<string>();

  const parents = (name: string) =>
    name
      .split("/")
      .map((_, i, all) => all.slice(0, i).join("/"))
      .slice(1);

  const bad = (what: string) => {
    throw new BadSource(`its source is not usable: ${what}`);
  };

  const result = {
    tar,
    /** Docker must not take a part of the source for all of it. */
    complete: false,

    close: () => {
      for (const s of [source, from, to, tar]) (s as Readable).destroy();
    },
  };

  const write = async () => {
    for await (const entry of from) {
      const { name, type, linkname, mode, mtime, size } = entry.header;
      if (type !== "file" && type !== "symlink") bad("it has something other than files and links");
      if (
        !name ||
        name.includes("\0") ||
        /^\/|\/$/.test(name) ||
        name !== posix.normalize(name) ||
        name.split("/").includes("..")
      )
        bad("a path is not written plainly");
      if (names.has(name) || parents(name).some((p) => links.has(p))) bad("a file is there twice, or inside a link");
      names.add(name);
      if (type === "symlink") {
        if (name === dockerfile) bad("the Dockerfile must be a file, not a link");
        links.add(name);
        entry.resume();
        (to.entry({ name, type, linkname, mode, mtime }) as unknown as Writable).end();
      } else if (name === dockerfile) {
        if (size! > MAX_DOCKERFILE) bad("the Dockerfile is too large");
        to.entry(
          { name, mode, mtime },
          plainDockerfile(Buffer.concat(await Array.fromAsync(entry as AsyncIterable<Buffer>)).toString()),
        );
      } else await pipeline(entry, to.entry({ name, mode, mtime, size }));
    }
    // Docker would look behind a link to its folder, or take `dockerfile` instead.
    if (!names.has(dockerfile)) bad(`it has no file ${dockerfile}`);
    result.complete = true;
    to.finalize();
  };

  // Compressed again: Docker looks at the first bytes, and takes a plain archive that begins with a long name for a Dockerfile.
  /** Ends early only with a reason: Docker can also stop reading by itself, and then says why. */
  const done = Promise.all([
    pipeline(source, createGunzip(), from),
    pipeline(to, createGzip({ level: 1 }), tar),
    write(),
  ]).then(
    () => {},
    (e: Error) => {
      result.close();
      throw e;
    },
  );
  return {
    ...result,
    done,

    get complete() {
      return result.complete;
    },
  };
}
