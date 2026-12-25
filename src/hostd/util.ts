import { closeSync, fchmodSync, fchownSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { lastMessage } from "../messages.ts";

/** A request that is refused with a reason the user can act on. */
export class Refused extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Never pass settings of an app here: they can hold secrets. */
export const log = (...args: unknown[]) => console.log(...args);

/** For deadlines. Not the wall clock: that one jumps when the server corrects its time. */
export const elapsed = () => performance.now();

/** Milliseconds since the machine started. Leases use it, because it also survives a restart of hostd. */
const startedAt = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000 - performance.now();
export const uptime = () => Math.round(startedAt + performance.now());
export const bootId = () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();

export const sh = (...cmd: string[]) => shWith({}, ...cmd);
export async function shWith({ input, ...options }: { input?: string; env?: Record<string, string | undefined>; cwd?: string }, ...cmd: string[]) {
  const p = Bun.spawn(cmd, { ...options, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd[0]} failed: ${lastMessage(err).slice(0, 400) || code}`);
  return out;
}

/** Docker does not promise that its own files are on disk when a call returns, so flush them ourselves. */
export const flush = (path: string) => sh("sync", "-f", path);

/** Undo, roll-forward and cleanup must finish, so they are repeated until they do. */
export async function insist(what: string, run: () => Promise<void>) {
  let last = "";
  for (let wait = 500; ; wait = Math.min(wait * 1.5, 10_000)) {
    try { return await run(); } catch (e) {
      const message = (e as Error).message;
      if (message !== last) log(`${what}: ${message}. Trying again.`);
      last = message;
      await Bun.sleep(wait);
    }
  }
}

/** One at a time, in order. */
export function lock() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const next = tail.then(run, run);
    tail = next.catch(() => {});
    return next;
  };
}

/** After a crash the file is either the old one or the new one, never half of it. */
/** `lastCheck` runs right before the new file takes its place. If it throws, nothing changes. */
export function writeDurably(path: string, text: string, mode: number, owner?: { uid: number; gid: number }, lastCheck?: () => void) {
  const temporary = path.replace(/[^/]+$/, ".$&.tmp"); // hidden, so that an import of a whole folder skips it
  // A new file, never one that is there: in a folder of the owner that could be a link to somewhere else.
  rmSync(temporary, { force: true });
  const fd = openSync(temporary, "wx", mode);
  fchmodSync(fd, mode); // the umask would hide the routes from Caddy, which runs as its own user
  writeSync(fd, text);
  if (owner) fchownSync(fd, owner.uid, owner.gid);
  fsyncSync(fd);
  closeSync(fd);
  try { lastCheck?.(); } catch (e) { rmSync(temporary); throw e; }
  renameSync(temporary, path);
  const dir = openSync(path.replace(/\/[^/]+$/, ""), "r");
  fsyncSync(dir);
  closeSync(dir);
}
