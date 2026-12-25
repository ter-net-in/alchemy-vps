# Audit of 24 December 2026

A search for bugs and security problems in all code that runs on the server or sets it up. Everything happened in test machines with made-up data.

## Who checked what

**GPT-6.3 Astra checked only part of it.** OpenAI's safety filter stopped it twice: the first time after about five minutes, the second time (when asked only about reliability) before it reported anything. What it had found by then is in the first table. Claude, which also wrote the code, did the rest. So **the security part has had no independent review.** OpenAI offers a [separate form of access](https://platform.openai.com/settings/organization/status-and-access) for this kind of work.

"Fixed" below means that a test shows the problem is gone, unless it says otherwise.

## Found by Astra

| # | Problem | Now |
|---|---|---|
| 1 | If another program edited the Caddyfile at the same moment as `take-over`, that edit was lost | It notices, changes nothing and asks you to run it again |
| 2 | After renaming a volume, `--undo` gave the old container **older data** | It follows the volume that holds today's data, and stops if that is unclear |
| 3 | Running `take-over` during a deploy deleted the files that the deploy was sending | It leaves them alone |
| 4 | A version that failed could leave files in an empty volume | Only a new volume gets files from the image |
| 5 | Copies of data stayed on the server after failed releases, and after an app was deleted | At most three per app, and none after it is deleted |
| 6 | Another site that uses the same container stopped working after the move | Refused, with the names of those sites |
| 7 | If somebody had started the old container again by hand, `--undo` replaced its data while it was running | It is stopped first, and its data is saved |
| 8 | A repeated request for a deploy that had nothing to do is not remembered | Harmless, because a repeat has nothing to do either. Only a comment was wrong |

## Found by Claude: security

| # | Problem | Now |
|---|---|---|
| 9 | **Apps could reach each other's private ports** and send made-up network packets | Each app has its own network, without that right. It can still reach the internet |
| 10 | An app could start programs without end and take the server down | At most 4,096 per app |
| 11 | `init` and `take-over` run as root and write in the folder of the Caddyfile. A link planted there could make them overwrite another file | They never write through such a link |
| 12 | Text from the server ended up in commands to copy, or in your terminal, without a strict check: its host key, its id, app names and build output | Checked or cleaned. No test for each of them |

## Found by Claude: bugs

| # | Problem | Now |
|---|---|---|
| 13 | If the database could not be written at the moment that a release failed, the site stayed down until `hostd` restarted | It keeps trying |
| 14 | With Caddy on the server itself, `{$NAME}` variables in the Caddyfile were lost at every release. That could change other sites | They are kept |
| 15 | If another program made Caddy reload during `take-over`, the site could disappear for a moment | Fixed when the site is in the Caddyfile itself. See the limits |
| 16 | An old copy of the Caddyfile, put back later, broke **all** sites, because it pointed to a file that was gone | A missing file no longer matters |
| 17 | `init` loaded edits that somebody had not loaded yet, and could remove an edit made at the same moment | It refuses the first and keeps the second |
| 18 | Site files imported through a link (as in `sites-enabled`) were not found, or an interrupted change to them was not finished | Both work |
| 19 | An edit at the wrong moment made `take-over` say that Caddy had to be restarted | It looks again before saying so. No test for `init` |
| 20 | A Docker download that hangs blocked an app for ever | It stops after 30 minutes. Not tested |

## Checked, without finding a problem

Database queries, the debug functions (off unless a test turns them on), what a CI key may do, who can reach the socket, how source files are unpacked, the pinned Bun download, which container options an app can choose, and the headers that Caddy adds.

## Known limits

- **A CI key gives access to the data of every app on the server.** New code for an app can read that app's data, and one key can deploy all apps. `ci add` now says so. Server grants, added after this audit, limit a token to its own stacks.
- **Apps have no memory limit unless you set `memory`.** One that uses too much can slow the others down.
- **Builds share a cache.** A Dockerfile from one project can affect the cached files of another. All projects on one server must trust each other. Server grants, added after this audit, keep the uploads, image tags, cache mounts and cached steps of each stage apart.
- **Copies of data contain personal data too**: the last three snapshots of each app, until newer ones replace them or you delete the app, and every copy made by `--undo`, **until you delete it**. The command prints where that copy is.
- **Renaming a volume starts the app with an empty one.** The old one stays on the server.
- **An old container that you start by hand after the move** runs next to the new one, with its own old data.
- **A site in a file that the Caddyfile imports** can still disappear for a moment, if another program makes Caddy reload during `take-over`.

