import { readFileSync } from "node:fs";
import type { SshTarget } from "../connection.ts";
import { asRoot } from "./owner.ts";
import { confirm, Stop } from "./terminal.ts";

export async function grants(target: SshTarget, file: string | undefined, dry: boolean, yes: boolean) {
  const text = file ? readFileSync(file, "utf8") : undefined;
  const { before, next, version, omitted, missing } = await asRoot<{
    before?: object;
    next?: object;
    version: string;
    omitted?: { stack: string; stage: string }[];
    missing: boolean;
  }>(target, "grants", { text });
  if (before) console.log(JSON.stringify(before, null, 2));
  else
    console.log(
      missing
        ? "The grants file is missing. Deploys are blocked."
        : "This server has no grants file. Deploy keys share access.",
    );
  if (!file) return;
  console.log(
    "The new grants replace the whole file. Only listed stages with a matching ALCHEMY_VPS_TOKEN can deploy.",
  );
  console.log(JSON.stringify(next, null, 2));
  if (omitted?.length) {
    console.log("These registered stages will keep running but cannot deploy with the new grants.");
    for (const { stack, stage } of omitted) console.log(`  ${stack}/${stage}`);
  }
  if (dry) return;
  if (!yes && !(await confirm("Set these grants?"))) throw new Stop("Nothing was changed.");
  await asRoot(target, "grants", { text, expected: version });
  console.log("Grants saved. Running apps keep their current settings.");
}
