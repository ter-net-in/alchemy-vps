import type { AppSpec } from "../protocol.ts";
import { Refused } from "./requests.ts";

type Options = Pick<AppSpec, "maxBody" | "compress" | "headers">;
const size = /^[1-9]\d{0,8}(?:B|[KMG]i?B)$/;

export function assertRoute({ domain, maxBody, compress, headers }: Options & Pick<AppSpec, "domain">) {
  if (!domain && [maxBody, compress, headers].some((v) => v !== undefined))
    throw new Refused(400, "maxBody, compress and headers need a domain");
  if (maxBody !== undefined && (typeof maxBody !== "string" || !size.test(maxBody)))
    throw new Refused(400, 'use a whole number with a unit such as "17MB" for maxBody');
  if (compress !== undefined && typeof compress !== "boolean") throw new Refused(400, "compress must be true or false");
  if (headers === undefined) return;
  if (!headers || typeof headers !== "object" || Array.isArray(headers) || Object.keys(headers).length > 64)
    throw new Refused(400, "headers must map up to 64 names to text or null");
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (!/^[a-zA-Z][a-zA-Z0-9-]{0,126}$/.test(name) || seen.has(key))
      throw new Refused(400, "use distinct response header names with letters, digits and hyphens");
    seen.add(key);
    // Keep each value a single literal Caddyfile token. Even a quoted placeholder would expand.
    if (
      value !== null &&
      (typeof value !== "string" || !/^[\x20-\x7e]{1,4096}$/.test(value) || /["\\`{}$]/.test(value))
    )
      throw new Refused(
        400,
        "use null or printable ASCII without double quotes, backslashes, backticks, braces or dollar signs in headers",
      );
  }
}

export function proxy({ maxBody, compress, headers }: Options, port: number) {
  let text = maxBody ? `\trequest_body {\n\t\tmax_size ${maxBody}\n\t}\n` : "";
  if (compress) text += "\tencode zstd gzip\n";
  for (const [name, value] of Object.entries(headers ?? {}))
    text += value === null ? `\theader -${name}\n` : `\theader >${name} "${value}"\n`;
  return text + `\treverse_proxy 127.0.0.1:${port}\n`;
}

/** Only simple blocks. Imports, matchers and proxy options still get the warning at hand-over. */
export function handoverOptions(block: string): Options | undefined {
  const lines = block
    .split("\n")
    .slice(1, -1)
    .map((s) => s.trim())
    .filter((l) => l && !l.startsWith("#"));
  const headers: Record<string, string | null> = Object.create(null);
  let maxBody: string | undefined,
    compress: boolean | undefined,
    reverse = 0;
  let section = "";
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, "");
    if (section && line === "}") {
      section = "";
      continue;
    }
    if (!section && /^(header|request_body)\s+\{$/.test(line)) {
      section = line.split(/\s/)[0]!;
      continue;
    }
    if (!section && /^reverse_proxy\s+\S+$/.test(line)) {
      reverse++;
      continue;
    }
    if (!section && /^encode(?:\s+(?:zstd|gzip)){0,2}$/.test(line)) {
      compress = true;
      continue;
    }
    if (section === "header" && line === "defer") continue;
    const limit = section === "request_body" && /^max_size\s+(\S+)$/.exec(line);
    if (limit) {
      maxBody = limit[1];
      continue;
    }
    const field = section === "header" ? raw : !section && raw.match(/^header\s+(.+)$/)?.[1];
    if (!field) return;
    const match = /^([->]?)([a-zA-Z][\w-]*)(?:\s+(?:"([^"]*)"|`([^`]*)`|(\S+)))?(?:\s+#.*)?$/.exec(field);
    if (!match) {
      if (/[{}]/.test(field))
        throw new Refused(
          409,
          "Unsupported header. Replace JSON or placeholders with literal text in the Caddyfile before take-over.",
        );
      return;
    }
    const [, prefix, name, quoted, literal, bare] = match;
    headers[name!] = prefix === "-" ? null : (quoted ?? literal ?? bare ?? "");
  }
  if (reverse !== 1 || section) return;
  if (maxBody && !size.test(maxBody)) {
    const n = bytes(maxBody);
    if (n && Number.isSafeInteger(n)) maxBody = `${n}B`;
  }
  const options = { maxBody, compress, ...(Object.keys(headers).length && { headers }) };
  try {
    assertRoute({ ...options, domain: "site" });
  } catch (e) {
    throw new Refused(
      409,
      `Unsupported handwritten site. Simplify the Caddyfile before take-over or keep this site outside hostd. ${(e as Error).message}`,
    );
  }
  return options;
}

const bytes = (s: string) => {
  const match = /^(\d+)([kmg]?)(i?b)?$/i.exec(s);
  if (!match) return;
  const unit = match[3]?.toLowerCase() === "ib" ? 1024 : 1000;
  return Number(match[1]) * unit ** ["", "k", "m", "g"].indexOf(match[2]!.toLowerCase());
};

export function checkRoute(block: string, app: Options) {
  const needed = handoverOptions(block);
  if (!needed) return;

  const missing = (key: string) => {
    throw new Refused(409, `The handwritten site uses ${key}. Set the equivalent ${key} on the app before moving it.`);
  };

  if (needed.maxBody && (!app.maxBody || bytes(needed.maxBody) !== bytes(app.maxBody))) missing("maxBody");
  if (needed.compress && !app.compress) missing("compress");
  for (const [name, value] of Object.entries(needed.headers ?? {}))
    if (!Object.entries(app.headers ?? {}).some(([k, v]) => k.toLowerCase() === name.toLowerCase() && v === value))
      missing("headers");
}
