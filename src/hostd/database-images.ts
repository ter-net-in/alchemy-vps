import { Refused } from "./util.ts";

const indices = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
];

type Platform = { os: string; architecture: string };
type Tag = { media_type: string; digest?: string; images: Platform[] };

// Hub's tag metadata includes all the platforms without consuming a registry pull. Some older tags lack the digest.
async function lookup(engine: string, tag: string) {
  const signal = AbortSignal.timeout(5500);
  const response = await fetch(`https://hub.docker.com/v2/namespaces/library/repositories/${engine}/tags/${tag}`, {
    signal,
    redirect: "error",
  });
  if (response.status === 404)
    throw new Refused(400, `There is no official image ${engine}:${tag}. Check the full version`);
  if (!response.ok) throw new Error();
  const info = (await response.json()) as Tag;
  if (info.digest !== undefined && info.digest !== null) return info;

  const r = await fetch(`http://docker/distribution/${engine}:${tag}/json`, {
    unix: "/var/run/docker.sock",
    signal,
  } as RequestInit);
  if (!r.ok) throw new Error();
  const { Descriptor, Platforms } = (await r.json()) as {
    Descriptor: { mediaType: string; digest: string };
    Platforms: Platform[];
  };
  return { media_type: Descriptor.mediaType, digest: Descriptor.digest, images: Platforms };
}

export async function resolveImage(engine: string, tag: string) {
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  try {
    const { media_type, digest, images } = await lookup(engine, tag);
    if (!indices.includes(media_type) || typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(digest))
      throw new Refused(409, `No multi-platform index for ${engine}:${tag}. Choose another version`);
    if (!images.some((p) => p.os === "linux" && p.architecture === arch))
      throw new Refused(
        409,
        `The official image ${engine}:${tag} has no build for linux/${arch}. Choose another version`,
      );
    return `${engine}@${digest}`;
  } catch (e) {
    if (e instanceof Refused) throw e;
    throw new Refused(
      409,
      `Could not look up ${engine}:${tag} on Docker Hub. Check access from the server and try again`,
    );
  }
}
