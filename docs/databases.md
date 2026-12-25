# Databases

This stack fragment gives one app a private database on a test VM.

```ts
const db = yield* Vps.Database("notes", { version: "18.7", memory: "256m" });
yield* Vps.App("api", {
  source: { context: "./api" },
  domain: "api.example.com",
  port: 3000,
  strategy: "replace",
  databases: { DATABASE_URL: db.name },
});
```

Use `db.name` so Alchemy knows which resource must exist first. An app or [job](../README.md#scheduled-jobs) can bind several databases. Each name is local to the stack and stage. A variable can be in either `databases` or `env`. Only the server knows the password. It puts a URL in the app's environment when it creates the container. Anyone with root, Docker access or the ability to deploy app code can read it. Keep it out of app logs.

| `engine` | Example `version` | Default `memory` | Minimum | URL | Connections |
|---|---|---|---|---|---|
| `"postgres"` (default) | `"18.7"` | `256m` | `256m` | `postgresql://` | 30 including reserved slots |
| `"mysql"` | `"9.7.4.1"` | `512m` | `512m` | `mysql://` | 20 |
| `"mariadb"` | `"12.3.4"` | `384m` | `384m` | `mysql://` | 20 |

```ts
const store = yield* Vps.Database("store", { engine: "mysql", version: "9.7.4.1" });
const events = yield* Vps.Database("events", { engine: "mariadb", version: "12.3.4", memory: "1g" });
```

## Choosing a version

Use a complete numeric tag **as text**. Postgres takes two components, MySQL and MariaDB three. MySQL also publishes four-component updates such as `"9.7.4.1"`. Postgres uses the [official Alpine variant](https://hub.docker.com/_/postgres). Give just the version. An image name, suffix, `latest` or bare major is refused. A future patch in one of these series works without a provider update once its official image exists for this processor.

| Engine and support policy | Series | End of maintenance |
|---|---|---|
| [Postgres](https://www.postgresql.org/support/versioning/) | 15, 16, 17, 18, 19 | November 2027, 2028, 2029, 2030, 2031 respectively |
| [MySQL LTS](https://www.oracle.com/assets/lsp-tech-chart-069290.pdf) | 8.4, 9.7 | Premier support ends April 2029 and April 2031. Extended support ends April 2032 and April 2034 |
| [MySQL Innovation](https://dev.mysql.com/doc/refman/26.10/en/mysql-releases.html) | 26.10 | Next Innovation release |
| [MySQL 8.0](https://dev.mysql.com/doc/relnotes/mysql/8.0/en/) | 8.0 | April 2026. **No more security updates.** Plans warn about this |
| [MariaDB Community LTS](https://mariadb.org/about/#maintenance-policy) | 10.11, 11.4, 11.8, 12.3 | February 2028, May 2029, June 2028, June 2029 respectively |
| [MariaDB rolling](https://mariadb.org/about/#maintenance-policy) | 13.1 | Q1 2027 |

The [tested series](../src/hostd/engines/versions.ts) cover stable releases as of December 2026. Short-lived series can leave you needing a migration soon. MySQL 8.0 starts with [8.0.11, the first stable release](https://dev.mysql.com/blog-archive/changes-in-mysql-8-0-11-general-availability/). Older tags can lack an arm64 build. MySQL may publish a three-part tag as an alias for a four-part update. The version shown is the tag you requested. The digest identifies the exact build. A plan checks the version syntax and series. Only deploying a new version contacts [Docker Hub](https://docs.docker.com/reference/api/hub/latest/operations/GetRepositoryTag/) for the index and platforms. A missing tag, missing build or failed lookup leaves the running server alone. Docker pulls by the recorded digest. If that image was pruned and cannot be downloaded, restore access to that digest. The same tag may now point elsewhere.

**Upgrading hostd from numeric versions.** Run `alchemy-vps init` again. The old pins map `18` to `"18.7"`, `9.7` to `"9.7.4.1"` and `12.3` to `"12.3.4"`. Put the matching text in the project. The image, files and container stay as they were. TypeScript now requires text. At runtime an old number still matches its original pin with a warning. A new database always needs text.

**Old limits below the minimum.** Postgres below `256m` and MySQL below `512m` still work with their original version, with a warning. Schedule a restart to raise the limit before updating the database. After that you cannot set the old limit again.

**Updating the database.** You decide when to take security fixes. Read the release notes and take a backup before raising the minor version. A memory or minor version change restarts the server on deploy. Check the plan. Apps must reconnect and retry at startup, including after a reboot. A stop gives the database 60 seconds to finish. If it did not close its files properly, because of a crash, a power loss or a stop that took longer, the old version starts once more without a network to repair them before the new one gets them.

After acceptance, hostd keeps trying the new digest. While its image cannot be downloaded, the old server keeps running, apps can be released, and you can deploy the old version again to cancel the change. Once the new version has opened the files there is no way back. If the server stays unhealthy, inspect `docker logs` for its container, check disk and memory, then correct the problem and redeploy the same version. Never start an older image on those files. Restore your pre-upgrade backup into a separate database if you need to go back. A different engine or series needs a migration.

- [Postgres](https://www.postgresql.org/docs/current/upgrading.html) keeps storage compatible between minor versions.
- [MySQL](https://dev.mysql.com/doc/refman/8.0/en/mysql-upgrade.html) upgrades system tables on startup from 8.0.16. On [earlier versions](https://dev.mysql.com/doc/refman/8.0/en/upgrade-binary-package.html), hostd runs `mysql_upgrade` on a server with networking disabled, then stops it before the ordinary start. [In-place downgrades within an LTS series](https://dev.mysql.com/doc/refman/9.7/en/downgrading.html) have different rules from [8.0](https://dev.mysql.com/doc/refman/8.0/en/downgrading.html), which cannot go back below 8.0.35.
- [MariaDB](https://mariadb.com/docs/server/clients-and-utilities/deployment-tools/mariadb-upgrade) normally needs no `mariadb-upgrade` for a minor change, and hostd does not run it. If you want its check of the system tables as well, run `docker exec -u root DB mariadb-upgrade --no-defaults --force --socket=/tmp/avps.sock --user=root` on the server, with the name of the database container for `DB`. Without `--force` it skips minor changes. [Exceptions to backward compatibility](https://mariadb.com/docs/server/server-management/install-and-upgrade-mariadb/downgrading-between-major-versions-of-mariadb) have occurred even in stable releases.

## Connections

Each database has a named Docker volume, a private network and one server. It publishes no port. Apps sharing a database share its network **and can reach each other's ports**. They also share its owner login. On Postgres it has no superuser, create-role or create-database privilege. On MySQL and MariaDB it can change or drop the `app` schema, with no global privileges, file access or grant option.

MySQL and MariaDB use `utf8mb4`. Traffic stays on the server, in the private network.

**MariaDB** gets a plain address that common clients accept, `mysql://app:…@host:3306/app`. MariaDB 10.11 has no TLS in this setup. From [11.4](https://mariadb.com/docs/server/security/encryption/data-in-transit-encryption/zero-configuration-ssl) the server configures it automatically. Whether the client uses it depends on the client.

**MySQL** has no address that suits all of them. Its login needs encryption or the server's public key until the server has seen the password once, and it forgets that when it restarts. So the address ends with `?ssl-mode=REQUIRED&allowPublicKeyRetrieval=true`:

| Client | With the address as it is |
|---|---|
| Bun SQL, mysql2, Drizzle, Sequelize, Knex, Prisma 6 and 7, sqlx | Works. mysql2 can print a warning about an option it does not know |
| TypeORM | Fails after a restart of MySQL. Pass the parts of the address yourself, with `ssl: { rejectUnauthorized: false }` |
| PyMySQL, SQLAlchemy, Django | Remove everything from the `?` and turn on TLS in the client, for example `ssl={"check_hostname": False}` |
| Go | Its driver wants a DSN: `app:…@tcp(host:3306)/app?tls=skip-verify` |

The full client table is from MySQL 9.7. On the other series the automated cold-start checks use Bun SQL and mysql2. Verify other drivers and wrappers with the exact image you plan to use.

If you use another client, test it right after `docker restart`. An app that works on a warm server can fail there.

### Sizing

`memory` is a hard limit in whole MiB or GiB with no extra swap, up to `64g` or the server's RAM, whichever is smaller. Budget separately for each database, apps and the OS. Use small pools across all apps and jobs.

On Postgres below `1g`, parallel queries and JIT are off and each connection gets less memory for sorting. MySQL and MariaDB limit the InnoDB buffer pool, per-connection sorts and in-memory temporary tables. Large reports can be slow, need disk space or exceed the memory limit. Give the database more memory for those.

On a four-CPU x86-64 runner MySQL 9.7 restarted at 384 MiB during 20 concurrent writes of 1 MiB. It passed at 512 MiB. MariaDB 12.3 passed at 384 MiB. The MySQL minimum is 512 MiB even on arm64.

On the [arm64 test VM](#memory-measurements), all tested MySQL and MariaDB series handled joins and grouping over 250,000 rows, 1 MiB values and 300 prepared statements each on 20 connections at the minimum. Heavier work can still exhaust memory and disconnect every client. A single statement can take up to 1/16 of the limit, capped at 64 MiB. A value written as text in a statement can take twice its size. Store big files in a volume.

## Loading a dump

Start with an empty database. Stop traffic and workers, leave one bound app running and take a backup first. Use a trusted plain SQL dump for **one** database. Omit users, grants, owner changes, database creation and `USE`. For Postgres use `pg_dump --no-owner --no-acl`. For MySQL use `mysqldump --no-tablespaces --set-gtid-purged=OFF`. For MariaDB use `mariadb-dump`. Check routines and extensions first.

Use an administrator's SSH login with Docker access. Run `docker ps` there to find the running app container (`APP`) and its database container (`DB`). Replace those two names and the example host in one of these commands. The app here uses `DATABASE_URL`. The password stays on the server. Postgres reads it from a pipe. The other clients read a private file in the database container's shared memory, removed on exit. Keep SSH without a terminal, and leave the dump on your computer.

**Views and triggers from MySQL or MariaDB** name the user who made them. That user does not exist here, and the load stops halfway with `Access denied`. Remove those names first and load `clean.sql`. The views and triggers then belong to `app`. Stored routines (`--routines`) need the same edit by hand.

```sh
LC_ALL=C sed -E '/^\/\*M?!50[0-9]{3}/ s/ ?DEFINER=`[^`]*`@`[^`]*`//' dump.sql > clean.sql
```

### Postgres

```sh
ssh -T root@example.com '
  { docker inspect -f "{{range .Config.Env}}{{println .}}{{end}}" APP |
      sed -nE "s|^DATABASE_URL=postgresql://app:([0-9a-f]{64})@.*|\\1|p"
    cat
  } | docker exec -i DB psql -X -v ON_ERROR_STOP=1 -W -h 127.0.0.1 -U app -d app
' < dump.sql
```

### MySQL

```sh
ssh -T root@example.com '
  set -e
  conf=$(docker exec DB mktemp /dev/shm/client.XXXXXX)
  trap "docker exec DB rm -f $conf" EXIT
  docker inspect -f "{{range .Config.Env}}{{println .}}{{end}}" APP |
    sed -nE "s|^DATABASE_URL=mysql://app:([0-9a-f]{64})@.*|[client]\\npassword=\\1|p" |
    docker exec -i DB tee "$conf" >/dev/null
  docker exec -i DB mysql --defaults-file="$conf" --default-character-set=utf8mb4 -h 127.0.0.1 -u app app
' < dump.sql
```

### MariaDB

```sh
ssh -T root@example.com '
  set -e
  conf=$(docker exec DB mktemp /dev/shm/client.XXXXXX)
  trap "docker exec DB rm -f $conf" EXIT
  docker inspect -f "{{range .Config.Env}}{{println .}}{{end}}" APP |
    sed -nE "s|^DATABASE_URL=mysql://app:([0-9a-f]{64})@.*|[client]\\npassword=\\1|p" |
    docker exec -i DB tee "$conf" >/dev/null
  docker exec -i DB mariadb --defaults-file="$conf" --default-character-set=utf8mb4 -h 127.0.0.1 -u app app
' < dump.sql
```

Check the exit status and the imported data before resuming traffic. A failed load can leave a partly populated database.

## What stays on the server

Removing an app or rolling it back leaves all database writes in place, including writes by a failed release. Keep changes compatible with older app versions. There are no migrations, backups, replicas or laptop connections yet. **Losing the server can lose all the data.**

1. Remove bindings from apps and jobs and deploy, or remove those resources. A live or pending release or unfinished job run that needs the database blocks its removal.
2. Remove the database from the stack and deploy. The server stops its container, disables automatic restart and keeps the volume and login. Destroying a whole stack does this too.
3. Deploy the same name in the same stack and stage to use the data again. Do this before rolling back to a release that needs a kept database. A different name creates a separate, empty database, and the plan warns about that. `renamedFrom` is refused.

```sh
alchemy-vps db list deploy@example.com
alchemy-vps db delete deploy@example.com --stack Notes --stage prod notes
```

List reports disk usage in MiB, including the engine's own files. Delete permanently erases a kept database. It requires the exact name again at a terminal, even with `--yes`. A kept release that can still roll back to the database blocks erasure. Remove the app or wait for that release to leave the rollback history first.

## Recovery

The stage lease protects each decision. Before Docker changes, hostd records the desired settings, image digest and a random database ID in SQLite. A request key identifies retries. The server finishes accepted work even if the client goes away. On startup it reconciles each database independently while the apps recover. If that fails, for example because the registry is away, it keeps trying with growing pauses of up to a minute, and a deploy can go in between. Only a permanent deletion is tried once per start.

Postgres setup runs [initdb](https://www.postgresql.org/docs/18/app-initdb.html) in a private scratch directory without a network. Only a finished cluster is renamed into place. The normal container runs Postgres directly. It cannot initialize another cluster. The server uses a local peer-authenticated socket for setup and sends the generated password to psql on standard input. It sets that password on every deploy that changes the database, and at every start of hostd, in case the app changed it. The app connects with SCRAM. Postgres through 17 mounts the volume at `/var/lib/postgresql/data`, with the cluster in `cluster`. From 18 it mounts at `/var/lib/postgresql` and uses `<major>/docker`.

[MySQL](https://hub.docker.com/_/mysql) uses [mysqld initialization](https://dev.mysql.com/doc/refman/9.7/en/data-directory-initialization.html). [MariaDB](https://hub.docker.com/_/mariadb) uses [mariadb-install-db](https://mariadb.com/docs/server/clients-and-utilities/deployment-tools/mariadb-install-db) without the test database. Both run in `staging` without a network. A temporary server with TCP disabled restricts root to the local socket (`auth_socket` or `unix_socket`), then creates the database and app login with its final password. Passwords go to a batch client on standard input. After a clean shutdown hostd flushes the files and renames the directory to `data`. A retry discards only `staging`. Normal starts run `mysqld` or `mariadbd` directly. hostd checks the files, schema and login, repairs a changed password and tests TCP as the app.

All three engines keep a networkless helper with a read-only mount while initializing, stopped or between containers. It keeps the volume through consecutive system and volume prunes. A pruned network is recreated. The helper goes away once the server is ready or when permanently deleting its data.

If you restore an older `hostd.sqlite`, it may not know a newer database. A deploy then finds the volume and refuses to start an empty database next to it. A missing known volume, missing cluster or foreign ownership label stops recovery. Restore the original data and ownership before deploying again.

## Testing a release series

The Linux arm64 tests start real images and connect from an app. Each upgrade starts with a committed row, then writes a new value with the newer server. After a clean stop, the probe tries the old image on **a disposable copy** of those files, without a network.

| Engine | Upgrade tested | Result on the copy |
|---|---|---|
| Postgres | 18.6 → 18.7 | 18.6 read the new value |
| MySQL | 8.0.29 → 8.0.46 | 8.0.29 refused the downgrade |
| MySQL | 9.7.2 → 9.7.4.1 | 9.7.2 read the new value |
| MariaDB | 12.3.3 → 12.3.4 | 12.3.3 read the new value. `mariadb-upgrade --force` passed |

This tests specific pairs after a clean stop. None of these probes establishes that a rollback is safe after an interrupted upgrade.

### Memory measurements

`13-load` runs concurrent joins, groups and an index build over 1.5 million Postgres rows or 250,000 MySQL or MariaDB rows. For the latter two it also tries large values and 6,000 prepared statements. The test checks the actual cgroup limit, out-of-memory kills, the server start time and a saved row.

Each entry gives **limit / peak anonymous memory / peak total memory** in MiB on the arm64 test VM. We sampled anonymous memory during joins and grouping. The cgroup peak through index creation includes shared memory and reclaimable file cache, so it can reach the limit. The large-value and prepared-statement checks run separately. Every engine uses its default as its minimum. Postgres also passed at 128 MiB here, but once lost its connections at that limit on an x86-64 runner.

| Engine | Version | Limit / anonymous / total |
|---|---|---|
| Postgres | 15.20 | 256 / 76.1 / 256.0 |
| Postgres | 16.16 | 256 / 76.5 / 256.0 |
| Postgres | 17.12 | 256 / 76.9 / 256.0 |
| Postgres | 18.7 | 256 / 80.7 / 256.0 |
| Postgres | 19.0 | 256 / 81.2 / 256.0 |
| MySQL | 8.0.46 | 512 / 209.6 / 512.0 |
| MySQL | 8.4.13 | 512 / 231.1 / 274.4 |
| MySQL | 9.7.4.1 | 512 / 231.0 / 290.6 |
| MySQL | 26.10.0.1 | 512 / 236.6 / 284.6 |
| MariaDB | 10.11.20 | 384 / 94.4 / 384.0 |
| MariaDB | 11.4.14 | 384 / 95.4 / 384.0 |
| MariaDB | 11.8.10 | 384 / 121.8 / 384.0 |
| MariaDB | 12.3.4 | 384 / 120.7 / 384.0 |
| MariaDB | 13.1.2 | 384 / 116.4 / 384.0 |

### Running the tests

On a shared test VM, use `test/with-vm.sh` and keep runs short. Set `DB_ENGINE` to `postgres` (default), `mysql` or `mariadb`. Set `DB_VERSION` for another example in that engine’s list. For instance, inside a prepared run, `DB_ENGINE=mysql DB_VERSION=8.4.13 bun test/database-versions.ts 1` interrupts setup, connects from an app and restarts the server. With the same settings run `bun test/databases.ts 13` for the memory limit. Case 17 exercises two clients right after a restart.

For the other cases in `test/database-versions.ts`, leave `DB_VERSION` unset. Case 3 takes `DB_UPGRADE_FROM`, a hostd bundle built from the last numeric version. It checks the original project and its switch to text, including an old limit below today's minimum. Cases 4 and 10 also accept `DB_ENGINE=mysql DB_VERSION=8.0.46` to test the older 8.0 files. Case 10 cuts the power while the old server still has work to write. Case 6 runs the SSH scripts above. Case 7 kills hostd before and after each step of a minor upgrade. Select steps with `DB_STEPS=replace,start`, one side with `DB_WHEN=after` or a machine crash with `DB_VICTIM=power-loss`.

On a dedicated test VM, `test/database-series.sh` runs all the series and builds the old hostd from Git. The original crash matrix in `test/databases.ts` accepts `DB_GROUP=restart`, `create` or `remove`.

## Adding an engine

Each engine in `src/hostd/engines` implements the contract in `engine.ts`. Import the new factory and add its name to the `engines` object in `index.ts`. This object defines the Alchemy props union. Its keys are the engine names, and each factory's `Engine<Props>` supplies its branch. The client imports only the type. Add examples for the new engine to `versions.ts` and define how to recognize its release series. The resource, request handlers, app and CLI are shared.

### A server engine

1. Write a factory with its own props. Reject unknown keys, validate each value and return normalized settings including the release series. See `mysql.ts` and `mariadb.ts` for two distributions that share a client protocol.
2. Supply `service` with a validated official tag, user, data mount, memory, server command, optional environment and stop signal. The host manages the volume, network, labels, restart and stop. A normal command may only open existing data. Supply a long-running `holdVolume` command. Use the same image to assign ownership of the scratch directory by account name.
3. In `prepare(directory, run, password)` use the isolated helper to initialize a scratch directory. Pass a callback to `run` to configure a temporary server over a socket. It must exit cleanly before the files are flushed and renamed. Check the expected files in `check`.
4. In `ready`, wait for the local socket and repair the password if needed. Send secrets on stdin and suppress sensitive diagnostics. Use `verify` to check the database and owner on every start and plan.
5. Return the connection URL from `bind`. Exercise the shared tests in `test/databases.ts` and the database job in `test/jobs.ts`. For example, use `DB_ENGINE=mariadb bun test/databases.ts 1 5` inside a prepared `test/with-vm.sh` run.

### SQLite

1. Write `sqlite.ts` with its props, validation and factory, and add `sqlite` to the props registry. Omit `service` and `ready`. No container, network or login is needed.
2. In `prepare`, make the database file in the volume with the intended app user's permissions. Flush and rename before exposing it. In `check`, refuse a missing file. Never follow links left by app code.
3. Return a unique in-container directory as `mount` and the file URL inside it as `value` from `bind`. The app receives the existing volume and variable. This volume is independent of the app's release snapshots.
4. Test writer contention and file ownership. For an engine without a stopped container, Docker's ordinary volume prune leaves a named volume alone, but pruning **all** unused named volumes can erase it. Account for that before shipping it.
