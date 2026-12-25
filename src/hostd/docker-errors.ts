/** Shorter values, such as "1", are in every message and give nothing away. Logs follow the same rule. */
export const MASKED = 6;

/** Mask the full value before shortening the message or removing controls. */
export function masked(message: string, values: string[]) {
  const secrets = values.flatMap((s) => [
    s,
    JSON.stringify(s).slice(1, -1),
    encodeURIComponent(s.toWellFormed()),
    ...s.split(/\r?\n/),
  ]);
  for (const value of [...new Set(secrets)].filter((s) => s.length >= MASKED).sort((a, b) => b.length - a.length))
    message = message.replaceAll(value, "***");
  return message.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").slice(0, 2048);
}

export function pullReason(message: string, image: string) {
  // A name such as acme/tls-proxy must not decide the reason. In an address, the server and the path are apart.
  const [name] = image.split("@") as [string],
    slash = name.indexOf("/");
  for (const part of [name, name.slice(slash + 1), name.slice(0, Math.max(0, slash))])
    if (part) message = message.replaceAll(part, "");
  if (/no space|disk full|quota exceeded/i.test(message)) return "The server is out of disk space.";
  if (/x509|certificate|tls/i.test(message)) return "Check the registry's TLS certificate.";
  if (/unauthori[sz]ed|denied|forbidden|\b(?:401|403)\b|authentication/i.test(message))
    return "The registry refused the login.";
  if (/not found|\b404\b|manifest unknown|no such image/i.test(message))
    return "The registry did not find that image or digest.";
  if (/dial |connection|network|timeout|timed out|no such host|lookup /i.test(message))
    return "Check the network connection to the registry.";
  return "Check the registry and the hostd journal on the server.";
}
