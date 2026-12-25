// Builds images from Dockerfiles. The running apps come first: builds run one at a time, with low priority, and are
// stopped before they use up the memory or the disk.
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { posix } from "node:path";
import { Readable } from "node:stream";
import type { BuildView, StartBuild } from "../protocol.ts";
import { BadSource, plainSource } from "./build-source.ts";
import { ROOT } from "./config.ts";
import { docker, DOCKER_ROOT, forgetBuiltImages, hasBuiltImage } from "./docker.ts";
import { step } from "./failpoints.ts";
import { cacheOf } from "./grants.ts";
import { elapsed, lock, log, Refused, sh } from "./util.ts";

/** No dash: systemd would read that as a slice inside another one, and BuildKit would not find the limits. */
const SLICE = "avpsbuild.slice";
const SLICE_FILES = `/sys/fs/cgroup/${SLICE}`;
const UPLOADS = `${ROOT}/uploads`;
const HOME = `${ROOT}/docker`;
const GB = 1024 ** 3;
const MAX_SOURCE = 2 * GB;
const LIMIT_MS = 30 * 60_000;
const UNUSED_MS = 60 * 60_000;
/** Below this, nothing new starts. Below half of it, a running build is stopped. */
const FREE_DISK = 1 * GB;

/** Only for the hostd that serves requests: the take-over command loads this file too, while a deploy may be sending its source. */
export function begin() {
  rmSync(UPLOADS, { recursive: true, force: true }); // left by a crash; the client sends it again
  for (const dir of [UPLOADS, HOME]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  setInterval(() => void sweep().catch((e: Error) => log("cleaning up builds:", e.message)), UNUSED_MS).unref();
}

interface Build {
  state: "waiting" | "building" | "ready" | "failed";
  step: string;
  error: string | null;
  ended: Promise<void>;
}

/** By source hash. Only in memory: after a restart the client finds nothing and starts again. */
const builds = new Map<string, Build>();
const uploads = new Map<string, number>(); // file name -> last used
const queue = lock();

const freeDisk = (path: string) => {
  const s = statfsSync(path);
  return s.bavail * s.bsize;
};

const inGb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;

const assertHash = (source: string) => {
  if (!/^(g[0-9a-f]{32}-)?[0-9a-f]{64}$/.test(source)) throw new Refused(400, "this is not a source hash");
};

const view = (b: Build): BuildView => ({ state: b.state, step: b.step, error: b.error });

/** What the server has for this source. A failed build is started again when someone asks for it again. */
export async function find(source: string): Promise<BuildView> {
  assertHash(source);
  const b = builds.get(source);
  if (b && (b.state === "waiting" || b.state === "building")) return view(b);
  if (await hasBuiltImage(source)) {
    used.set(source, elapsed());
    return { state: "ready", step: "", error: null };
  }
  if (freeDisk(DOCKER_ROOT) < FREE_DISK) await emptyCache();
  return { state: "missing", step: "", error: null };
}

/** Docker's build cache only saves time, so it can always go. */
const emptyCache = () => docker("POST", "/build/prune?all=true").then(() => log("removed Docker's build cache"));

export async function waitFor(source: string, ms: number): Promise<BuildView> {
  const b = builds.get(source);
  if (!b) return find(source);
  await Promise.race([b.ended, Bun.sleep(ms)]);
  return view(b);
}

// ---------------------------------------------------------------- receiving the source

const fileOf = (upload: string) => {
  if (!/^[0-9a-f-]{36}$/.test(upload)) throw new Refused(400, "this is not an upload");
  return `${UPLOADS}/${upload}`;
};

/** Parts come in order. A part whose answer was lost can be sent again. */
export function receive(upload: string, at: number, part: Uint8Array) {
  const file = fileOf(upload);
  const size = existsSync(file) ? statSync(file).size : 0;
  if (!Number.isSafeInteger(at) || at < 0 || at > size)
    throw new Refused(410, "the server no longer has the beginning of this upload");
  if (at + part.length > MAX_SOURCE)
    throw new Refused(
      413,
      `the source is larger than ${inGb(MAX_SOURCE)}. Leave out what the build does not need with a .dockerignore.`,
    );
  if (freeDisk(ROOT) - part.length < FREE_DISK)
    throw new Refused(
      507,
      `the server has only ${inGb(freeDisk(ROOT))} of free disk space left; a build needs at least ${inGb(FREE_DISK)}`,
    );
  if (!size) writeFileSync(file, "", { mode: 0o600 });
  else if (at < size) truncateSync(file, at);
  appendFileSync(file, part);
  uploads.set(upload, elapsed());
}

const drop = (upload: string) => {
  uploads.delete(upload);
  rmSync(fileOf(upload), { force: true });
};

/** Give a site release its own copy of an upload. A repeated PUT must not change it during extraction. */
export function checkUpload(upload: string, limit: number) {
  const file = fileOf(upload);
  if (!uploads.has(upload) || !existsSync(file)) throw new Refused(410, "the server no longer has this upload");
  if (statSync(file).size > limit) throw new Refused(413, "the archive is too large for this static site");
}

export function takeUpload(upload: string) {
  const file = `${UPLOADS}/.site-${crypto.randomUUID()}`;
  renameSync(fileOf(upload), file);
  uploads.delete(upload);
  return file;
}

export async function start(o: StartBuild): Promise<BuildView> {
  assertHash(o.source);

  const bad = (what: string) => {
    throw new Refused(400, what);
  };

  if (!/^[^/\0-\x1f][^\0-\x1f]*$/.test(o.dockerfile) || o.dockerfile.split("/").includes(".."))
    bad("the Dockerfile must be inside the source");
  if (o.target !== undefined && !/^[\w][\w.-]*$/.test(o.target)) bad(`"${o.target}" is not the name of a build stage`);
  for (const [k, v] of Object.entries(o.args)) {
    if (cacheOf(o.source) && /^BUILDKIT_/i.test(k)) bad("BUILDKIT_ arguments are reserved for the server");
    if (!/^[A-Za-z_]\w*$/.test(k) || typeof v !== "string") bad(`"${k}" is not a build argument with a text value`);
  }
  const file = fileOf(o.upload);
  if (!existsSync(file)) throw new Refused(410, "the server no longer has this upload");
  uploads.set(o.upload, elapsed());
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) hash.update(chunk);
  if (hash.digest("hex") !== o.sha256) {
    drop(o.upload);
    throw new Refused(410, "the upload is damaged");
  }

  // Another deploy may have sent the same source. No waiting between this check and `builds.set`, or both would build.
  const ready = await hasBuiltImage(o.source);
  const other = builds.get(o.source);
  if (ready || other?.state === "waiting" || other?.state === "building") {
    drop(o.upload);
    return find(o.source);
  }
  const b: Build = {
    state: "waiting",
    step: [...builds.values()].some((x) => x.state === "waiting" || x.state === "building")
      ? "waiting for another build"
      : "",
    error: null,
    ended: Promise.resolve(),
  };
  builds.set(o.source, b);
  b.ended = queue(() => run(o, b))
    .then(
      () => {
        b.state = "ready";
      },
      (e: Error) => {
        [b.state, b.error] = ["failed", e.message];
      },
    )
    .then(() => {
      log(`build ${o.source.slice(0, 12)}: ${b.state}`); // not its output: that can hold anything
      drop(o.upload);
      used.set(o.source, elapsed());
    });
  return view(b);
}

