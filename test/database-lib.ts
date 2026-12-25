import type { AppSpec, DatabaseChange, DatabaseRef, DatabaseStatus, OpView } from "../src/protocol.ts";
import { api, assert, lease, reset, sleep, spec, vm } from "./lib.ts";
import { defaults, engine } from "./database-settings.ts";

export const ref: DatabaseRef = { stack: "T", stage: "a", name: "notes" };

export const inventory = () => api.call<DatabaseStatus[]>("GET", "/databases/list");

export const current = async () => (await inventory()).find((r) => r.name === ref.name && r.stage === ref.stage)!;

export const admin = (server: string, query: string) =>
  vm(`docker exec -i -u root ${server} ${engine} --no-defaults --socket=/tmp/avps.sock -N -B`, query);

export const apply = (spec: object = defaults, key?: string) => change("apply", { spec }, key);

export const keep = () => change("keep");

export const erase = async () => change("delete", { id: (await current()).id, confirm: ref.name });

export async function change(action: string, args = {}, key: string = crypto.randomUUID(), item = ref) {
  const request = { key, ref: item, ...args };
  for (;;) {
    const { error, done } = await api.call<DatabaseChange>("POST", `/databases/${action}`, request, { retry: true });
    if (error) throw new Error(error);
    if (done) return;
    await sleep(100);
  }
}

export async function refused(p: Promise<unknown>, reason: RegExp) {
  const error = await p.then(
    () => undefined,
    (e: Error) => e.message,
  );
  assert(error && reason.test(error), `expected ${reason}, got ${error ?? "success"}`);
}

export const settings = async (version: string, behavior: "good" | "crash" = "good"): Promise<AppSpec> => ({
  ...(await spec("a", version, { behavior, volume: false })),
  databases: { DATABASE_URL: ref.name },
});

export const success = (op: OpView) => assert(op.phase === "succeeded", `release ${op.id} failed: ${op.error}`);

export const name = (id: string) => `avps-db-${id}`;

export const appID = (app: string) => `$(docker ps -q --filter label=avps.app=${app})`;

// Use the actual injected URL from the app. It never crosses SSH, even in a failing test.
export async function query(sql: string, app = "T/a/a", variable = "DATABASE_URL") {
  return vm(
    `docker exec -i ${appID(app)} bun -`,
    `
    import { SQL } from "bun";
    try {
      const conn = new SQL(process.env.${variable});
      const rows = await conn.unsafe(${JSON.stringify(sql)});
      console.log(rows[0]?.value ?? rows[0]?.Value ?? "ok");
      await conn.close();
    } catch (e) {
      console.error(${JSON.stringify(sql.split(" ")[0])}, e.code, e.errno, e.sqlState);
      process.exit(1);
    }
  `,
  );
}

export async function insert(app?: string) {
  await query("CREATE TABLE notes (value text)", app);
  await query("INSERT INTO notes VALUES ('violet')", app);
}

export async function violet(app?: string) {
  assert((await query("SELECT value FROM notes", app)) === "violet", "the app lost a confirmed row");
}

export async function provision(spec: object = defaults) {
  await reset();
  await lease("a");
  await apply(spec);
  const row = await current();
  assert(
    row?.state === "active" && !row.error && row.bytes && row.bytes > 1_000_000,
    "database is missing, unready or empty",
  );
  return name(row.id);
}
