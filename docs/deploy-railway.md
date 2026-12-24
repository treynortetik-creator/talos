# Deploying the relay on Railway (reference)

The walkthrough for the whole setup, in plain words, is [`SETUP.md`](SETUP.md). This page is the short reference for the
Railway side.

- **Services are configured in the Railway dashboard.** The repository has no Railway settings file; set the values in
  "Dashboard settings" below by hand on the service. A new service cannot read a `railway.json` any more, so nothing sets
  them for you: without the Dockerfile path the build does not find the image, and without the watch paths every push
  redeploys.
- **One service**, built from `apps/relay/Dockerfile`. One replica, **sleep off**: the Mac's connection must stay up. Health
  check `/healthz`; restart on failure.
- **Which release it is.** A relay built from a release image (`--build-arg TALOS_RELEASE=0.1.8`, which the Dockerfile turns into the
  `TALOS_RELEASE` variable) says so: `/healthz`, `/api/me` and the health report's `relay` carry `release` (a plain `X.Y.Z`, read once
  at start; anything else is ignored and logged once). `version`, the commit, is unchanged. A relay that deploys from `main` sets
  nothing and reports no `release`; `talos-app doctor` and `status` never call it behind. For one that does report it, they count the
  published releases newer than it ("2 releases behind"), see [`bridge.md`](bridge.md).
- **Release images.** Each published release (`mac-v<X.Y.Z>`) of the public repository builds this Dockerfile with
  `TALOS_RELEASE=<X.Y.Z>` (`.github/workflows/relay-image.yml`) and pushes `ghcr.io/<owner>/talos-relay:<X.Y.Z>`, a tag that is never
  overwritten, and then `:stable` to the same image. A rerun of a release whose tag an earlier run already pushed (same commit, same
  version) pushes nothing under it and moves `:stable` to the image already there; any other image under the tag fails the run. `:stable` moves only on a release, never on a push to `main`, and a rebuild of an
  older release or a draft leaves it where it is (a rebuild by hand, with the `version` input, must name a published release or release candidate; a draft, a missing release or a bad version fails the run). **A release candidate (a prerelease) is built, scanned and pushed like a release but gets ONLY `:<X.Y.Z>`: it never moves `:stable` and never makes any other moving tag.** The release feed that the relay update path reads skips prereleases, so an RC image is never offered to a relay that follows releases. **Promote:** when a release candidate is made a full release (the workflow runs on `released` too, or dispatch the version), nothing is built: the existing `:<X.Y.Z>` image must carry a revision label equal to the release tag's commit, and `:stable` is then pointed at that exact digest by a registry-side copy (`docker buildx imagetools create`), so no bytes are pulled or pushed; a missing image or a different label fails the run. A full release made directly still builds on `published`. A run that builds nothing (a draft, another tag) says "no image built: <reason>" in its run summary. There is no `:latest`. At promotion, `bash scripts/check-relay-image.sh <X.Y.Z>` checks (anonymously, retrying for up to 10 minutes) that the public `:<X.Y.Z>` image exists and that its version label equals the tag. Before anything is pushed, the built image's `/app` folder (what the Dockerfile adds, not the base image) is exported and
  scanned (`scripts/relay-image-scan.sh`): secret-looking files (`.env*`, `*.pem`, `*.key`, `id_*`, `*.p12`), a token in an `.npmrc`, a
  `.git` folder, an absolute link, a private key or a GitHub, Anthropic, AWS or Slack token, and the personal-data rules fail the build, as does a checkout that is not exactly the tag's tracked files. A relay
  that follows `:stable` runs the newest release. **One-time owner step:** after the first push, make the `talos-relay` package public
  (GitHub, Packages, Package settings, Change visibility), or Railway cannot pull it. A rebuild by hand for a tag made before this workflow existed fails closed: the scan script comes from the tag's own checkout, which does not have it.
