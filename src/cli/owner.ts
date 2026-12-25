import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { SshTarget } from "../connection.ts";
import { bundlePath } from "./init.ts";
import { BUN } from "./server-files.ts";
import { remote } from "./ssh.ts";
import { Stop } from "./terminal.ts";

/** Runs hostd's own code on the server as root. A deploy key cannot do this. */
export async function asRoot<T>(target: SshTarget, action: "take-over" | "grants", command: unknown): Promise<T> {
  if (!existsSync(bundlePath)) throw new Stop("dist/hostd.js is missing. Run `bun run build` first.");
  const hash = createHash("sha256").update(readFileSync(bundlePath)).digest("hex");
  // Another version of hostd may not know this command, and would start as a second server.
  const script = `[ "$(id -u)" = 0 ] && R= || R="sudo -n"; $R true 2>/dev/null || { echo "${action} needs an account that is root or may use sudo without a password" >&2; exit 1; }
[ "$($R sha256sum /opt/avps/hostd.js 2>/dev/null | cut -d" " -f1)" = ${hash} ] || { echo "hostd on this server is missing or has another version. Run \\\`alchemy-vps init\\\` first." >&2; exit 1; }
echo avps-owner
exec $R ${action === "grants" ? "flock /etc/avps " : ""}/opt/avps/bun-${BUN} /opt/avps/hostd.js ${action}`;
  const text = await remote(target, `sh -c '${script.replaceAll("'", `'\\''`)}'`, JSON.stringify(command)).catch(
    (e: Error) => {
      throw new Stop(e.message);
    },
  );
  // A restricted CI key runs cat and returns the request itself, also with exit code zero.
  const lines = text.trim().split("\n");
  if (!lines.includes("avps-owner")) throw new Stop(`${action} needs SSH access as root or with passwordless sudo.`);
  const answer = JSON.parse(lines.at(-1)!) as T & { error?: string };
  if (answer.error) throw new Stop(`${answer.error}.`.replace(/\.\.$/, "."));
  return answer;
}
