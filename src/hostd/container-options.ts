import { posix } from "node:path";
import type { ContainerSpec } from "../protocol.ts";
import { assertFields, Refused } from "./requests.ts";

export function assertOptions({ command, tmpfs, volumes, readOnly, dropCapabilities }: ContainerSpec) {
  if (
    command !== undefined &&
    (!Array.isArray(command) ||
      !command[0] ||
      command.length > 256 ||
      command.some((s) => typeof s !== "string" || s.length > 32768 || s.includes("\0")))
  )
    throw new Refused(400, "command must be a non-empty list of text arguments.");
  for (const [key, value] of Object.entries({ readOnly, dropCapabilities }))
    if (value !== undefined && typeof value !== "boolean") throw new Refused(400, `${key} must be true or false`);
  if (tmpfs === undefined) return;
  if (!tmpfs || typeof tmpfs !== "object" || Array.isArray(tmpfs) || Object.keys(tmpfs).length > 16)
    throw new Refused(400, "tmpfs must map up to 16 paths to settings");
  const targets = volumes.map((v) => posix.resolve(v.path));
  for (const [path, o] of Object.entries(tmpfs)) {
    if (!/^(\/[\w.-]+)+$/.test(path) || posix.resolve(path) !== path || /^\/(dev|proc|sys)(\/|$)/.test(path))
      throw new Refused(400, "use ordinary absolute paths such as /tmp for tmpfs");
    if (targets.some((t) => t === path || t.startsWith(path + "/") || path.startsWith(t + "/")))
      throw new Refused(400, "tmpfs folders and volumes must not overlap");
    targets.push(path);
    assertFields(o, ["size", "exec"], "only size and exec are allowed for tmpfs");
    if (
      typeof o.size !== "string" ||
      !/^[1-9]\d{0,5}[mg]$/.test(o.size) ||
      (o.exec !== undefined && typeof o.exec !== "boolean")
    )
      throw new Refused(400, 'give tmpfs a size such as "16m" or "1g" and optionally exec: true');
  }
}

export function security({ readOnly, dropCapabilities, tmpfs }: Omit<ContainerSpec, "secrets">) {
  return {
    CapDrop: dropCapabilities ? ["ALL"] : ["NET_RAW"],
    ...(readOnly && { ReadonlyRootfs: true }),
    ...(tmpfs && {
      Tmpfs: Object.fromEntries(
        Object.entries(tmpfs).map(([path, o]) => [
          path,
          `rw,nosuid,nodev,${o.exec ? "exec" : "noexec"},size=${o.size}`,
        ]),
      ),
    }),
  };
}
