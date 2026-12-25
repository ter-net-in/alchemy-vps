// A deploy client in its own process, so a test can kill it.
import { Connection } from "../src/connection.ts";
import type { OpView } from "../src/protocol.ts";
const [target, lease, path, body] = process.argv.slice(2).map((a, i) => (i === 2 ? a : JSON.parse(a)));
const connection = new Connection(target, "killed client");
connection.leases.set("only", lease);
let op = await connection.call<OpView>("POST", path, body);
while (!op.settled) op = await connection.call<OpView>("GET", `/ops/${op.id}`);
process.exit(0);
