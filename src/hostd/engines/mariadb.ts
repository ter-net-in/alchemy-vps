import { database } from "./mysql-common.ts";

export function mariadb(options: Record<string, unknown> & { version: string }) {
  return database(options, {
    name: "MariaDB",
    minimum: 384,
    usual: 384,
    client: "mariadb",
    initialize: [
      "mariadb-install-db",
      "--no-defaults",
      "--auth-root-authentication-method=socket",
      "--auth-root-socket-user=root",
      "--skip-test-db",
    ],
    server: [
      "mariadbd",
      "--no-defaults",
      "--aria-pagecache-buffer-size=4M",
      "--innodb-log-file-size=48M",
      "--skip-symbolic-links",
    ] /* DATA DIRECTORY would put a table outside the volume */,
    files: ["ib_logfile0", "mysql/global_priv.MAD", "mysql/global_priv.MAI"],
    root: "ALTER USER 'root'@'localhost' IDENTIFIED VIA unix_socket",
    login: "IDENTIFIED BY",
    account:
      "SELECT 1 FROM mysql.global_priv WHERE User='app' AND Host='%' AND JSON_VALUE(Priv,'$.plugin')='mysql_native_password'",
  });
}
