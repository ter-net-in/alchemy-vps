// One image to exercise each supported series. These are examples, never defaults or upper bounds.
export const tested = {
  postgres: ["15.20", "16.16", "17.12", "18.7", "19.0"],
  mysql: ["8.0.46", "8.4.13", "9.7.4.1", "26.10.0.1"],
  mariadb: ["10.11.20", "11.4.14", "11.8.10", "12.3.4", "13.1.2"],
};

type Name = keyof typeof tested;

export const series = (engine: Name, version: string) =>
  version
    .split(".")
    .slice(0, engine === "postgres" ? 1 : 2)
    .join(".");

// The only three pins shipped with numeric settings. Never infer a version from a moving tag.
export const previous = {
  postgres: {
    number: 18,
    version: "18.7",
    image: "postgres@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5",
  },
  mysql: {
    number: 9.7,
    version: "9.7.4.1",
    image: "mysql@sha256:5f4a2cb7e07ec00c119d129fea05b4f6013017ff1967eec9754c33dbb076be96",
  },
  mariadb: {
    number: 12.3,
    version: "12.3.4",
    image: "mariadb@sha256:b34e1f2b9d369e43e98f3345357ad009bbbe05ccba97c83f1ee616b6f614d021",
  },
};

export function supported(engine: Name, version: unknown): version is string {
  if (typeof version !== "string" || version.length > 32) return false;
  const parts = version.split(".");
  if (!parts.every((p) => /^(0|[1-9]\d{0,7})$/.test(p))) return false;
  const hotfix = engine === "mysql" && parts.length === 4 && parts[3] !== "0";
  if (!hotfix && parts.length !== (engine === "postgres" ? 2 : 3)) return false;
  return tested[engine].some((v) => series(engine, v) === series(engine, version));
}

export function older(version: string, than: string) {
  const a = version.split(".").map(Number),
    b = than.split(".").map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference < 0;
  }
  return false;
}
