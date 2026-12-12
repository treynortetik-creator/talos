# Old clients are tested

Room decision 4. A phone, the iPhone shell or the Mac window keeps running the web bundle it last loaded, often from its
service worker's cache, after the relay and the bridge under it have changed. So a change to the protocol, the relay or
the bridge's hello should be tried against the bundle that is live now, by hand, before it ships.

## The saved bundles

- **Who saves them:** `.github/workflows/web-bundle.yml`, after every successful production deploy of talos-app. Railway
  posts a GitHub `deployment_status` per deploy; `web-bundle-deploy.yml` notices the successful production one and starts
  `web-bundle.yml` by `workflow_dispatch` on main with the deployed sha. Neither a `deployment_status` run (no ref) nor a
  `workflow_run` run (read-only cache) can carry the bundle between its jobs through the Actions cache, which is how it
  goes (the artifact quota is full). It builds `apps/web` at that sha exactly as `apps/relay/Dockerfile` does, with the
  deploy's short sha as the version, as on Railway, and only for the live deploy (the newest successful production one).
  A missed one can be saved by hand the same way: `gh workflow run web-bundle.yml -f sha=<deployed sha>`. A rollback to a
  commit older than this workflow (2026-11-18) is not saved by itself: that commit's own workflow files run; save it by
  hand once it is live.
- **Seen when it fails:** its `report` job posts the commit status `web-bundle/save` on the deployed commit, success or
  failure, with a link to the run. From 2026-11-16 to 11-17 the publish step failed on every deploy and nothing said so.
- **Where:** a prerelease named `web-bundle-<sha8>`, never marked latest. It holds two files: `web-bundle.tar.gz` (the
  built app without source maps or `.md` files) and `manifest.json`. A redeploy of a sha already saved (a rollback)
  replaces its release, so it is the newest again: "newest" means published last, and that is what is live.
- **Only main:** a deployed sha that is not on main is not saved.
- **What the manifest holds:** sha, version, deployed_at and a sha-256 per file. Nothing else: no environment, no host, no
  names.
- **How many:** the newest 3, by when they were published. The newest is the one live now. The two before it are kept for a phone left
  closed over several deploys.
- **Personal data:** the job runs `scripts/check-no-personal.sh`'s generic rules over what it publishes: the manifest, the
  release's name and notes, and every bundle file outside the hashed `assets/`. Those are compiled from sources every
  push already scans; their minified text throws up random look-alikes, so they are left out.
- **Permissions:** three jobs, so no code from the repository or its dependencies runs where the write token is. `build`
  (read-only) checks out, installs, builds, scans and uploads a workflow artifact. `publish` (contents: write, and
  actions: read for the artifact) does no checkout and no install, only `gh`. Actions are pinned by commit sha. The workflow runs on `deployment_status` only, never on a pull request.
- **If the repository's visibility ever changes** (made public, or squashed into a new public repository), delete every
  `web-bundle-*` prerelease first: they are built copies of the private app.

## Trying an old client by hand

No gate or CI step runs old-client specs any more: the browser tests were cut on 2026-12-11 (owner rule), and
`scripts/old-client.sh` and `e2e/tests/old-client/` went with them. The saved bundles stay, so a person can still do the check
when a change to the protocol, the relay or the bridge's hello (`handshake.ts`, `relay-client.ts`, `bridge.ts`, `frames-out.ts`)
could break a page that is already open on a phone.

1. Download the newest saved bundle: `gh release download web-bundle-<sha8> -p web-bundle.tar.gz -p manifest.json` (the newest
   is the one published last), and check each file against `manifest.json`.
2. Unpack it into a folder and start this tree's relay with `TALOS_WEB_DIR` pointing at that folder, next to this tree's bridge.
3. Open the relay in a browser and in the iPhone shell: the old page must still sign in, load threads, send a message and show
   the reply, and a card must still resolve. A page that shows a blank screen or a "refresh" loop is the failure this check is for.
4. Say what was checked in the change's description (the Cyclops break-it checklist in `~/Talos-shared/specs` lists it).
