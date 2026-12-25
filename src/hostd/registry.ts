import { ownerFile } from "./owner-files.ts";
import { Refused } from "./requests.ts";

/** Send exactly one login to the Docker socket. Never run a credential helper as root. */
export function registryAuth(prefix: string, path: string) {
  const serveraddress = prefix.split("/")[0]!;
  const text = ownerFile(path, "the granted Docker config.json")!;
  try {
    const auth = JSON.parse(text).auths[serveraddress].auth;
    if (typeof auth !== "string" || auth.length > 8192 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(auth)) throw new Error();
    const bytes = Buffer.from(auth, "base64");
    if (bytes.toString("base64").replace(/=+$/, "") !== auth.replace(/=+$/, "")) throw new Error();
    const decoded = new TextDecoder("utf8", { fatal: true }).decode(bytes);
    const sep = decoded.indexOf(":");
    if (sep < 1 || sep === decoded.length - 1 || /[\p{C}]/u.test(decoded)) throw new Error();
    // Docker uses padded URL-safe base64. Buffer's base64url format omits the padding.
    const username = decoded.slice(0, sep),
      password = decoded.slice(sep + 1);
    const header = Buffer.from(JSON.stringify({ serveraddress, username, password }))
      .toString("base64")
      .replaceAll("+", "-")
      .replaceAll("/", "_");
    return { header, secrets: [auth, bytes.toString("base64"), decoded, username, password, header] };
  } catch {
    throw new Refused(403, "Check the granted Docker config.json. It needs an auth entry for this registry.");
  }
}
