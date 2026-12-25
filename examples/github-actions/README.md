# Deploy from GitHub Actions

A small app with a SQLite file, built from its Dockerfile **on the server**. Every push to `main` deploys it. You can also deploy from your laptop: both use the same saved state, and only one can deploy at a time.

## Set up

1. Prepare the server. This prints the server ID:

   ```sh
   bunx alchemy-vps init deploy@example.com
   ```

2. Put the server, its ID and your domain in `alchemy.run.ts`.

3. `alchemy-vps` is not on npm yet, so keep a packed copy in your repository. In the `alchemy-vps` folder:

   ```sh
   bun pm pack --filename /path/to/this/project/vendor/alchemy-vps.tgz
   ```

   Then run `bun install` here, and commit `vendor` and `bun.lock`.

4. Make a key for CI. This prints the four commands that store everything in GitHub:

   ```sh
   bunx alchemy-vps ci add deploy@example.com hello
   ```

   The workflow uses the GitHub environment `production`. To store the values only there, add `--env production` to those commands.

5. Store the app's own secret: `gh secret set GREETING_TOKEN`.

## From your laptop

```sh
export ALCHEMY_STATE_PASSPHRASE=...   # the same one as in GitHub
export GREETING_TOKEN=...
bunx alchemy plan --stage prod        # empty if CI already deployed this commit
bunx alchemy deploy --stage prod
```

## What the CI key can do

It cannot run commands, copy files or open ports on the server, and `hostd` never sends secrets back. But it can deploy, roll back and delete **every app** that `alchemy-vps` manages there. New code for an app can read that app's data. So protect the `main` branch and the `production` environment as you would protect the server.

If the key leaks: `bunx alchemy-vps ci remove deploy@example.com hello`. This also cuts connections that are open.

## Good to know

- **Only files that matter cause a release.** `.dockerignore` lists what is sent to the server. A commit that changes something else deploys nothing.
- **Never put secrets in a build.** Build arguments stay readable in the image, so secret ones are refused. Pass secrets through `env`.
- **A second push waits** for the first. If a third one arrives, GitHub drops the second.
- **If your laptop is deploying**, the CI job stops with a clear message and changes nothing. Run it again.