// ---------------------------------------------------------------- building

const field = (file: string, name: string) =>
  Number(readFileSync(file, "utf8").match(new RegExp(`^${name}:?\\s+(\\d+)`, "m"))?.[1] ?? 0);

/** A build gets most of the memory that is free now, and nothing that the apps are using. */
async function limitMemory() {
  const max = Math.max(
    256 * 1024 ** 2,
    Math.floor((field("/proc/meminfo", "MemAvailable") * 1024 * 0.8) / 4096) * 4096,
  );
  await sh("systemctl", "start", SLICE);
  await sh("systemctl", "set-property", "--runtime", SLICE, `MemoryMax=${max}`, "MemorySwapMax=0");
  if (readFileSync(`${SLICE_FILES}/memory.max`, "utf8").trim() !== String(max))
    throw new Error("the memory limit for builds does not work on this server");
  return max;
}

async function run(o: StartBuild, b: Build) {
  if (freeDisk(DOCKER_ROOT) < FREE_DISK)
    throw new Error(
      `the server has only ${inGb(freeDisk(DOCKER_ROOT))} of free disk space left; a build needs at least ${inGb(FREE_DISK)}`,
    );
  const memory = await limitMemory();
  const kills = field(`${SLICE_FILES}/memory.events`, "oom_kill");
  [b.state, b.step] = ["building", "starting"];
  await step("build", async () => {});

  const cache = cacheOf(o.source),
    dockerfile = posix.normalize(o.dockerfile);
  const source = cache && plainSource(createReadStream(fileOf(o.upload)), dockerfile);
  const p = Bun.spawn(
    [
      "docker",
      "buildx",
      "build",
      "--progress=plain",
      "--pull",
      "--provenance=false",
      `--cgroup-parent=${SLICE}`,
      `--file=${dockerfile}`,
      `--tag=avps-build:${o.source}`,
      ...(o.target ? [`--target=${o.target}`] : []),
      ...Object.entries({ ...o.args, ...cache }).map(([k, v]) => `--build-arg=${k}=${v}`),
      "-",
    ],
    {
      stdin: source ? (Readable.toWeb(source.tar) as unknown as ReadableStream) : Bun.file(fileOf(o.upload)),
      stdout: "ignore",
      stderr: "pipe",
      env: { PATH: process.env.PATH!, HOME, DOCKER_CONFIG: HOME, BUILDX_BUILDER: "default" },
    },
  );

  let stopped = "";

  const stop = (why: string) => {
    if (stopped) return;
    stopped = why;
    p.kill("SIGTERM");
    setTimeout(() => p.kill("SIGKILL"), 10_000).unref();
  };

  source?.done.catch((e: Error) => {
    if (e instanceof BadSource) stop(e.message);
  });
  const began = elapsed();
  const watch = setInterval(() => {
    if (freeDisk(DOCKER_ROOT) < FREE_DISK / 2) stop("it was filling the disk of the server");
    if (elapsed() - began > LIMIT_MS) stop(`it took longer than ${LIMIT_MS / 60_000} minutes`);
  }, 1000);

  const last: string[] = [];

  const line = (text: string) => {
    const clean = text
      .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
      .replace(/[\0-\x08\x0b-\x1f\x7f]/g, "")
      .trimEnd()
      .slice(0, 300);
    if (!clean) return;
    if (/^#\d+ \[/.test(clean)) b.step = clean.replace(/^#\d+ /, "");
    if (last.push(clean) > 30) last.shift();
  };

  try {
    let rest = "";
    for await (const text of p.stderr.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + text).split(/[\r\n]+/);
      rest = lines.pop()!.slice(-1000);
      lines.forEach(line);
    }
    line(rest);
    const code = await p.exited;
    const outOfMemory = field(`${SLICE_FILES}/memory.events`, "oom_kill") > kills;
    const why =
      stopped ||
      (outOfMemory
        ? `it needed more memory than the ${inGb(memory)} that were free`
        : code !== 0
          ? ""
          : source && !source.complete
            ? "its source did not arrive whole"
            : undefined);
    if (why === undefined) return;
    // A step can hide that one of its programs was killed. Such an image may be incomplete.
    if (code === 0) await forgetBuiltImages((source) => source === o.source);
    // The broken step is in Docker's cache now, and a second try would simply use it.
    if (code === 0 || freeDisk(DOCKER_ROOT) < FREE_DISK) await emptyCache();
    throw new Error(`the build failed${why && `: ${why}`}\n${last.join("\n")}`);
  } finally {
    clearInterval(watch);
    source?.close();
  }
}

// ---------------------------------------------------------------- cleaning up

const used = new Map<string, number>(); // source -> last used
const firstSeen = elapsed();

/** Kept releases have their own tag, so this only removes what no release uses. */
export async function sweep(unusedMs = UNUSED_MS) {
  const old = (at: number) => elapsed() - at >= unusedMs;
  for (const [upload, at] of uploads) if (old(at)) drop(upload);
  for (const [source, b] of builds)
    if (b.state !== "waiting" && b.state !== "building" && old(used.get(source) ?? firstSeen)) builds.delete(source);
  await forgetBuiltImages((source) => !builds.has(source) && old(used.get(source) ?? firstSeen));
}
