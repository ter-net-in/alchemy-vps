import { readFileSync } from "node:fs";
import type { AppSpec } from "../protocol.ts";
import { db, type Op } from "./db.ts";
import { docker, inspect, specOf } from "./docker.ts";
import { log, Refused, sh } from "./util.ts";

const MiB = 1024 ** 2;

const bytes = (s: string) => Number(s.slice(0, -1)) * (s.endsWith("g") ? 1024 : 1) * MiB;

export function assertLimits({ memory, cpus }: Pick<AppSpec, "memory" | "cpus">) {
  if (memory !== undefined) {
    if (typeof memory !== "string" || !/^[1-9][0-9]{0,8}[mg]$/.test(memory) || bytes(memory) < 6 * MiB)
      throw new Refused(
        400,
        'memory must be a whole number of megabytes or gigabytes, at least "6m", for example "512m" or "1g"',
      );
    const total = Number(readFileSync("/proc/meminfo", "utf8").match(/^MemTotal:\s+(\d+)/m)?.[1]) * 1024;
    if (!(bytes(memory) <= total))
      throw new Refused(400, `memory asks for ${memory} but the server has ${Math.floor(total / MiB)} MiB of RAM`);
  }
  if (cpus !== undefined && (!Number.isFinite(cpus) || cpus < 0.01 || Math.round(cpus * 1000) / 1000 !== cpus))
    throw new Refused(400, "cpus must be a number of at least 0.01 with at most three decimal places");
}

/** Docker can silently discard a limit when the kernel lacks the corresponding controller. */
export async function limitsOf({ memory, cpus }: Pick<AppSpec, "memory" | "cpus">) {
  if (!memory && !cpus) return {};
  const { body: info } = await docker("GET", "/info");
  if (memory && (!info.MemoryLimit || !info.SwapLimit))
    throw new Error("Docker cannot enforce both memory and swap limits on this server");
  if (cpus && (!info.CpuCfsPeriod || !info.CpuCfsQuota))
    throw new Error("Docker cannot enforce CPU limits on this server");
  if (cpus && cpus > info.NCPU) throw new Error(`cpus asks for ${cpus} but the server has ${info.NCPU}`);
  return {
    ...(memory && { Memory: bytes(memory), MemorySwap: bytes(memory) }),
    ...(cpus && { NanoCpus: Math.round(cpus * 1e9) }),
  };
}

// Docker misses kills on a small server and forgets them at a restart. The kernel writes each one in its log, with the container.
const kills = (...options: string[]) => ["journalctl", "-k", "-o", "cat", "-n", "all", ...options];

/** The most likely result of a limit that is too low. Ask before the container is removed. */
export async function outOfMemory(op: Op): Promise<string> {
  const c = await inspect(op).catch(() => undefined);
  if (!c) return "";
  if (!c.State.Running) await Bun.sleep(300); // for the log to arrive
  const logged = await sh(...kills(`--grep=oom-kill:.*${c.Id}`)).catch(() => ""); // it fails if there are none
  if (!logged.includes(c.Id) && !c.State.OOMKilled) return "";
  const { memory } = specOf(op);
  return `. It ran out of memory${memory ? `: its limit is ${memory}` : ""}`;
}

/** Keeps a kill with its release, also when the app is running again. A replay, after hostd was down, changes nothing twice. */
export async function watchMemory() {
  let told = false;
  for (;;) {
    const reader = Bun.spawn(kills("--grep=oom-kill:", "--follow"), {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    try {
      let pending = "";
      const decoder = new TextDecoder();
      for await (const chunk of reader.stdout) {
        const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          const id = line.match(/task_memcg=[^,]*?([0-9a-f]{64})/)?.[1];
          if (!id) continue;
          const { body } = await docker("GET", `/containers/${id}/json`, undefined, [404]);
          const labels = body?.Config?.Labels;
          if (labels?.["avps.op"] && !labels["avps.run"])
            db.query("UPDATE ops SET oom_killed=1 WHERE id=? AND app=?").run(
              Number(labels["avps.op"]),
              labels["avps.app"] ?? "",
            );
        }
      }
      throw new Error("journalctl stopped");
    } catch (e) {
      if (!told) log(`Cannot read the kernel's log of memory kills (${(e as Error).message}). Trying again.`);
      told = true;
    } finally {
      reader.kill();
    }
    await Bun.sleep(5000);
  }
}
