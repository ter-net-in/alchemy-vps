// The owner's Caddy: installed on the server, or in a container that uses the server's network. In a container it reads
// its files through mounts, so the same file can have two paths.
import { dlopen } from "bun:ffi";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { config } from "./config.ts";
import { docker } from "./docker.ts";
import { gap } from "./failpoints.ts";
import { elapsed, Refused, sh, shWith, writeDurably } from "./util.ts";

const INSIDE = "/etc/caddy/Caddyfile";
const container = config.caddy?.container;
/** The owner's Caddyfile, as a path on the server. */
export const CADDYFILE = config.caddy?.file ?? INSIDE;

const inContainer = (...cmd: string[]) =>
  (container ? ["docker", "exec", container, ...cmd] : cmd) as [string, ...string[]];

/** A Caddyfile can use variables ({$NAME}) that only Caddy's own service has. `docker exec` has those of the container. */
async function variables(): Promise<Record<string, string | undefined>> {
  if (container) return process.env;
  const state = await sh("systemctl", "show", "caddy", "-p", "ActiveState,MainPID");
  let text = "";
  try {
    text = readFileSync(
      `/proc/${/^ActiveState=active$/m.test(state) ? /^MainPID=(\d+)$/m.exec(state)?.[1] : 0}/environ`,
      "utf8",
    );
  } catch {
    throw new Error("caddy is not running");
  }
  const { NOTIFY_SOCKET: _, ...own } = Object.fromEntries(
    text
      .split("\0")
      .filter(Boolean)
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  return { ...process.env, ...own };
}

async function caddy(command: string, input?: string) {
  for (const until = elapsed() + 15_000; ; await Bun.sleep(200)) {
    try {
      const flags = ["--config", input === undefined ? INSIDE : "-", "--adapter", "caddyfile"];
      // Paths in a text without a file are relative to where the command runs.
      return container
        ? await shWith({ input }, "docker", "exec", "-i", "-w", "/etc/caddy", container, "caddy", command, ...flags)
        : await shWith({ input, cwd: "/etc/caddy", env: await variables() }, "caddy", command, ...flags);
    } catch (e) {
      const why = (e as Error).message.replace(/^docker failed/, "caddy failed");
      // It is just starting again.
      if (elapsed() > until || !/ is restarting| is not running|failed: 137$/.test(why)) throw new Error(why);
    }
  }
}

/** What Caddy makes of its files, or of this text instead of the Caddyfile. It can hold secrets of the owner, so never log it. */
export const adapt = async (text?: string) => JSON.parse(await caddy("adapt", text));

export const reload = async () => {
  await caddy("reload");
};

/** For the crash tests: as if Caddy died by itself. `docker kill` would also tell Docker to leave it dead. */
export async function crash() {
  if (container) {
    const pid = (await docker("GET", `/containers/${container}/json`)).body.State.Pid as number;
    if (pid) process.kill(pid, "SIGKILL"); // 0: it is down already
  } else await sh("systemctl", "kill", "-s", "KILL", "caddy");
}

// ---------------------------------------------------------------- the owner's files. Only `take-over` uses these, as root

interface Mount {
  Source: string;
  Destination: string;
}

let mounts: Mount[] | undefined;

const swap = (path: string, from: keyof Mount, to: keyof Mount) => {
  const under = mounts!
    .filter((m) => path === m[from] || path.startsWith(`${m[from]}/`))
    .sort((a, b) => b[from].length - a[from].length)[0];
  return under && under[to] + path.slice(under[from].length);
};

/** From Caddy's path to the path on the server, or undefined for a file that only exists in the container. */
export const onServer = (path: string) => (container ? swap(path, "Destination", "Source") : path);

export const toCaddy = (path: string) => (container ? swap(path, "Source", "Destination")! : path);

export async function openFiles() {
  if (!container) return;
  mounts = (await docker("GET", `/containers/${container}/json`)).body.Mounts as Mount[];
  // One file that is mounted by itself is not followed when somebody replaces it: Caddy keeps the old one.
  // Somebody may edit it between the two looks, so look again before saying so.
  for (
    let tries = 0;
    (await sh(...inContainer("cat", INSIDE))) !== readFileSync(CADDYFILE, "utf8");
    await Bun.sleep(200)
  )
    if (++tries === 5)
      throw new Refused(
        409,
        `Caddy still reads an older ${CADDYFILE}, because that file was replaced after its container started. Restart ${container} first`,
      );
}

/**
 * Changes a file of the owner. On the server itself the new file replaces the old one in one step. For a container that
 * would go unnoticed, so there the text is written into the same file, with a note to finish that after a crash.
 * Other programs edit these files too: `text` is only written if the file still is what it was made from.
 */
export function rewrite(path: string, was: string, text: string) {
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
  const same = () => contents(fd).equals(Buffer.from(was));
  const edited = () => new Refused(409, `another program changed ${path} at the same moment. Run this again`);

  const unchanged = () => {
    if (statSync(path).ino !== fstatSync(fd).ino || !same()) throw edited();
    gap();
  };

  try {
    if (!container) {
      const { mode, uid, gid } = fstatSync(fd);
      writeDurably(path, text, mode & 0o777, { uid, gid }, unchanged);
      // An edit since that check went into the old file. Somebody who just opened it gets the time to write.
      Bun.sleepSync(20);
      hold(fd);
      if (same()) return;
      writeDurably(path, contents(fd).toString(), mode & 0o777, { uid, gid });
      throw edited();
    }
    writeDurably(noteOf(path), JSON.stringify({ old: was, next: text }), 0o600);
    hold(fd);
    try {
      unchanged();
    } catch (e) {
      rmSync(noteOf(path));
      throw e;
    }
    overwrite(fd, Buffer.from(text));
    rmSync(noteOf(path));
  } finally {
    closeSync(fd);
  }
}

/**
 * Waits until no other program has this file open. After that, a program that opens it waits until we close it: a "lease"
 * of Linux, see F_SETLEASE(2const). Where that is not possible we go on after a second, with only the check before the write.
 */
function hold(fd: number) {
  const { fcntl } = dlopen("libc.so.6", { fcntl: { args: ["int", "int", "int"], returns: "int" } }).symbols;
  const F_SETSIG = 10,
    F_SETLEASE = 1024,
    F_WRLCK = 1,
    SIGURG = 23;
  fcntl(fd, F_SETSIG, SIGURG); // tells us that somebody waits. The usual signal for that would end this program
  for (let tries = 0; fcntl(fd, F_SETLEASE, F_WRLCK) !== 0 && tries < 50; tries++) Bun.sleepSync(20);
}

function contents(fd: number) {
  const bytes = Buffer.alloc(fstatSync(fd).size);
  return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0));
}

const noteOf = (path: string) => path.replace(/[^/]+$/, ".$&.avps-change"); // hidden: an import of the folder skips it

function overwrite(fd: number, bytes: Buffer) {
  for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at, at);
  ftruncateSync(fd, bytes.length);
  fsyncSync(fd);
}

/** Finishes a change that was interrupted, unless the owner has edited the file since then. */
export function finishRewrite(path: string) {
  if (!existsSync(noteOf(path))) return;
  const note = JSON.parse(readFileSync(noteOf(path), "utf8")) as { old: string; next: string };
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    hold(fd);
    const [now, old, next] = [contents(fd), Buffer.from(note.old), Buffer.from(note.next)];
    let same = 0;
    while (same < now.length && now[same] === next[same]) same++;
    if (!now.subarray(same).equals(old.subarray(same)) && !now.equals(next))
      throw new Refused(
        409,
        `a change to ${path} was interrupted, and the file was edited after that. Check it, then delete ${noteOf(path)}`,
      );
    overwrite(fd, next);
  } finally {
    closeSync(fd);
  }
  rmSync(noteOf(path));
}
