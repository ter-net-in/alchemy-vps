// A lease is the lock that one deploy holds on one stage, from before its plan until its last change.
import type { HeldLease } from "../protocol.ts";
import { LEASE_MS } from "./config.ts";
import { db, SETTLED } from "./db.ts";
import { checkNames, checkOwner, claim } from "./stack-names.ts";
import { bootId, Refused, uptime } from "./util.ts";

interface Row extends HeldLease { stack: string; stage: string; client: string; expires: number; project: string | null }

// Time is counted from the start of the machine. After a reboot that count starts again, so every lease gets one more term.
const boot = bootId();
if ((db.query("SELECT value FROM meta WHERE name='boot'").get() as { value: string } | null)?.value !== boot)
  db.transaction(() => {
    db.query("UPDATE leases SET expires=?").run(uptime() + LEASE_MS);
    db.query("INSERT OR REPLACE INTO meta VALUES ('boot',?)").run(boot);
  }).immediate();

const find = (stack: string, stage: string) => db.query("SELECT * FROM leases WHERE stack=? AND stage=?").get(stack, stage) as Row | null;

/** Checks the lease and makes the change in one transaction, so the lease cannot end in between. */
export const underLease = <T>(held: readonly HeldLease[], stack: string, stage: string, change: () => T): T =>
  db.transaction(() => {
    checkNames(stack, stage);
    const lease = find(stack, stage);
    if (!lease || lease.expires <= uptime() || !held.some((h) => h.number === lease.number && h.token === lease.token && (h.project ?? null) === lease.project))
      throw new Refused(409, `you do not hold the lock on ${stack}/${stage}`);
    claim(stack, stage, lease.project, lease.number);
    return change();
  }).immediate();

export const acquire = (stack: string, stage: string, client: string, project: string | null) =>
  db.transaction(() => {
    checkOwner(stack, stage, project);
    const lease = find(stack, stage);
    if (lease && lease.expires > uptime()) throw new Refused(409, `another deploy (${lease.client}) holds ${stack}/${stage}`);
    // An accepted release belongs to the server. It must settle before anyone plans from this state.
    if (db.query(`SELECT 1 FROM ops WHERE stack=? AND stage=? AND phase NOT IN ${SETTLED}`).get(stack, stage))
      throw new Refused(423, `a release of ${stack}/${stage} is still finishing`);
    if (db.query("SELECT 1 FROM database_changes WHERE stack=? AND stage=? AND done=0").get(stack, stage))
      throw new Refused(423, `a database change in ${stack}/${stage} is still finishing`);
    db.query("DELETE FROM leases WHERE stack=? AND stage=?").run(stack, stage);
    const token = crypto.randomUUID();
    const { lastInsertRowid } = db
      .query("INSERT INTO leases(stack,stage,token,client,expires,project) VALUES (?,?,?,?,?,?)")
      .run(stack, stage, token, client, uptime() + LEASE_MS, project);
    return { number: Number(lastInsertRowid), token, ttl: LEASE_MS };
  }).immediate();

export const renew = (held: HeldLease) => {
  const { changes } = db.query("UPDATE leases SET expires=? WHERE number=? AND token=? AND project IS ? AND expires>?")
    .run(uptime() + LEASE_MS, held.number, held.token, held.project ?? null, uptime());
  if (!changes) throw new Refused(409, "this lock has ended");
};
export const release = (held: HeldLease) =>
  void db.query("DELETE FROM leases WHERE number=? AND token=? AND project IS ?").run(held.number, held.token, held.project ?? null);