- **Keeping a release relay up to date.** Run `talos-app relay connect` once, in a terminal. It walks you through making a Railway
  **project token** (Project, Settings, Tokens, for the relay's environment; Railway lets you mint one only in the dashboard), reads it
  hidden (a token on the command line is refused), finds your relay's service by matching this install's relay address against the
  environment's service domains (else you paste the service ID), shows "relay service: <name>, environment <name>" and asks you to
  confirm. The token goes in this computer's key store (item `com.talos.app.railway.<h>`, one per Talos home), never in a
  file, under the account `relay:<credential_ref>`: each connect has a random ref of its own, and `relay-connect.json` in the Talos home
  names it (`credential_ref`) next to the ids, the names and the switch, so the file always points at its own token and two connects
  that overlap cannot pair one's token with the other's kind. The token is stored before the file is written; the fixed account
  `relay` is kept as a copy of the newest token so an older bridge (a rolled-back one) still finds it, and a file with no
  `credential_ref` (made before this) is read through `relay` as it always was. Before it stores a token a connect leaves a small mark
  in `relay-connect-refs/` (one 0600 file per ref); connect and disconnect remove every marked item the file does not name, so a
  connect that was killed or lost an overlap leaves nothing behind for good. A project token "can read your relay's
  settings" and nothing outside that project; an **account or workspace token** is accepted too, but "can change every project in
  your Railway account; a project key is safer", so it is kept only if you type `yes`. The bridge sends Railway one redeploy
  request (`serviceInstanceRedeploy`) and a few read-only questions that find the service; nothing else (`apps/bridge/src/relay/railway.ts`
  is the one module that talks to Railway, with a test that fails on any other operation).
  - `talos-app relay update` moves a `behind` relay to the newest release now and watches `/healthz` (every 10 seconds, up to 10
    minutes). Your agent may run it unless "Lock Talos settings" is on (the same rule as `peer link`); it never runs `connect`.
    A relay that deploys from `main` is refused ("it isn't updated from releases"); one already on the latest does nothing.
  - **Auto-update is on once connected.** At most once an hour the bridge compares its relay with the published releases; when the relay
    is `behind` and that release was not already tried, it redeploys once and says so in the default thread ("Your online relay is
    updating to X", then "is on X" or "didn't update to X: <reason>. Run talos-app relay update to try again"). After a failure it does
    not retry the same release by itself for 24 hours, and never when the relay did not come back from it. `talos-app relay auto off` turns it off (always allowed to an agent), `relay auto on`
    turns it on. `talos-app relay status` shows what is connected, the switch and the last attempt (never the token);
    `talos-app relay disconnect` forgets the token and the file; your agent may run it unless "Lock Talos settings" is on (the same rule as `relay update`).
  - **A relay the Mac app set up** holds the Railway login in the app (the app refreshes it; the bridge never sees a Railway token). The
    app writes `relay-connect.json` itself with `via: "app"` and no token. The bridge then asks through two files in the Talos home;
    their shapes are `RelayConnectFile`, `RelayRedeployRequest` and `RelayRedeployResult` in `packages/protocol/src/relay-redeploy.ts`
    (fixtures in `packages/protocol/fixtures/relay-redeploy`). The bridge writes `relay-redeploy-request.json` (0600, atomic, never
    through a symlink): `{v:1, id, release, requested_at}`; a new request replaces the old, and the bridge writes one at most once an
    hour on its own. The app ignores a request older than 10 minutes, keeps one in flight (the newest `id`), redeploys, and writes
    `relay-redeploy-result.json`: `{v:1, id, release, ok, code?, error?, done_at}`. The bridge believes only a result with the same `id`
    AND `release`, confirms the move by `/healthz`, and after 10 minutes with no result says it didn't update. `code` is one of
    `not_signed_in`, `no_card`, `railway_down`, `not_found`, `other` (an unknown one reads as `other`) and maps to a plain fix in the
    thread row. When an app update and a relay update are both due the relay goes first, and the app does not start its own install while a
    relay request is in flight. `relay disconnect` for such a relay only clears the bridge's files; the app's Railway login is removed in
    the app.
- **One volume** mounted at `/data` (SQLite database and uploaded media). Make it 5 GB: the default limits allow 1.4 GB of uploads in 7 days (`docs/SETUP.md`, step 3). There is brief
  downtime on each deploy while the old container stops; the app and the bridge reconnect with backoff.
- **Which branch a relay deploys from.** A relay service deploys on a push to its trigger branch, which is set in Railway (Service,
  Settings, Source), not in this repository. A beta relay's trigger branch is `green`: main's newest commit that CI passed on all five
  checks (the repository's CI keeps `green` pointing at it). The owner's own relay tracks `main` for now; whether it moves to `green` is his
  call. Which relays exist, and which must run only five-green commits, is a list kept outside the repository (the repository variable
  `CI_RELAY_DEPLOYS`, and `~/.config/talos-ci/relay-deploys.txt` on the lead's Mac; the format is `scripts/relay-deploys.example.txt`).
  `ci-runner.sh relays` raises an alert when a `green` relay runs a commit whose own five CI statuses are not green.
- **The lag.** A commit reaches a beta relay only after CI has passed on it and `green` has moved, about 25 to 35 minutes after it
  lands on `main`, then the build and deploy. A fix is not live on a beta relay the moment it lands.
- **Hotfixes.** (a) The normal way: the fix lands on `main`, CI goes green on all five checks, `green` moves by itself and the relay
  deploys. If the fix is green but `green` did not move (the `green` job failed), the lead moves it with the CI job's own step, by hand
  and with its checks: `bash scripts/ci-runner.sh green`, with the job's own variables (`GITHUB_EVENT_NAME=push`,
  `GITHUB_REF=refs/heads/main`, `GITHUB_REPOSITORY`, `CI_PLAN_SHA=<the fix's full sha>`; never a bare `git push`, never forced).
  `CI_GREEN_TRUST_RUN=<run id>` is added only when the fix's five passes came from a dispatch run rather than a push run.
  The relays check trusts push runs only, so a relay that then runs that commit also needs a line in the hand-deploy list,
  or the check reports it as not green.
  (b) Emergency only: the lead deploys a commit that is not green yet by hand in Railway, adds a line for it to the hand-deploy list
  (`<full sha>`, the environment, the date, the reason: the repository variable `CI_RELAY_HAND_DEPLOYS` and
  `~/.config/talos-ci/relay-hand-deploys.txt`; format in `scripts/relay-hand-deploys.example.txt`), and says so in the landing note.
  That line is what keeps the relays check quiet; there is no script that bypasses `green`. Deploy by hand through the service's GitHub
  source (deploy that commit from the service in Railway), never with `railway up`: an upload by the CLI probably creates no GitHub
  deployment, so the check cannot see it.
- **Deploys only for relay changes.** The service's watch paths (the list under "Dashboard settings") name what the image
  is built from (the relay, the web app, `packages/`, the workspace manifests and lockfile); a push touching nothing there
  does not redeploy. `apps/relay/test/deploy-watch.test.ts` fails if the Dockerfile copies something that list does not
  cover.
- **Daily backups** of the volume: switch them on in the volume's **Backups** tab. They hold the passkey registration, the
  device list and the integration connections. Messages, files and connection secrets in them can't be read without `DATA_KEY`,
  which you must keep separately. Page titles, device names, thread ids and the agent's one-line summaries of Inbox items can.
- **Domain.** Use the generated `*.up.railway.app` address. **Moving to a custom domain later voids every passkey and
  every enrolled device**: set `PUBLIC_ORIGIN` and `RP_ID` to the new host, redeploy, then enroll each device again and
  revoke the old ones (see decision [0001](decisions/0001-domain-and-rp-id.md)).
- **Variables.** `.env.example` lists every variable the relay reads, with its default and a one-line explanation. The
  relay validates them at start and names the ones that are wrong.
- **Order of operations.** Create the project and volume, set the variables except `BRIDGE_PUBKEY`, deploy, run
  `talos-app init` on the Mac, set `BRIDGE_PUBKEY`, redeploy, run `talos-app enroll`, add the phone.
- **Update order.** Deploy the relay before updating the Mac. A new Mac behind an old relay refuses the old app's unsigned `media.fetch`, and the old relay turns each refusal into a row in the default thread.
- **Rollback.** Redeploy the previous build in Railway. To stay on it, also run `talos-app relay auto off`: otherwise Talos moves the relay to the next new release by itself. The database only gains columns, so older code mostly still runs. One exception: inbox and webhook events are stored sealed from the release that encrypts them (`hooks_events.event_enc`). Rolling back to the release just before that one is safe, because it already reads sealed rows. Rolling back to a build older than that cannot read them: the inbox fails to load and webhook delivery stops until you redeploy a newer build.
- **Cost.** Railway's Hobby plan costs $5 a month and includes $5 of usage. The relay uses roughly $1.50 to $3.25 of it (memory,
  a little CPU, up to 5 GB of volume); your other projects share the rest, so check the usage page. The free trial ends after 30
  days or $5 of use, and then the relay stops. The free plan puts it to sleep, so the phone loses the Mac.
- **Building the image yourself.** From the repository root: `docker build -f apps/relay/Dockerfile -t talos-relay .`. The
  container runs as a non-root user, listens on `PORT` (default 8080) and expects the volume at `/data`.

## Dashboard settings

Set these on the relay service in the Railway dashboard (Settings). Services are configured in the Railway dashboard:
nothing in the repository sets them.

| Setting (dashboard)         | Value                                           |
| --------------------------- | ----------------------------------------------- |
| Build, Builder              | Dockerfile                                      |
| Build, Dockerfile path      | `apps/relay/Dockerfile` (or the variable below) |
| Build, Watch paths          | the list below, one per line                    |
| Deploy, Replicas            | 1                                               |
| Deploy, Healthcheck path    | `/healthz`                                      |
| Deploy, Healthcheck timeout | 60 seconds                                      |
| Deploy, Restart policy      | On failure, at most 10 retries                  |
| Deploy, Serverless (sleep)  | Off                                             |
| Volume                      | mounted at `/data` (see above)                  |

The Dockerfile path can also be given as the service variable `RAILWAY_DOCKERFILE_PATH=apps/relay/Dockerfile`, which a
command-line deploy (`railway up`) needs.

Watch paths (`apps/relay/test/deploy-watch.test.ts` reads this block and checks it against the Dockerfile's `COPY` lines):

```watch-paths
/apps/relay/**
/apps/web/**
/packages/**
/package.json
/pnpm-lock.yaml
/pnpm-workspace.yaml
/tsconfig.base.json
/apps/bridge/package.json
/e2e/package.json
/scripts/version.mjs
/THIRD_PARTY_NOTICES.md
/.dockerignore
```

Railway's Config as Code (`railway.json`) is deprecated, with a hard cutoff on 2027-01-01
([Railway: Config as Code](https://docs.railway.com/reference/config-as-code)); this repository no longer ships one. Moving
these settings into Railway's Infrastructure as Code file (`.railway/railway.ts`) is a later roadmap item.
