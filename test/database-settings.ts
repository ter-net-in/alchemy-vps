import { previous, supported } from "../src/hostd/engines/versions.ts";

const engines = {
  postgres: { memory: 256, minimum: 256 },
  mysql: { memory: 512, minimum: 512 },
  mariadb: { memory: 384, minimum: 384 },
} as const;

const selected = process.env.DB_ENGINE ?? "postgres";
if (selected !== "postgres" && selected !== "mysql" && selected !== "mariadb") throw new Error("unknown DB_ENGINE");
export const engine = selected;
export const pg = engine === "postgres";
export const { memory, minimum } = engines[engine];
export const larger = `${memory + 64}m`;
export const largest = `${memory + 128}m`;

export const bytes = (size: string) => String(parseInt(size) * 1024 * 1024);

export const version = process.env.DB_VERSION ?? previous[engine].version;
if (!supported(engine, version)) throw new Error("unknown DB_VERSION");

export const defaults =
  engine === "postgres"
    ? { version }
    : engine === "mysql"
      ? ({ engine, version } as const)
      : ({ engine, version } as const);

export const data = pg ? (Number(version.split(".")[0]) < 18 ? "cluster" : `${version.split(".")[0]}/docker`) : "data";
