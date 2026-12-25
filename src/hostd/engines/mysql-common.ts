import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { step } from "../failpoints.ts";
import { elapsed, flush, Refused, shWith } from "../util.ts";
import type { Engine } from "./engine.ts";

interface Settings {
  /** Exact official image version, including the patch number. */
  version: string;
  /** Hard limit including swap, e.g. "512m" or "1g". */
  memory?: string;
}

interface Distribution {
  name: string;
  minimum: number;
  /** Enough for ordinary work on all connections at once, also with values of a megabyte. In MiB. */
  usual: number;
  initialize: string[];
  upgrade?: "mysql_upgrade";
  needsCleanStop?(from: string): boolean;
  server: string[];
  files: string[];
  client: string;
  root: string;
  login: string;
  account: string;
  /** What common clients need in the address. */
  parameters?: string;
}

const mount = "/var/lib/mysql";
const socket = "--socket=/tmp/avps.sock";
const charset = "utf8mb4";

export function database(
  options: Record<string, unknown> & { version: string },
  engine: Distribution,
): Engine<Settings> {
  const { name, minimum, usual } = engine;
  const { version, memory = `${usual}m`, ...extra } = options;
  if (Object.keys(extra).length) throw new Refused(400, `unknown ${name} setting. Use version and optionally memory`);
  const amount = typeof memory === "string" && /^([1-9]\d{0,5})(m|g)$/.exec(memory);
  const mb = amount ? Number(amount[1]) * (amount[2] === "g" ? 1024 : 1) : 0;
  if (mb < minimum || mb > 65536) throw new Refused(400, `${name} memory must be between ${minimum}m and 64g`);

  // Sort buffers and temporary tables can be allocated by every connection at once.
  const buffers = [
    `--innodb-buffer-pool-size=${Math.min(512, Math.floor(mb / 8))}M`,
    "--innodb-log-buffer-size=4M",
    "--performance-schema=OFF",
    "--key-buffer-size=1M",
    "--table-open-cache=128",
    "--table-definition-cache=400",
  ];
  const server = [
    ...engine.server,
    ...buffers,
    socket,
    "--pid-file=/tmp/avps.pid",
    "--skip-log-bin",
    "--skip-name-resolve",
    "--local-infile=OFF",
    `--character-set-server=${charset}`,
    "--max-connections=20",
    "--sort-buffer-size=256K",
    "--join-buffer-size=256K",
    "--tmp-table-size=512K",
    "--max-heap-table-size=512K",
    // One large value or many prepared statements get an error, instead of taking the server down.
    `--max-allowed-packet=${Math.min(64, Math.floor(mb / 16))}M`,
    `--max-prepared-stmt-count=${Math.min(16_382, mb * 16)}`,
  ];

  const client = (id: string, input: string, ...args: string[]) =>
    shWith(
      { input },
      "docker",
      "exec",
      "-i",
      "-u",
      "root",
      id,
      engine.client,
      "--no-defaults",
      "--batch",
      "--skip-column-names",
      "--connect-timeout=3",
      `--default-character-set=${charset}`,
      ...args,
    );

  const root = (id: string, input: string) => client(id, input, socket, "--protocol=socket", "--user=root");

  async function wait(id: string, helper = false) {
    for (const until = elapsed() + 60_000; ; await Bun.sleep(200)) {
      try {
        if ((await root(id, "SELECT 1;")).trim() === "1") return;
      } catch (e) {
        if (helper && /is not running/.test(String(e)))
          throw new Refused(409, `the temporary ${name} server stopped. Check free space and memory, then try again`);
      }
      if (elapsed() > until)
        throw new Refused(409, `${name} did not start within a minute. Check the database container on the server`);
    }
  }

  // The generated hex password only goes to a batch client on stdin. Never report a client diagnostic.
  async function identify(id: string, action: "CREATE" | "ALTER", password: string) {
    try {
      if (!/^[a-f0-9]{64}$/.test(password)) throw new Error();
      await root(id, `${action} USER 'app'@'%' ${engine.login} '${password}';`);
    } catch {
      throw new Refused(409, `could not set the ${name} password. Check that the login app still exists`);
    }
  }

  const upgrade = engine.upgrade;
  return {
    settings: { version, memory: `${mb}m` },
    service: {
      tag: version,
      mount,
      memory: mb * 1024 * 1024,
      user: "mysql",
      command: [...server, `--datadir=${mount}/data`, "--bind-address=0.0.0.0"],
    },
    holdVolume: ["sleep", "infinity"],

    async prepare(directory, run, password) {
      const target = `${directory}/data`;
      if (lstatSync(target, { throwIfNoEntry: false })) return;
      // InnoDB skips dot directories when it looks for undo tablespaces on startup.
      const scratch = `${directory}/staging`;
      const datadir = `--datadir=${mount}/staging`;
      rmSync(scratch, { recursive: true, force: true });
      mkdirSync(scratch, { mode: 0o700 });
      await step("db-owner", () => run(["chown", "mysql:mysql", `${mount}/staging`], undefined, true));
      await step("db-bootstrap", () => run([...engine.initialize, ...buffers, datadir]));
      // The helper has no network. Even its socket is private, until both logins are final and the server has stopped.
      await run([...server, datadir, "--skip-networking"], async (id) => {
        await wait(id, true);
        await step("db-login", async () => {
          await root(id, `${engine.root}; CREATE DATABASE app CHARACTER SET ${charset};`);
          await identify(id, "CREATE", password);
          await root(id, "GRANT ALL PRIVILEGES ON app.* TO 'app'@'%';");
        });
      });
      await flush(directory);
      await step("db-publish", async () => {
        renameSync(scratch, target);
        await flush(directory);
      });
    },

    check(directory) {
      const data = `${directory}/data`;
      if (
        !["", "/mysql"].every((d) => lstatSync(data + d, { throwIfNoEntry: false })?.isDirectory()) ||
        !["ibdata1", ...engine.files].every((file) => lstatSync(`${data}/${file}`, { throwIfNoEntry: false })?.isFile())
      )
        throw new Refused(409, `the ${name} data is missing or damaged. Restore the volume before starting it`);
      if (!lstatSync(`${data}/app`, { throwIfNoEntry: false })?.isDirectory())
        throw new Refused(409, `the ${name} database or its login is missing. Restore the database before using it`);
    },

    upgrade:
      upgrade &&
      (async (directory, run) => {
        // Before 8.0.16 the tool exits nonzero if already done. System table changes need a clean restart.
        const marker = `${directory}/data/mysql_upgrade_info`;
        if (lstatSync(marker, { throwIfNoEntry: false })?.isFile() && readFileSync(marker, "utf8").trim() === version)
          return;
        await run([...server, `--datadir=${mount}/data`, "--skip-networking"], async (id) => {
          await wait(id, true);
          await shWith({}, "docker", "exec", "-u", "root", id, upgrade, "--no-defaults", socket, "--user=root");
        });
        await flush(directory);
      }),
    started: wait,
    needsCleanStop: engine.needsCleanStop,

    async ready(id, password) {
      await wait(id);
      await step("db-password", () => identify(id, "ALTER", password));
    },

    async verify(id, password) {
      const result = await root(
        id,
        `${engine.account} AND EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name='app');`,
      );
      if (result.trim() !== "1")
        throw new Refused(409, `the ${name} database or its login is missing. Restore the database before using it`);
      try {
        const answer = await client(
          id,
          `${password}\n`,
          "--protocol=tcp",
          "--host=127.0.0.1",
          "--user=app",
          "--password",
          "--database=app",
          "--execute=SELECT 1",
        );
        if (answer.trim() !== "1") throw new Error();
      } catch (e) {
        // Root has a reserved slot. A full app pool is healthy, even when it cannot take another connection.
        if (!/ERROR 1040 /.test(String(e))) throw new Error("the app's login did not work");
      }
    },

    bind: (host, password) => ({ value: `mysql://app:${password}@${host}:3306/app${engine.parameters ?? ""}` }),
  };
}
