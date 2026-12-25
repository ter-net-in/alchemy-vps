# Working on alchemy-vps

A provider for Alchemy v2 that deploys to one plain Linux server. Read `README.md`, then the parts of `docs/spec.md` that you need. `llms.txt` is for agents that *use* the package: keep it right when a setting or command changes.

## How it fits together

- `src/*.ts`: the Alchemy side. One resource is two files: its props (`src/app.ts`) and its provider (`src/app-provider.ts`). `src/server.ts` has what every provider needs. `src/host.ts` lists the resources.
- `src/hostd`: the service on the server, one Bun process that runs as root. **SQLite decides what is true.** Docker and Caddy are brought in line with it, also after a crash.
- `src/cli`, `bin`: the commands.
- `src/protocol.ts`: plain data that both sides agree on.

Places to plug a new part in, so that features do not edit the same lines:

| Need | Where |
|---|---|
| A new resource | A new pair of files, one entry each in `Provider.collection` and `Layer.mergeAll` in `src/host.ts`, exports in `src/index.ts` |
| Requests to hostd | `handlers` in `src/hostd/main.ts`, by the first word of the path |
| Work when hostd starts | `afterRecovery` in `src/hostd/main.ts` |
| Tables | `changes` in `src/hostd/db.ts`, with a name of its own |
| An extra network for an app | `joins` in `src/hostd/docker.ts` |
| What a stack keeps on the server after a destroy | A query in `contents`, and `freeIfEmpty` where the last of it goes, in `src/hostd/stack-names.ts` |
| A command that changes something of a stack | `locked` in `src/cli/apps.ts` |
| Sites that are not apps | `otherSites` in `src/hostd/routes.ts` |
| A setting of an app | `AppProps`, `toSpec`, `AppSpec`, and `SETTINGS` and `assertSpec` in `src/hostd/releases.ts` |

## Rules

1. **A crash at any moment must be harmless.** Every change on the server is a list of steps that can be repeated. Write what you intend to SQLite before you do it. Wrap steps in `step(name, fn)`, which lets the tests kill hostd, Caddy, Docker or the machine there.
2. **Never lose data.** Never create an empty volume or database where a known one should be. Removing something from the code keeps its data.
3. **hostd is the only one that changes things**, and only its own: check the labels and the database before you change or delete a container, network, volume or file.
4. **Every request can be hostile.** hostd checks every field strictly, because values end up in Caddy's config, Docker calls, SQL and terminals. Pass programs their arguments as a list, never through a shell.
5. **Changes need the lease** (`underLease`). Reading does not.
6. **Secrets** stay out of logs, errors, plans, process lists, container labels and answers. Use `Redacted` on the Alchemy side.
7. **A setting that is left out stays out of the spec.** Never add a default to `toSpec`: it changes the saved settings of every app, and all of them would be deployed again.
8. **No new dependency** without a strong reason. Say so in your report.
9. Existing behaviour and tests stay as they are, unless the feature says otherwise.

## Style

Match the code around you: short files, small functions, plain English names, few comments. A comment says why, not what. Messages to people are plain sentences that say what happened and what to do. Documentation is short and honest, with tables or lists where they help, and says what does not work.

Put one empty line between functions, and around every declaration or block that takes more than one line. Prettier does the rest: run `bun run format` before you commit. It keeps your empty lines but does not add them.

Look up current documentation before you use a library, and read the installed source of `alchemy` and `effect` in `node_modules`: both are betas, and examples on the web are often for older versions.

## Tests

Everything is tested for real, on local Linux VMs. Make them as described in `README.md`. Everybody who works on the same machine shares them:

```sh
test/with-vm.sh bash -c 'bash test/prepare.sh 3600000 && bun test/releases.ts 1 2'
```

- **Always go through `test/with-vm.sh`.** Without it you break somebody else's test. Hold a VM for less than about 10 minutes, one at a time.
- Never touch these VMs in another way, never delete or resize them, and never use another server. Only made-up data.
- `CADDY` chooses the kind of server: `container` (default), `own` or `host`. See `test/lib.ts`.
- Put the tests of a new feature in their own file, `test/<feature>.ts`, with the helpers of `test/lib.ts`, and add it to `test/all.sh`.
- Test crashes at each of your steps (see the matrix in `test/releases.ts`), bad input, and that another app keeps working.
- **Break your own code on purpose**, once per important rule, and see that a test notices for the right reason. A missing site in Caddy answers 200 with an empty page, so look at the content.
- Do not commit changes in `test/results`: those files belong to the full run on `main`.
- Before you finish: `bunx tsc --noEmit`, `bun test test/context.test.ts`, your own tests, and `releases.ts 1 2 6 11 12 13 14 18 20`.

## Git

Commit on your own branch with clear messages. Do not push, merge, publish, or touch other branches and worktrees.
