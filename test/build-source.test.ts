import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import { extract, pack, type Header } from "tar-stream";
import { uploadSource } from "../src/build.ts";
import type { Connection } from "../src/connection.ts";
import { hashSource, listFiles, packSource } from "../src/context.ts";
import { plainDockerfile, plainSource } from "../src/hostd/build-source.ts";

type Entry = [Partial<Header> & { name: string }, string?];

const archive = (entries: Entry[]) => {
  const tar = pack();
  for (const [header, text] of entries) tar.entry(header, text ?? "");
  tar.finalize();
  return tar.pipe(createGzip()) as unknown as Readable;
};

async function through(source: Readable, dockerfile = "Dockerfile") {
  const s = plainSource(source, dockerfile);
  const found: Record<string, unknown> = {};
  const read = extract();
  s.tar.pipe(createGunzip()).pipe(read);
  const reading = (async () => {
    for await (const entry of read)
      found[entry.header.name] = entry.header.linkname ?? [
        entry.header.mode,
        Buffer.concat(await Array.fromAsync(entry as AsyncIterable<Buffer>)).toString(),
      ];
  })();
  reading.catch(() => {});
  await s.done;
  await reading;
  expect(s.complete).toBe(true);
  return found;
}

test("no first line of a Dockerfile can choose another program to read it", () => {
  const from = "FROM scratch\n";
  for (const line of [
    "# syntax=evil",
    "#syntax = evil",
    "// syntax=evil",
    "#!/bin/x\n# syntax=evil",
    "# escape=`\n# syntax=evil",
    '{"syntax":"evil"}',
    '\n {"syntax":"evil"}',
    "\ufeff# syntax=evil",
    "\ufeff\ufeff# syntax=evil",
  ]) {
    const plain = plainDockerfile(`${line}\n${from}`);
    // BuildKit looks at the first line, and goes on only as long as it finds `# name=`, `// name=` or `#!`.
    expect(plain, line).toMatch(/^#(#|\/\/|\s*\{)/);
    expect(plain.split("\n").length, "line numbers stay right").toBe(`${line}\n${from}`.split("\n").length);
  }
  for (const text of [from, "\n# syntax=evil\nFROM scratch", "ARG X=1\n# syntax=evil\nFROM x"])
    expect(plainDockerfile(text)).toBe(text);
});

test("a source that our client packed arrives unchanged, except for that line", async () => {
  const context = mkdtempSync(join(tmpdir(), "avps-source-"));
  try {
    const long = `${"folder-".repeat(12)}/${"name-".repeat(20)}é.txt`;
    await Bun.write(join(context, ".dockerignore"), "ignored\n");
    await Bun.write(join(context, "docker/Dockerfile"), "# syntax=docker/dockerfile:1\nFROM scratch\n");
    await Bun.write(join(context, "Dockerfile"), "# syntax=other\n");
    await Bun.write(join(context, long), "x".repeat(300_000));
    await Bun.write(join(context, "empty"), "");
    symlinkSync("empty", join(context, "link"));
    await Bun.write(join(context, "run.sh"), "#!/bin/sh\n");
    chmodSync(join(context, "run.sh"), 0o755);
    const source = { context, dockerfile: "docker/Dockerfile" };
    const parts = await Array.fromAsync(packSource(source, await listFiles(source), await hashSource(source)));
    expect(await through(Readable.from(parts), "docker/Dockerfile")).toEqual({
      "docker/Dockerfile": [0o644, "## syntax=docker/dockerfile:1\nFROM scratch\n"],
      Dockerfile: [0o644, "# syntax=other\n"],
      [long]: [0o644, "x".repeat(300_000)],
      empty: [0o644, ""],
      link: "empty",
      "run.sh": [0o755, "#!/bin/sh\n"],
    });
  } finally {
    rmSync(context, { recursive: true });
  }
});

test("nothing can replace the Dockerfile after it was checked", async () => {
  const real: Entry = [{ name: "Dockerfile" }, "FROM scratch"],
    evil = "# syntax=evil";
  const link = (name: string, linkname: string): Entry => [{ name, linkname, type: "symlink" }];
  for (const entries of [
    [real, [{ name: "Dockerfile" }, evil]],
    [real, [{ name: "./Dockerfile" }, evil]],
    [real, [{ name: "a/../Dockerfile" }, evil]],
    [real, [{ name: "/Dockerfile" }, evil]],
    [real, [{ name: "a//b" }, evil]],
    [real, [{ name: "../x" }, evil]],
    [real, [{ name: "Dockerfile/" }, evil]],
    [real, [{ name: "folder", type: "directory" }]],
    [real, link("a", "."), [{ name: "a/Dockerfile" }, evil]],
    [link("Dockerfile", "x")],
    [[{ name: "x" }, evil], [{ name: "Dockerfile", linkname: "x", type: "link" }]],
  ] as Entry[][])
    await expect(through(archive(entries)), JSON.stringify(entries)).rejects.toThrow(/source is not usable/);
  // Docker would find these by itself.
  await expect(through(archive([[{ name: "dockerfile" }, evil]]))).rejects.toThrow(/no file Dockerfile/);
  await expect(
    through(archive([link("docker", "real"), [{ name: "real/Dockerfile" }, evil]]), "docker/Dockerfile"),
  ).rejects.toThrow(/no file docker/);
  await expect(through(Readable.from([Buffer.from("not an archive")]))).rejects.toThrow();
  const cut = Buffer.concat(await Array.fromAsync(archive([real, [{ name: "b" }, "b".repeat(9999)]])));
  await expect(through(Readable.from([cut.subarray(0, 60)]))).rejects.toThrow();
});

test("a deploy sends at most four parts at the same time, and an error gives the place back", async () => {
  let now = 0,
    most = 0,
    calls = 0;
  const connection = {
    call: async () => {
      most = Math.max(most, ++now);
      await Bun.sleep(5);
      now--;
      if (++calls % 5 === 0) throw new Error("lost");
      return {};
    },
  } as unknown as Connection;

  const parts = async function* () {
    for (let i = 0; i < 3; i++) yield new Uint8Array(10);
  };

  const ref = { stack: "s", stage: "t", app: "a" };
  await Promise.allSettled(
    Array.from({ length: 12 }, () => uploadSource(connection, ref, parts(), AbortSignal.timeout(5000))),
  );
  await Promise.allSettled(
    Array.from({ length: 6 }, () => uploadSource(connection, ref, parts(), AbortSignal.timeout(5000))),
  );
  expect([now, most]).toEqual([0, 4]);
});
