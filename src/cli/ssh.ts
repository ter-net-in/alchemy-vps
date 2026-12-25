import { spawn } from "node:child_process";
import { sshArguments, type SshTarget } from "../connection.ts";
import { Stop } from "./terminal.ts";

/** Runs a script on the server. It travels over standard input, so nothing of it shows up in a process list. */
export function remote(
  target: SshTarget,
  command: string,
  input: string | Uint8Array,
  show = false,
  extra: string[] = [],
): Promise<string> {
  return new Promise((done, fail) => {
    const p = spawn("ssh", [...sshArguments(target), ...extra, target.destination, command], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "",
      err = "";
    p.stdout.on("data", (d: Buffer) => {
      out += d;
      if (show) process.stdout.write(d);
    });
    p.stderr.on("data", (d: Buffer) => {
      err += d;
    });
    p.on("error", fail);
    p.on("close", (code) =>
      code === 0 ? done(out) : fail(new Error(err.trim().split("\n").slice(-6).join("\n") || `ssh ended with ${code}`)),
    );
    p.stdin.on("error", () => {});
    p.stdin.end(input);
  });
}

/** SSH itself shows the key of an unknown server and asks. A changed key is always refused. */
export const confirmHostKey = (target: SshTarget) =>
  new Promise<void>((done, fail) => {
    const strict = sshArguments(target).map((a) =>
      a === "BatchMode=yes" ? "BatchMode=no" : a === "StrictHostKeyChecking=yes" ? "StrictHostKeyChecking=ask" : a,
    );
    spawn("ssh", [...strict, target.destination, "true"], { stdio: "inherit" })
      .on("error", fail)
      .on("close", (code) => (code === 0 ? done() : fail(new Error("no connection was made"))));
  });

export async function withHostKey<T>(target: SshTarget, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    if (!/host key verification failed/i.test((e as Error).message)) throw e;
    if (!process.stdin.isTTY)
      throw new Stop(
        "This server's SSH key is not known yet. Run `init` in a terminal once, so that you can confirm it.",
      );
    await confirmHostKey(target);
    return read();
  }
}
