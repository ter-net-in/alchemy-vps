// The laptop's or CI's part of a build: send the source if the server needs it, and wait.
import { createHash } from "node:crypto";
import { HostdRefused, type Connection } from "./connection.ts";
import { listFiles, packSource, type DockerfileSource } from "./context.ts";
import type { AppRef, BuildView, StartBuild } from "./protocol.ts";

const size = (bytes: number) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} kB` : `${(bytes / 1e6).toFixed(1)} MB`);

export interface Listener {
  readonly note: (text: string) => void;
  readonly warn: (text: string) => void;
}

/** A deploy handles all its resources at the same time. On a slow line, more parts at once would only wait for each other. */
let free = 4;
const waiting: (() => void)[] = [];

async function inTurn<T>(send: () => Promise<T>) {
  if (free) free--;
  else await new Promise<void>((ok) => waiting.push(ok));
  try {
    return await send();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else free++;
  }
}

/** Builds and static sites use the same resumable upload. */
export async function uploadSource(
  connection: Connection,
  ref: AppRef,
  parts: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
) {
  const where = `stack=${encodeURIComponent(ref.stack)}&stage=${encodeURIComponent(ref.stage)}`;
  const upload = crypto.randomUUID();
  const sha256 = createHash("sha256");
  let at = 0;
  for await (const part of parts) {
    await inTurn(() => connection.call("PUT", `/builds/upload?${where}&upload=${upload}&at=${at}`, part, { signal }));
    sha256.update(part);
    at += part.length;
  }
  return { upload, sha256: sha256.digest("hex"), sent: size(at) };
}

/** Makes sure that the server has an image for this source. */
export async function ensureBuilt(
  connection: Connection,
  ref: AppRef,
  source: DockerfileSource,
  hash: string,
  { note, warn }: Listener,
  signal: AbortSignal,
): Promise<void> {
  const where = `stack=${encodeURIComponent(ref.stack)}&stage=${encodeURIComponent(ref.stage)}`;
  const post = (path: string, body: unknown) =>
    connection.call<BuildView>("POST", `/builds/${path}?${where}`, body, { signal });

  const send = async () => {
    const listing = await listFiles(source);
    if (listing.surprising.length)
      warn(
        `sending ${listing.surprising.length} files that git ignores, because .dockerignore does not leave them out: ${listing.surprising.slice(0, 5).join(", ")}${listing.surprising.length > 5 ? ", ..." : ""}`,
      );
    note(`sending ${listing.entries.length} files to the server`);
    const { upload, sha256, sent } = await uploadSource(connection, ref, packSource(source, listing, hash), signal);
    note(`sent ${sent}; building`);
    const start: StartBuild = {
      source: hash,
      upload,
      sha256,
      dockerfile: (source.dockerfile ?? "Dockerfile").replace(/^(\.\/)+/, ""),
      target: source.target,
      args: source.args ?? {},
    };
    return post("start", start);
  };

  for (let tries = 0; ; tries++) {
    let build = await post("find", { source: hash });
    if (build.state === "missing") {
      // The server forgets a build when it restarts. Then everything is sent again, but not for ever.
      if (tries >= 3) throw new Error("the server lost this build three times; see `journalctl -u avps-hostd` there");
      try {
        build = await send();
      } catch (e) {
        if (e instanceof HostdRefused && e.status === 410) continue;
        throw e;
      }
    }
    for (
      let last = "";
      build.state === "waiting" || build.state === "building";
      build = await post("wait", { source: hash })
    )
      if (build.step && build.step !== last) note((last = build.step));
    if (build.state === "ready") return;
    if (build.state === "failed") throw new Error(build.error ?? "the build failed");
  }
}
