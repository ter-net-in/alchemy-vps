// Runs only on the disposable runner, with a read-only token. The result is one word.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { proposal, updates, type Outcome, type Proposal } from "./files.ts";

export function install(dir: string, p: Proposal) {
  const files = updates(dir, p);
  for (const [file, text] of Object.entries({ ...files, "bun.lock": p.lock })) writeFileSync(join(dir, file), text);
  run(dir, ["bun", "install", "--frozen-lockfile", "--ignore-scripts"]);
}

function passes(cwd: string, args: string[], env = {}) {
  console.log("Running", args.join(" "), "in", cwd);
  const r = spawnSync(args[0]!, args.slice(1), { cwd, env: { ...process.env, ...env }, stdio: "inherit" }); // so a run that hangs shows how far it came
  if (r.error) throw r.error;
  return r.status === 0;
}

function run(cwd: string, args: string[]) {
  if (!passes(cwd, args))
    throw new Error(
      "This machine could not complete the checks, also without the new version. No issue or pull request will be opened. Run it again.",
    );
}

/**
 * A busy port, a failed download or a full disk is not a break. So the new version only gets the blame if it fails twice
 * and the pinned version passes the same test on this machine after that.
 */
export function breaks(candidate: () => boolean, pinned: () => void) {
  if (candidate() || candidate()) return false;
  pinned();
  return true;
}

export function check(candidate: string, p: Proposal): Outcome {
  install(candidate, p);
  if (!passes(candidate, ["bunx", "tsc", "--noEmit"])) return "types";
  if (!passes(candidate, ["bun", "test", "test/versions.test.ts"])) return "guard";

  // Prepare once. Both installations deploy to the very same throwaway machine.
  run(".", ["bash", "test/prepare.sh", "6000"]);
  mkdirSync(join(candidate, "test/work"), { recursive: true });
  for (const file of ["key", "known_hosts"]) copyFileSync("test/work/" + file, join(candidate, "test/work", file));
  const upgrade = ["bun", "test/upgrade.ts"];
  if (
    breaks(
      () => passes(".", upgrade, { UPGRADE_TO: candidate }),
      () => run(".", upgrade),
    )
  )
    return "upgrade";
  // Skip reboot, changing the runner clock, and filling its disk.
  for (const [name, ...tests] of [
    ["alchemy", "1", "2", "3", "4", "6", "7", "8", "10", "11", "12"],
    ["source", "1", "2", "3", "3b", "4", "7", "8", "9"],
  ] as const) {
    const suite = ["bun", `test/${name}.ts`, ...tests];
    if (
      breaks(
        () => passes(candidate, suite),
        () => run(".", suite),
      )
    )
      return name;
  }
  return "pass";
}

if (import.meta.main) {
  if (process.env.GITHUB_ACTIONS !== "true" || process.env.VM_IP !== "127.0.0.1")
    throw new Error("Run only on a disposable GitHub runner");
  const temp = process.env.RUNNER_TEMP!;
  const proposed = proposal(join(temp, "proposed"), process.env.PROPOSAL_DIGEST!);
  const result = check(resolve("../candidate"), proposed);
  if (result !== "pass") console.error(`::error::The ${result} check failed. See the command output above.`);
  writeFileSync(join(temp, "result.txt"), result);
  if (result !== "pass" && process.env.REHEARSE === "true") process.exitCode = 1;
}
