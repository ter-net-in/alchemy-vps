// Only the resolver downloads registry metadata and builds a proposed lockfile.
// It runs no candidate code, and is finished before the test job starts.
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../package.json";
import { digest, exact, updates, type Versions } from "./files.ts";

interface Metadata {
  "dist-tags": Record<string, string>;
  versions: Record<string, { peerDependencies?: Record<string, string> }>;
}

async function npm(name: string): Promise<Metadata> {
  const response = await fetch("https://registry.npmjs.org/" + encodeURIComponent(name), {
    headers: { Accept: "application/vnd.npm.install-v1+json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`npm returned ${response.status} for ${name}`);
  return (await response.json()) as Metadata;
}

// Bun treats a wholly unparseable range as *. Reject unfamiliar syntax instead of guessing.
function accepts(version: string, range: string) {
  const part = /^(?:[~^]|[<>]=?|=)?(?:v?\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[\w.-]+)?$/;
  if (
    typeof range !== "string" ||
    !range.split("||").every((group) =>
      group
        .trim()
        .split(/\s+/)
        .every((s) => part.test(s)),
    )
  )
    throw new Error("Unrecognized Effect peer range. Check the release by hand.");
  return Bun.semver.satisfies(version, range);
}

export async function newest(current: Versions, get = npm, rehearse = false): Promise<Versions | undefined> {
  const registry = await get("alchemy");
  const tags = registry["dist-tags"];
  // v2 moved from next to latest. A stale prerelease tag must never roll us back.
  const versions = [tags.latest, tags.next, tags.beta, tags.rc].filter(exact).filter((v) => v.startsWith("2."));
  const alchemy = versions.sort(Bun.semver.order).at(-1);
  if (!alchemy) throw new Error("No recognized Alchemy v2 release tag on npm");
  const order = Bun.semver.order(alchemy, current.alchemy);
  if (order < 0 || (order === 0 && !rehearse)) return;
  const peers = registry.versions[alchemy]?.peerDependencies;
  if (!peers?.effect) throw new Error("Alchemy has no Effect peer range. Check the release by hand.");
  const names = ["effect", "@effect/platform-bun", "@effect/platform-node"];
  const packages = await Promise.all(names.map(get));
  const effect = Object.keys(packages[0]!.versions)
    .filter(exact)
    .filter((v) =>
      packages.every((pkg, i) => {
        const info = pkg.versions[v];
        const range = peers[names[i]!] ?? peers.effect!;
        return (
          info && accepts(v, range) && (!info.peerDependencies?.effect || accepts(v, info.peerDependencies.effect))
        );
      }),
    )
    .sort(Bun.semver.order)
    .at(-1);
  if (!effect)
    throw new Error(`No published Effect and platform packages match alchemy@${alchemy}. Check npm and retry.`);
  return { alchemy, effect };
}

export function prepare(versions: Versions, root: string, temp: string) {
  // Resolve only, in an empty directory with the existing lock as a starting point.
  const dir = mkdtempSync(join(temp, "resolve-"));
  try {
    writeFileSync(join(dir, "package.json"), updates(root, versions)["package.json"]!);
    copyFileSync(join(root, "bun.lock"), join(dir, "bun.lock"));
    execFileSync("bun", ["install", "--lockfile-only", "--ignore-scripts"], { cwd: dir, stdio: "inherit" });
    return { ...versions, lock: readFileSync(join(dir, "bun.lock"), "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const versions = await newest(manifest.peerDependencies, npm, process.env.REHEARSE === "true");
  if (!versions) console.log("No newer Alchemy v2 release.");
  else {
    console.log("Checking", versions);
    const dir = process.env.RUNNER_TEMP ?? "test/work";
    mkdirSync(dir, { recursive: true });
    const data = JSON.stringify(prepare(versions, ".", dir));
    writeFileSync(join(dir, "proposal.json"), data);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `digest=${digest(data)}\n`);
    else console.log("Proposal digest", digest(data));
  }
}
