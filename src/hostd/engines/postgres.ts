import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { step } from "../failpoints.ts";
import { elapsed, flush, Refused, shWith } from "../util.ts";
import type { Engine, Initialize } from "./engine.ts";

interface PostgresProps {
  /** Full Postgres version, for example "17.12". */
  version: string;
  /** Hard limit including swap, e.g. "512m" or "1g". @default "256m" */
  memory?: string;
}

export function postgres(
  { version, memory = "256m", ...unknown }: Record<string, unknown> & { version: string },
  savedMemory?: string,
): Engine<PostgresProps> {
  if (Object.keys(unknown).length)
    throw new Refused(400, "unknown Postgres setting. Use version and optionally memory");
  const major = version.split(".")[0]!;
  // Older images declare a volume right at /data. Mount there, or Docker hides our files with an anonymous volume.
  const modern = Number(major) >= 18;
  const mount = modern ? "/var/lib/postgresql" : "/var/lib/postgresql/data";
  const data = modern ? `${major}/docker` : "cluster";
  const amount = typeof memory === "string" && /^([1-9]\d{0,5})(m|g)$/.exec(memory);
  const mb = amount ? Number(amount[1]) * (amount[2] === "g" ? 1024 : 1) : 0;
  // As for MySQL: leave an existing smaller server alone until the owner schedules the restart.
  const inherited = savedMemory && memory === savedMemory && mb < 256;
  if ((mb < 256 && !inherited) || mb > 65536) throw new Refused(400, "Postgres memory must be between 256m and 64g");
  // Every connection may sort and hash in its own memory. The defaults are meant for a whole server: with 256 MB, twenty
  // ordinary GROUP BY queries at once stopped Postgres.
  const small = mb < 1024;
  const options = {
    listen_addresses: "*",
    max_connections: 30,
    log_min_error_statement: "panic",
    shared_buffers: `${Math.min(128, Math.floor(mb / 8))}MB`,
    work_mem: `${Math.min(4, Math.max(1, Math.floor(mb / 128)))}MB`,
    maintenance_work_mem: `${Math.min(64, Math.floor(mb / 16))}MB`,
    ...(small
      ? { hash_mem_multiplier: 1, max_parallel_workers_per_gather: 0, max_parallel_maintenance_workers: 0, jit: "off" }
      : {}),
  };
  return {
    settings: { version, memory: `${mb}m` },
    warning: inherited
      ? "This server runs below the new Postgres minimum. Raise memory to at least 256m to avoid a restart under load."
      : undefined,
    service: {
      tag: `${version}-alpine`,
      mount,
      memory: mb * 1024 * 1024,
      user: "postgres",
      stopSignal: "SIGINT",
      sharedMemory: Math.max(64, Math.floor(mb / 4)) * 1024 * 1024, // for parallel queries
      // Bypass the image's automatic initdb. Missing files must always stop a normal start.
      command: [
        "postgres",
        "-D",
        `${mount}/${data}`,
        ...Object.entries(options).flatMap(([k, v]) => ["-c", `${k}=${v}`]),
      ],
    },
    holdVolume: ["tail", "-f", "/dev/null"],
    prepare: (directory, run) => prepare(directory, run, mount, data),
    check: (directory) => check(directory, data, major),
    started,
    ready,
    verify,
    bind: (host, password) => ({ value: `postgresql://app:${password}@${host}:5432/app` }),
  };
}

