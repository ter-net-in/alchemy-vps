import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { version } from "../../package.json";

/** Written by `init`. */
interface Config {
  readonly serverId: string;
  /** Loopback port on which Caddy lets hostd check a version before visitors can reach it. */
  readonly checkPort: number;
  /** Only when Caddy runs in a container: its name, and where its Caddyfile is on the server. */
  readonly caddy?: { readonly container: string; readonly file: string };
}

export const CONFIG_FILE = "/etc/avps/config.json";
if (!existsSync(CONFIG_FILE)) throw new Error(`${CONFIG_FILE} is missing. Run \`alchemy-vps init\` first.`);
export const config = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Config;

export const ROOT = "/var/lib/avps";
export const SNAPSHOTS = `${ROOT}/snapshots`;
export const SOCKET = "/run/avps/hostd.sock";
export const ROUTES = "/etc/caddy/avps/managed.caddy";
export const VERSION = version;
export const LEASE_MS = Number(process.env.AVPS_LEASE_MS ?? 60_000);
/** Crash injection for our own tests. Never set by `init`. */
export const TESTING = process.env.AVPS_TESTING === "1";

process.umask(0o077);
mkdirSync(SNAPSHOTS, { recursive: true, mode: 0o700 });
