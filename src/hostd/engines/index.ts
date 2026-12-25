import { Refused } from "../util.ts";
import type { Engine } from "./engine.ts";
import { mariadb } from "./mariadb.ts";
import { mysql } from "./mysql.ts";
import { previous, series, supported, tested } from "./versions.ts";
import { postgres } from "./postgres.ts";

// Each engine supplies its own props. Only Postgres can omit the discriminator.
const engines = { postgres, mysql, mariadb };
type Engines = typeof engines;
type Options<K extends keyof Engines> = ReturnType<Engines[K]>["settings"];
type Keys = { [K in keyof Engines]: keyof Options<K> }[keyof Engines];

// Alchemy wraps each prop in Input. Explicitly exclude the other engines' options even after that widening.
export type DatabaseProps = {
  [K in keyof Engines]: Options<K> &
    Partial<Record<Exclude<Keys, keyof Options<K>>, never>> &
    (K extends "postgres" ? { engine?: K } : { engine: K });
}[keyof Engines];

export function configure(spec: unknown, existing?: { image: string | null; spec: string } | null) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Refused(400, "expected database settings");
  const { engine = "postgres", version: asked, ...options } = spec as Record<string, unknown>;
  if (typeof engine !== "string" || !Object.hasOwn(engines, engine))
    throw new Refused(400, "unsupported database engine");
  const name = engine as keyof Engines;
  const old = previous[name];
  const saved = existing?.image === old.image ? JSON.parse(existing.spec) : undefined;
  const original = saved?.version === old.version;
  const version = asked === old.number && original ? old.version : asked;
  if (!supported(name, version) || Object.hasOwn(options, "image")) {
    const choices = tested[name].map((v) => series(name, v)).join(", ");
    throw new Refused(
      400,
      `Use a full official ${name} version in quotes, for example "${old.version}". Supported major versions: ${choices}`,
    );
  }
  const plan: Engine = engines[name](
    { version, ...options },
    original && version === old.version ? saved.memory : undefined,
  );
  const number =
    asked !== version ? `Replace version: ${old.number} with version: "${version}" to keep this image.` : undefined;
  const warning = [number, plan.warning].filter(Boolean).join(" ") || undefined;
  const normalized = { engine, ...plan.settings };
  // Match request keys issued before the numeric migration as well.
  return {
    ...plan,
    engine: name,
    warning,
    spec: JSON.stringify(normalized),
    requestSpec: JSON.stringify({ ...normalized, version: asked }),
  };
}
