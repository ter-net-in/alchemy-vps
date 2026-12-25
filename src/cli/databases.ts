import { createInterface } from "node:readline/promises";
import { Connection, type SshTarget } from "../connection.ts";
import type { DatabaseChange, DatabaseRef, DatabaseStatus } from "../protocol.ts";
import { locked } from "./apps.ts";
import { Stop } from "./terminal.ts";

const inventory = (connection: Connection) => connection.call<DatabaseStatus[]>("GET", "/databases/list");

const name = (r: DatabaseRef) => `${r.stack}/${r.stage}/${r.name}`;

const size = (n: number | null) => (n === null ? "size unknown" : `${(n / 1048576).toFixed(1)} MiB`);

export async function showDatabases(connection: Connection) {
  const rows = await inventory(connection);
  for (const r of rows)
    console.log(
      `${name(r)}  ${r.engine} ${r.version}  ${r.state}  ${size(r.bytes)}  ${r.image ?? ""}${r.error ? `  ${r.error}` : ""}`,
    );
  return rows.length;
}

export async function list(target: SshTarget) {
  const connection = new Connection(target);
  try {
    if (!(await showDatabases(connection))) console.log("No databases yet.");
  } finally {
    connection.close();
  }
}

export async function erase(target: SshTarget, ref: DatabaseRef) {
  const connection = new Connection(target);
  try {
    const row = (await inventory(connection)).find(
      (r) => r.stack === ref.stack && r.stage === ref.stage && r.name === ref.name,
    );
    if (!row) throw new Stop("There is no such database. Use `alchemy-vps db list`.");
    if (row.state === "active") throw new Stop("Remove the database from your stack before deleting its data.");
    if (!process.stdin.isTTY) throw new Stop("Use a terminal to type the database name. --yes cannot skip this check.");
    console.log(
      `Permanently delete ${name(row)} (${size(row.bytes)}) on ${target.destination}? This cannot be undone.`,
    );
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const confirm = await rl.question(`Type ${ref.name} to delete it: `).finally(() => rl.close());
    if (confirm !== ref.name) throw new Stop("The name did not match. Nothing was deleted.");

    const body = { key: crypto.randomUUID(), ref, confirm, id: row.id };
    await locked(connection, ref, async () => {
      for (;;) {
        const { done, error } = await connection.call<DatabaseChange>("POST", "/databases/delete", body);
        if (error) throw new Stop(error);
        if (done) return;
      }
    });
    console.log(`Deleted ${name(row)} and its data.`);
  } finally {
    connection.close();
  }
}
