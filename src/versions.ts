// Nothing here may import Alchemy or Effect: start.ts uses it when they cannot be loaded.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import manifest from "../package.json" with { type: "json" };

const tested = manifest.peerDependencies;
let warned = false;

// Bun includes ES modules in require.cache. A linked provider, the stack and the
// CLI can each have their own dependencies. Resolving from any one misses the others.
function loadedVersions() {
  const versions = { alchemy: new Set<string>(), effect: new Set<string>() };
  const seen = new Set<string>();
  for (const file of Object.keys(createRequire(import.meta.url).cache)) {
    // Only installed packages. The project itself can have any name, and comments in its package.json.
    const [, dir, name] = /^(.*[\\/]node_modules[\\/](alchemy|effect))[\\/]/.exec(file) ?? [];
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    versions[name as "alchemy" | "effect"].add(
      JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version ?? "unknown",
    );
  }
  return versions;
}

/** What to tell the user, or undefined with the versions that we tested. */
export function mismatch() {
  const loaded = loadedVersions();
  const found = (["alchemy", "effect"] as const).flatMap((name) => {
    const versions = loaded[name];
    if (versions.size === 1 && versions.has(tested[name])) return [];
    return versions.size ? [...versions].map((v) => `${name}@${v}`) : [`no verifiable ${name} version`];
  });
  if (found.length)
    return `alchemy-vps found ${found.join(", ")}. Use Bun with alchemy@${tested.alchemy} and effect@${tested.effect}.`;
}

/** Alchemy prints the message of such an error as it is, without a stack. The same symbol as its UserFacingError. */
export const forUser = (message: string) =>
  Object.assign(new Error(message), { [Symbol.for("alchemy/UserFacingError")]: true });

/** Called when the stack constructs a host, before even the state store's version probe. */
export function checkVersions(readOnly: boolean) {
  const found = mismatch();
  if (!found) return;
  const message = `${found} Set ALCHEMY_VPS_ALLOW_UNTESTED=1 to continue at your own risk.`;
  if (!readOnly && process.env.ALCHEMY_VPS_ALLOW_UNTESTED !== "1") throw forUser(message);
  if (!warned) console.warn(`Warning: ${message}`);
  warned = true;
}
