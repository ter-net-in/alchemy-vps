// Shared by the read-only jobs and the writer. Only Node built-ins here.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface Versions {
  alchemy: string;
  effect: string;
}

export interface Proposal extends Versions {
  lock: string;
}

export const exact = (v: unknown): v is string =>
  typeof v === "string" &&
  /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})(-(alpha|beta|rc)\.(0|[1-9]\d{0,7}))?$/.test(v);

export const manifests = ["package.json", "examples/github-actions/package.json"];

/** Rebuild the manifests from the base checkout. Never accept a patch or path from a test. */
export function updates(root: string, { alchemy, effect }: Versions) {
  if (!exact(alchemy) || !alchemy.startsWith("2.") || !exact(effect))
    throw new Error("Expected exact Alchemy v2 and Effect versions");
  const files: Record<string, string> = {};
  for (const path of manifests) {
    const pkg = JSON.parse(readFileSync(join(root, path), "utf8"));
    const deps = pkg.devDependencies ?? pkg.dependencies;
    Object.assign(deps, { alchemy, effect, "@effect/platform-bun": effect, "@effect/platform-node": effect });
    if (pkg.peerDependencies) Object.assign(pkg.peerDependencies, { alchemy, effect });
    files[path] = JSON.stringify(pkg, null, 2) + "\n";
  }
  return files;
}

// Both downloads are raw single files in separate empty directories outside the checkout.
export function artifact(dir: string, max: number) {
  const names = readdirSync(dir);
  if (names.length !== 1) throw new Error("Expected a single file");
  const file = join(dir, names[0]!);
  const info = lstatSync(file);
  if (!info.isFile() || info.size > max) throw new Error("Invalid artifact");
  return readFileSync(file, "utf8");
}

export const digest = (s: string) => createHash("sha256").update(s).digest("hex");

export function proposal(dir: string, expected: string) {
  // Pin the bytes from the resolver, even if a compromised test job replaces an artifact.
  const text = artifact(dir, 2_000_000);
  if (digest(text) !== expected) throw new Error("The proposed lockfile changed after resolution");
  const p: Proposal = JSON.parse(text);
  if (!exact(p.alchemy) || !p.alchemy.startsWith("2.") || !exact(p.effect) || typeof p.lock !== "string" || !p.lock)
    throw new Error("Invalid proposal");
  return p;
}

export const checks = {
  types: "TypeScript (bunx tsc --noEmit)",
  guard: "Version guard (test/versions.test.ts)",
  upgrade: "Upgrade from the pinned versions (test/upgrade.ts)",
  alchemy: "Alchemy CLI (test/alchemy.ts)",
  source: "Dockerfile builds (test/source.ts)",
};

export type Outcome = keyof typeof checks | "pass";

export function outcome(text: string): Outcome {
  if (text !== "pass" && !Object.hasOwn(checks, text)) throw new Error("Invalid test result");
  return text as Outcome;
}
