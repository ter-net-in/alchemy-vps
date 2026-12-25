import { Refused } from "../util.ts";
import { database } from "./mysql-common.ts";
import { older } from "./versions.ts";

export function mysql(options: Record<string, unknown> & { version: string }, savedMemory?: string) {
  const patch = options.version.startsWith("8.0.") ? Number(options.version.split(".")[2]) : Infinity;
  if (patch < 11) throw new Refused(400, "The first stable MySQL 8.0 is 8.0.11. Choose that or a later release");
  // Leave an existing smaller server alone until the owner schedules the restart.
  const inherited = savedMemory && options.memory === savedMemory && parseInt(savedMemory) < 512;
  const plan = database(options, {
    name: "MySQL",
    minimum: inherited ? 384 : 512,
    usual: 512,
    client: "mysql",
    // Since 8.0.16 the server upgrades its own system tables.
    upgrade: patch < 16 ? "mysql_upgrade" : undefined,
    // The redo log has another format since 8.0.30, which opens an older one only if there is nothing left in it.
    needsCleanStop: (from) => older(from, "8.0.30") && !older(options.version, "8.0.30"),
    initialize: ["mysqld", "--no-defaults", "--initialize-insecure"],
    server: [
      "mysqld",
      "--no-defaults",
      "--mysqlx=0",
      "--plugin-load-add=auth_socket.so",
      "--auth-socket=FORCE_PLUS_PERMANENT",
      "--secure-file-priv=NULL",
      "--temptable-max-ram=8M",
      patch < 30 ? "--innodb-log-file-size=32M" : "--innodb-redo-log-capacity=64M",
    ],
    files: ["mysql.ibd", "undo_001", "undo_002"],
    root: "ALTER USER 'root'@'localhost' IDENTIFIED WITH auth_socket",
    login: "IDENTIFIED WITH caching_sha2_password BY",
    account:
      "SELECT 1 FROM mysql.user WHERE User='app' AND Host='%' AND plugin='caching_sha2_password' AND account_locked='N'",
    // Its login needs encryption or the server's public key, until its cache has seen the password once. After a restart the
    // cache is empty. Bun, Prisma and sqlx read the first one, mysql2 the second.
    parameters: "?ssl-mode=REQUIRED&allowPublicKeyRetrieval=true",
  });
  if (inherited)
    plan.warning =
      "This server runs below the new MySQL minimum. Raise memory to at least 512m to avoid a restart under load.";
  else if (patch !== Infinity) plan.warning = "MySQL 8.0 no longer receives security updates.";
  return plan;
}
