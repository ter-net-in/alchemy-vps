// Crash injection for our own tests. Does nothing unless hostd was started with AVPS_TESTING=1.
import { crash } from "./caddy.ts";
import { TESTING } from "./config.ts";
import { db } from "./db.ts";

let armed: { at: string; action: string } | undefined;
let resume: (() => void) | undefined;
let pausedAt: string | null = null;

async function point(at: string) {
  if (!TESTING || armed?.at !== at) return;
  const { action } = armed;
  armed = undefined;
  if (action === "kill-hostd") process.kill(process.pid, "SIGKILL");
  if (action === "power-loss") await Bun.write("/proc/sysrq-trigger", "b"); // resets the machine without flushing disks
  if (action === "kill-caddy") await crash().catch(() => {});
  if (action === "kill-docker") Bun.spawnSync(["systemctl", "kill", "-s", "KILL", "docker"]);
  if (action === "pause") {
    pausedAt = at;
    await new Promise<void>((r) => (resume = r));
    pausedAt = null;
  }
  if (action === "kill-hostd" || action === "power-loss") await Bun.sleep(60_000);
}

/** One step of an operation. Every step can be repeated safely. */
export async function step<T>(name: string, run: () => Promise<T> | T): Promise<T> {
  await point(`before:${name}`);
  const result = await run();
  await point(`after:${name}`);
  return result;
}

export function debug(path: string, body: any): Response | undefined {
  if (!TESTING) return undefined;
  if (path === "/debug/failpoint") {
    armed = body?.at ? body : undefined;
    return Response.json({ ok: true });
  }
  if (path === "/debug/resume") {
    resume?.();
    return Response.json({ ok: true });
  }
  if (path === "/debug/paused") return Response.json({ at: pausedAt, armed: armed ?? null });
  if (path === "/debug/sql") return Response.json(db.query(body.query).all());
  if (path === "/debug/requests") return Response.json(requests);
  return undefined;
}

const requests: { client: string; method: string; path: string; status: number; at: number }[] = [];

export function seen(client: string, method: string, path: string, status: number) {
  if (TESTING) requests.push({ client, method, path, status, at: performance.now() });
}

/** For the test with another program that edits a file while we write it: gives it that many milliseconds. */
export const gap = () => {
  if (TESTING && process.env.AVPS_GAP) Bun.sleepSync(Number(process.env.AVPS_GAP));
};