## Tests

The new code was broken on purpose 20 times, once per fix that has a test. In the end every one is caught, but not at first:

- **Two were caught for a wrong reason**, and one was missed. Those tests are better now.
- **The simulated visitors were too easily satisfied.** Caddy answers "200 OK" with an empty page for a site that it does not have, and they counted that as fine. So earlier claims that "no visitor noticed" were weaker than they sounded. An empty page now counts as an error, and the tests ran again with that.
- **Edits by another program** are now tried after every single command that `take-over` runs, instead of only at random moments.
- **The first fix for number 1 was not complete.** An edit in the few milliseconds of writing to the disk was still lost. The random test found it, once in about 40 tries. The check now comes right before the change, and a test makes an edit at exactly that moment. What is left is a gap far below a millisecond, which cannot be closed without the other program's help.

**Results.** The first table is the full run on 24 December 2026, after eight new features were merged. The numbers are planned crashes, and the longest time until everything worked again.

| Tests | Caddy in your container | Caddy that `init` starts | Caddy on the server itself |
|---|---|---|---|
| Moving a site and back (`take-over`), without crashes | Passed | Passed | Passed, x86-64 |
| `take-over` with crashes | Passed: 172, 8.6 s. Random: 91 | Passed: 172. Random: 86 | Passed during the audit, not run again |
| Releases with crashes | Passed: 220, 4.4 s | Passed: 220, 5.3 s. Random: 100 | Passed: 176 without power loss, x86-64 |
| `init`, building from source | Passed | Passed | Passed, x86-64 |

| Other tests | Result |
|---|---|
| Databases, scheduled jobs, networks and memory, logs, domains, static sites, stack names | Passed on arm64, and on x86-64 without the power losses |
| An empty server, Ubuntu and Debian | Passed |
| Deploying with Alchemy, CI, one project for two servers | Passed |
| Rehearsal of moving a complete website, with made-up data | Passed |

What this full run found:

- **A page without its scripts.** While Caddy reloads, its old and new settings both answer for some milliseconds. A visitor of a static site could get the new page and a 404 for its new script. Now the old settings find it too. A test with old connections during 25 releases fails without this and passes with it.
- **Five tests that were wrong or out of date**, and no longer matched what the program should do. They were corrected and passed.
- **Some connections still drop while Caddy reloads.** About 1 in 70 visits in a test that opened connections as fast as it could. A browser usually tries again by itself.

Later runs, on 25 December, found two rare bugs in older code. Both are fixed:

- **Two versions at once.** If Docker is killed in the few milliseconds in which it starts a container, it forgets that this one runs. A stop and even a removal then do nothing. If hostd was killed at that moment too, it started the old version next to the forgotten new one, on the same data. Now hostd also asks Linux, and ends what Docker has forgotten. A random crash found it, and a new test makes it happen on purpose.
- **An edit of the Caddyfile could still be lost** (number 1 again), if another program wrote in the instant between our last look and our change. Now that program waits, or its edit is put back. A test makes that instant longer: the old code lost about half of the edits, the new code none of 400. The first time this test failed, we wrongly blamed only the test.

After these fixes all planned crashes passed again: 220 for releases, 172 for `take-over`, 42 for jobs, 38 for Postgres and 46 for MySQL. So did 198 random ones.

Two reviews of exact database versions, also on 25 December, found two more before that code was on the main branch:

- **MySQL 8.0 could stay down after an upgrade.** A version from 8.0.30 cannot open the files that 8.0.29 or older leaves after a crash, and hostd refused the way back. Now the old version first starts once more and closes its files.
- **Two database servers on the same files.** That repair could outlive hostd. If the owner cancelled the upgrade at that moment, the real server started next to it, and Postgres lost confirmed data. Now hostd ends the repair first. A test makes it happen on purpose, and fails without the fix.

After these fixes all database tests passed on the three engines, with 48 planned crashes each and 30 more during an upgrade. The full run on x86-64, CI, two servers and the rehearsal passed too.

Later we saw on a server that **a nightly `docker image prune --all` removes the images of older releases**, so a rollback failed. Now each kept release has a container that never starts and holds its image. Two reviews of that change found six more problems. The worst: a failed release could leave the site down for good, if the live image had lost its name and the network was gone too. Tests 22 and 23 of `test/releases.ts` cover all of them, on both of Docker's image stores.

**Not tested:** a power loss on x86-64, real certificates, and Cloudflare in front.
