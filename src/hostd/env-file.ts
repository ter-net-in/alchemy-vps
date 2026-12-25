import { Refused } from "./requests.ts";

/** One assignment per line. Never interpolate from hostd's own environment, or quote the bad line in an error. */
export function parseEnv(text: string) {
  const result: Record<string, string> = Object.create(null);
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  for (const [index, raw] of lines.entries()) {
    const bad = () =>
      new Refused(
        400,
        `Invalid envFrom file at line ${index + 1}. Use NAME=value on one line. Single-quote literal dollar signs.`,
      );

    if (/[\0\r]/.test(raw)) throw bad();
    const line = raw.replace(/^[ \t]+|[ \t]+$/g, "");
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-zA-Z_]\w*)[ \t]*=(.*)$/u.exec(line);
    if (!match) throw bad();
    const key = match[1]!,
      rest = match[2]!.replace(/^[ \t]+/, "");
    let value = "";
    const quote = rest[0];
    if (quote === "'" || quote === '"') {
      let i = 1;
      for (; i < rest.length && rest[i] !== quote; i++) {
        const c = rest[i]!;
        if (quote === '"' && c === "$") throw bad();
        if (c !== "\\") {
          value += c;
          continue;
        }
        const next = rest[i + 1];
        if (quote === "'" && next !== "'") {
          value += c;
          continue;
        }
        const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\\": "\\", '"': '"', "'": "'" };
        if (!next || (quote === '"' && next === "'") || !Object.hasOwn(escapes, next)) throw bad();
        value += escapes[next];
        i++;
      }
      if (i >= rest.length || /^\s*\t#/.test(rest.slice(i + 1)) || !/^[ \t]*(?:#.*)?$/.test(rest.slice(i + 1)))
        throw bad();
    } else {
      if (/\t#/.test(match[2]!)) throw bad();
      value = rest.replace(/[ \t]+#.*$/, "").replace(/[ \t]+$/, "");
      // Compose and JavaScript disagree on which other characters are white space.
      if (/[^\S \t]/.test(value) || value.includes("$") || value.endsWith("\\")) throw bad();
    }
    result[key] = value;
  }
  return result;
}