/** A power loss can interrupt initdb. Only its private scratch directory can be discarded. */
async function prepare(directory: string, run: Initialize, mount: string, data: string) {
  const target = `${directory}/${data}`;
  if (existsSync(target)) return;
  const parent = target.slice(0, target.lastIndexOf("/"));
  const temporary = `${directory}/.init`;
  mkdirSync(parent, { recursive: true });
  chmodSync(parent, 0o755);
  rmSync(temporary, { recursive: true, force: true });
  mkdirSync(temporary, { mode: 0o700 });
  await step("db-owner", () => run(["chown", "postgres:postgres", `${mount}/.init`], undefined, true));
  await step("db-bootstrap", () =>
    run(["initdb", "-D", `${mount}/.init`, "--auth-local=peer", "--auth-host=scram-sha-256", "--encoding=UTF8"]),
  );
  appendFileSync(`${temporary}/pg_hba.conf`, "\nhost app app all scram-sha-256\n");
  await flush(directory);
  await step("db-publish", async () => {
    renameSync(temporary, target);
    await flush(directory);
  });
}

function check(directory: string, data: string, major: string) {
  const path = `${directory}/${data}`;
  if (
    !lstatSync(`${path}/global/pg_control`, { throwIfNoEntry: false })?.isFile() ||
    !lstatSync(`${path}/PG_VERSION`, { throwIfNoEntry: false })?.isFile() ||
    readFileSync(`${path}/PG_VERSION`, "utf8").trim() !== major
  )
    throw new Refused(409, "the Postgres data is missing or damaged. Restore the volume before starting it");
}

const psql = (container: string, input: string, ...args: string[]) =>
  shWith(
    { input },
    "docker",
    "exec",
    "-i",
    "-u",
    "postgres",
    container,
    "psql",
    "-XAtq",
    "-v",
    "ON_ERROR_STOP=1",
    "-d",
    "postgres",
    ...args,
  );

async function started(container: string, helper = false) {
  for (const until = elapsed() + 60_000; ; await Bun.sleep(200)) {
    try {
      if ((await psql(container, "SELECT 1;")).trim() === "1") return;
    } catch (e) {
      if (helper && /is not running/.test(String(e)))
        throw new Refused(409, "the temporary Postgres server stopped. Check free space and memory, then try again");
    }
    if (elapsed() > until)
      throw new Refused(409, "Postgres did not start within a minute. Check the database container on the server");
  }
}

async function ready(container: string, password: string, first: boolean) {
  await started(container);
  if (first)
    await step("db-login", async () => {
      try {
        await psql(
          container,
          `SELECT 'CREATE ROLE app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='app') \\gexec
SELECT 'CREATE DATABASE app OWNER app' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname='app') \\gexec
REVOKE ALL ON DATABASE app FROM PUBLIC;`,
        );
      } catch {
        throw new Refused(409, "could not set up the Postgres database and its login. Try the deploy again");
      }
    });
  // Every time, because the app may change its own password, and could not connect after that.
  await step("db-password", async () => {
    try {
      // psql reads both prompts from stdin. Only the SCRAM verifier reaches the SQL parser.
      await psql(container, `${password}\n${password}\n`, "-c", "\\password app");
    } catch {
      throw new Refused(409, "could not set the password of the Postgres login. Check that the login app still exists");
    }
  });
}

async function verify(container: string, password: string) {
  const result = await psql(
    container,
    `SELECT 1 FROM pg_database d JOIN pg_authid r ON r.oid=d.datdba
    WHERE d.datname='app' AND r.rolname='app' AND r.rolcanlogin AND NOT r.rolsuper AND r.rolpassword IS NOT NULL;`,
  );
  if (result.trim() !== "1")
    throw new Refused(409, "the Postgres database or its login is missing. Restore the database before using it");
  // Over TCP as the app does. psql asks for the password on stdin.
  const login = await shWith(
    { input: `${password}\nSELECT 1;\n` },
    "docker",
    "exec",
    "-i",
    container,
    "psql",
    "-XAtqW",
    "-h",
    "127.0.0.1",
    "-U",
    "app",
    "-d",
    "app",
  ).catch((e: Error) => e.message);
  // Not other errors: an app that uses all its connections has a login that works.
  if (login.trim() !== "1" && !/remaining connection slots are reserved|too many clients/.test(login))
    throw new Error("the app's login did not work");
}
