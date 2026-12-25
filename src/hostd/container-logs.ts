import type { LogLine } from "../protocol.ts";
import { Refused } from "./util.ts";

export interface LogSource {
  /** Expected ownership, from the database. */
  labels: Record<string, string>;
  secrets: string[];
}

interface Options extends LogSource {
  lines: number | "all";
  since?: number; // milliseconds since the epoch
  follow?: boolean;
  signal: AbortSignal;
}

const get = (path: string, signal: AbortSignal) =>
  fetch(`http://docker/containers/${path}`, { unix: "/var/run/docker.sock", timeout: false, signal } as RequestInit);

type Container = { Id: string; Name: string; Config: { Labels: Record<string, string>; Tty: boolean } };

/** Pin the ID after checking the name and labels. A replacement with the same name must never be read. */
export function logContainerId(c: Container, name: string, labels: LogSource["labels"]) {
  if (c.Name !== `/${name}` || c.Config.Tty || !Object.keys(labels).length || Object.entries(labels).some(([k, v]) => c.Config.Labels?.[k] !== v))
    throw new Refused(409, "The container no longer matches its record on this server. Refusing to read its log.");
  return c.Id;
}

/** Docker prefixes each stdout/stderr record with eight bytes. HTTP chunks can cut anywhere, even inside that header. */
async function* frames(body: ReadableStream<Uint8Array>) {
  const frame = Buffer.alloc(64 * 1024); // Docker splits at 16 KiB. Invalid UTF-8 can expand threefold.
  let at = 0, length = 0, channel = 0;
  for await (const chunk of body) {
    for (let i = 0; i < chunk.length;) {
      const need = length || 8;
      const n = Math.min(need - at, chunk.length - i);
      frame.set(chunk.subarray(i, i + n), at);
      at += n;
      i += n;
      if (at < need) continue;
      if (!length) {
        length = frame.readUInt32BE(4);
        channel = frame[0]!;
        if ((channel !== 1 && channel !== 2) || length > frame.length) throw new Error("Invalid Docker log frame");
      } else {
        yield { stream: channel, text: frame.toString("utf8", 0, length) };
        length = 0;
      }
      at = 0;
    }
  }
  if (at || length) throw new Error("Incomplete Docker log frame");
}

// Strip colours and other terminal controls, including C1 and bidirectional overrides, before matching literal secrets.
const escapes = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?)/g;
const clean = (s: string) => s.replace(escapes, "").replaceAll("\t", "  ").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");

/** Shorter parts, such as the brackets of a JSON key or the value "1", are in every log and give nothing away. */
const MASKED = 6;

/** For any of our non-TTY containers. The caller supplies its name and ownership, never a path from a request. */
export async function* containerLogs(name: string, options: Options): AsyncGenerator<LogLine> {
  const { labels, since = 0, lines, signal, follow = false } = options;
  const inspection = await get(`${encodeURIComponent(name)}/json`, signal);
  if (!inspection.ok) {
    await inspection.body?.cancel();
    throw new Refused(404, "Docker could not find the container. Check which release is live.");
  }
  const id = logContainerId(await inspection.json() as Container, name, labels);
  const query = new URLSearchParams({
    stdout: "1", stderr: "1", timestamps: "1", tail: String(lines), since: String(Math.floor(since / 1000)), follow: follow ? "1" : "0",
  });
  const response = await get(`${id}/logs?${query}`, signal);
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Refused(502, "Docker could not read this container's log.");
  }
  const secrets = options.secrets.flatMap((s) => s.split("\n").map(clean)).filter((s) => s.length >= MASKED).sort((a, b) => b.length - a.length);
  const overlap = secrets.length ? secrets[0]!.length - 1 : 0;
  const partial = new Map<number, LogLine>();
  for await (const { stream, text } of frames(response.body)) {
    const space = text.indexOf(" ");
    const timestamp = text.slice(0, space);
    const time = Date.parse(timestamp);
    if (space < 0 || !Number.isFinite(time)) throw new Error("Missing Docker log timestamp");
    if (time < since) continue;

    // A long line can straddle frames, even in the middle of a secret. Keep just enough for the next match.
    let message = (partial.get(stream)?.message ?? "") + clean(text.slice(space + 1));
    for (const secret of secrets) message = message.replaceAll(secret, "…");
    partial.delete(stream);
    if (!text.endsWith("\n")) {
      const split = message.length < 16_384 ? 0 : Math.max(0, message.length - overlap);
      if (split < message.length) partial.set(stream, { timestamp, message: message.slice(split) });
      message = message.slice(0, split);
      if (!message) continue;
    }
    yield { timestamp, message };
  }
  for (const line of partial.values()) yield line;
}
