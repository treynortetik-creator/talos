# Deploying Nyx on Railway

> This code is edited only in the Talos repository's `apps/nyx`. The Nyx repository is a mirror published by `scripts/nyx-mirror.sh`, so don't edit it there.

Copy the [private operations template](docs/private-ops.example.md) into private operator storage. Fill in the deployment IDs, DNS records, upstream addresses and verified proxy ranges there. Store credentials in the service secret store. The service names below are roles you can assign in your environment.

**Three rules that run through the whole document.**

1. **The admin login.** Every variable that holds the database's admin login (`NYX_ADMIN_URL`, `NYX_RESTORE_ADMIN_URL`, `PROOF_SOURCE_ADMIN_URL`, `PROOF_RESTORED_ADMIN_URL`) is set only for the run that needs it: add it, deploy, read the log, **delete it again**. At rest only the database service itself holds the admin password (as its own `POSTGRES_PASSWORD`). `core` uses the `nyx_app` login; the nightly backup uses the read-only `nyx_backup` login.
2. **No service deploys before its variables are set.** A Railway service starts building as soon as a repository is connected to it. So services are created **empty** and given their dashboard settings (section 1) and variables first; the repository is connected to each one only at its own step. **Turn off automatic deploys on each service (Settings, Deploy: automatic deploys off, or "wait for CI") right after connecting it**, before the next step; update later by the procedure in section 4.
3. **After any variable change or deploy, check that the NEW deployment is the active one** (green, with the log of the new start). A deployment that fails its healthcheck leaves the previous one serving, with the old settings.

## Publishing

After a landing that touches `apps/nyx`, run `scripts/nyx-mirror.sh push` in the Talos repository. This script is the only way to publish Nyx. It fetches `origin main` first (give `--no-fetch` to work offline; a failed fetch stops the run, so a stale split is never judged), publishes a split of `apps/nyx` to the mirror and refuses anything but a fast-forward. An unreachable mirror is an error, never an empty mirror. Make a core deploy from the mirror only when `scripts/nyx-mirror.sh check` says `in-sync`.

The script pushes from a throwaway scratch repository, not from the Talos checkout. Talos's pre-push hook gates every push from the checkout and would read the split's paths as Talos paths. The content is already gated by landing on Talos `main`, so the scratch repository has no hooks and the checkout's hook settings stay as they are. Four guards, each a refusal:

1. The commit that is split must be on `origin/main`, never a working tree or a side branch.
2. The split's tree must equal `apps/nyx` at that commit.
3. Pushes are fast-forward only. The one-time history switch is `cutover --expect <full sha> --ok`, which also needs equal trees and pushes with a lease on that sha.
4. The mirror URL (`NYX_MIRROR_URL` or `git config talos.nyxMirror`) must end in `nyx` or `nyx.git`, must not be the Talos origin URL and must not resolve to the Talos repository itself.

Before any network step the script also refuses a git `url.<base>.insteadOf` or `pushInsteadOf` rule that covers the mirror URL (it would send the push to a repository the guards did not check), and it turns a relative local mirror path into an absolute one once and uses that string everywhere.

## 1. What gets deployed

Six services and one database to start with, and two more model services when meaning search is switched on (step 10), all in one Railway project environment so they can reach each other privately.

| Service | What it is | Public? | Image |
|---|---|---|---|
| `edge` | Caddy: the only door. Sends the exact public paths to `core` and everything else to `web`. | **Yes** (the one public domain) | `edge/Dockerfile` |
| `web` | The web app (SvelteKit). Built for one public address. | No | `railway/web.Dockerfile` |
| `core` | The Nyx server: MCP, sign-in, the API. Runs as the `nyx_app` database login. | No | `Dockerfile` |
| `embed` | Meaning search: turns text into vectors (Hugging Face text-embeddings-inference, TEI, CPU only). Step 5, deployed at step 10. | No | `railway/embed.Dockerfile` |
| `rerank` | Meaning search: re-orders a short list of candidate pages for a question (TEI, CPU only). Step 5, deployed at step 10. | No | `railway/rerank.Dockerfile` |
| `db` | Postgres 16 with pgvector: the tested pinned image (step 3), or Railway's pgvector template. | No | see step 3 |
| `migrate` | One-off: creates the database roles (`nyx_owner`, `nyx_app`, `nyx_backup`), applies migrations, checks them. | No | `Dockerfile` (same image as `core`) |
| `admin` | One-off admin commands (add a person, make a password link, compare a restored database). | No | `Dockerfile` (same image) |
| `backup` | Nightly cron job: encrypted `pg_dump` to a volume (and optionally to a bucket), as the read-only `nyx_backup` login. | No | `railway/backup.Dockerfile` |

Service names are labels used in this document; the private address of a service is `<private hostname>:<port>` (Railway docs: Networking, Private Networking).

Ports: `edge` 8080, `web` 3000, `core` 3939, `embed` 8080, `rerank` 8080, `db` 5432. Railway sends its healthcheck to the port in the service's `PORT` variable (Railway docs: Deployments, Healthchecks), so set `PORT` explicitly on every service as listed below.

**Services are configured in the Railway dashboard.** The repository has no Railway settings file. A new Railway service cannot read one ("config as code" is deprecated, with a hard cutoff on 2027-01-01: [Railway: Config as Code](https://docs.railway.com/reference/config-as-code)), so set every value below by hand in each service's Settings when you create it: builder **Dockerfile**, then the Dockerfile path, start command, healthcheck path and timeout, restart policy with its retries and, for `backup`, the cron schedule. Without the Dockerfile path the build does not find the image. Moving these settings into Railway's Infrastructure as Code file (`.railway/railway.ts`) is a later roadmap item. The tests read this table (`test/railway-settings.ts`), so keep it the one place these values live.

| Service | Dockerfile path | Start command | Healthcheck path | Healthcheck timeout | Restart policy | Max retries | Cron (UTC) |
|---|---|---|---|---|---|---|---|
| `edge` | `edge/Dockerfile` | `caddy-nonroot run --config /etc/caddy/Caddyfile --adapter caddyfile` | `/healthz` | 60 | on failure | 5 | |
| `web` | `railway/web.Dockerfile` | `node web-start.mjs` | `/healthz` | 60 | on failure | 5 | |
| `core` | `Dockerfile` | `node src/server.ts` | `/healthz/live` | 60 | on failure | 5 | |
| `embed` | `railway/embed.Dockerfile` | `/app/entrypoint.sh text-embeddings-router --json-output` | `/health` | 120 | on failure | 5 | |
| `rerank` | `railway/rerank.Dockerfile` | `/app/entrypoint.sh text-embeddings-router --json-output` | `/health` | 120 | on failure | 5 | |
| `migrate` | `Dockerfile` | `node src/migrate-cli.ts` | | | never | | |
| `admin` | `Dockerfile` | `node src/admin-cli.ts` | | | never | | |
| `backup` | `railway/backup.Dockerfile` | `/app/railway/backup/entrypoint.sh node /app/railway/backup/backup.mjs` | | | never | | `17 3 * * *` |

Timeouts are in seconds. An empty healthcheck cell means no healthcheck.

**`core`'s healthcheck is `/healthz/live`, not `/healthz`.** It answers 200 only when the build has every feature live Nyx depends on (`src/live-features.ts`: Claude's claude.com sign-in callback, and several relays in `NYX_RELAY_CALLBACK` separated by commas), and 503 naming the missing one otherwise. A core built from an older commit has no such path and answers 404, so its deploy fails the healthcheck and Railway keeps serving the running core: a deploy that would cut off Claude's claude.com sign-in or a relay is refused. **Order when moving a running core to this path:** every source the core is deployed from (this repository's `apps/nyx` and the Nyx repository itself) must have `/healthz/live` first, or a good deploy from the one without it is refused. Then deploy a core that has it, check `GET /healthz/live` on it answers 200 from inside the platform's network, and only then change the healthcheck path in the service's Settings. Changed first, the redeploy the change starts fails its healthcheck and is refused, and the old core keeps serving with the old settings (rule 3). `admin`'s start command is changed per run (see step 9) and put back to this one after.

Set the build context to `apps/nyx`. The Dockerfile paths in the table are relative to that directory.

**The start commands of `embed`, `rerank` and `backup` begin with the image's entrypoint, on purpose.** Railway's start command replaces the image's `ENTRYPOINT`, so the entrypoint has to be written into the start command. For `embed` and `rerank` it refuses to run as root, refuses a `NYX_MODEL_KEY` shorter than 32 bytes, hands that key to TEI as its API key, and sets the port and the listen address; without it TEI would start with no key, open to anything on the private network. The `backup` image starts as root only so its entrypoint can make a volume writable, and it then drops to an unprivileged user; without the entrypoint it would run as root, so it refuses to start as root and says so. Never remove the entrypoint from these commands (the drill's restore command has it too).

## 2. What to have before you start

1. **A Railway project and environment**, and the right to create services, variables, volumes and a public domain.
2. **The list of allowed Google addresses** (comma separated). It must not be empty (see the checklist).
3. **Generate the secrets** (on any machine with Node; paste the output straight into Railway, never into a file or a chat):
   - `NYX_JWT_KEYS`: `k1:` followed by 32 or more random bytes as base64url. `node -e "console.log('k1:'+require('crypto').randomBytes(32).toString('base64url'))"`. To rotate later, put a new key first (`k2:<new>,k1:<old>`): the first key signs, all keys verify.
   - `NYX_COOKIE_KEY`: 32 or more random bytes as base64url. `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`
   - `NYX_EDGE_KEY`: 32 or more characters. Same value on `core` and `edge`.
   - `NYX_MODEL_KEY`: 32 or more characters, **only letters, digits and `. _ ~ + / = -`** (for example `openssl rand -hex 32`); the services and `core` refuse anything else (a quote, a backslash or a space would be printed in TEI's log in a form that cannot be hidden). Same value on `embed`, `rerank` and `core`. TEI's API key is set from it.
   - `NYX_DRAFT_SECRET`: 32 or more random bytes, for the web app. `openssl rand -base64 48`. It keys the editor's on-device drafts. Set it before the web version that reads it (it is harmless before that): when it is unset the web app still starts, but makes a new random key at every start, so unsaved drafts stop matching after a restart (and across instances). **Set it once and keep it across every redeploy.** Rotate it only knowing that open drafts are lost.
   - `NYX_BACKUP_KEY`: 32 or more bytes. **Store a copy outside Railway** (a password manager): without it no backup can be read.
   - `NYX_APP_PASSWORD`: a long random password for the `nyx_app` database login.
   - `NYX_BACKUP_DB_PASSWORD`: a long random password (16 or more characters) for the read-only `nyx_backup` database login.
   - `POSTGRES_PASSWORD`: the database admin password.

## 3. Order of steps (the first deploy)

Do them in this order. Each step ends with checks; do not go on until they pass. Services are created empty (rule 2) and the repository is connected to a service at its own step.

### Step 1. The public domain first
Create the services `edge`, `web`, `core`, `migrate`, `admin`, `backup`, all **empty** (no repository yet; `embed` and `rerank` are created at step 10). On `edge` generate its public domain (target port 8080). The result is your `<PUBLIC_URL>` (https, no path). `web` is built for this exact address and cannot be moved to another one without a rebuild.

Check: the domain exists and is assigned to `edge`. (If your Railway project will not generate a domain for a service that has never deployed, connect the repository to `edge` alone, let its first build fail for lack of variables, generate the domain, then go on.)

### Step 2. The Google client
In Google's console create an OAuth web client whose authorized redirect is exactly `<PUBLIC_URL>/auth/google/callback`. Keep its client id and secret for step 6.

Check: the redirect in the console equals `<PUBLIC_URL>/auth/google/callback` character for character.

### Step 3. The database
**Default, the tested one.** Create a service `db` from the Docker image `pgvector/pgvector:pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f` (the exact image the local stack and the restore proof used). Set `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, and `PGDATA=/var/lib/postgresql/data/pgdata` (a Railway volume has a `lost+found` folder at its root, which stops the image from starting if Postgres uses the root). Add a volume mounted at `/var/lib/postgresql/data`. Give it **no** public domain and **no** TCP proxy. Its private address is `<database host>:5432` (using your service name). Its connection string for the migrate step is `postgres://<POSTGRES_USER>:<POSTGRES_PASSWORD>@<db private address>:5432/<POSTGRES_DB>`. The database service's own variables are the one place the admin password lives at rest; copy it into another service only inside an admin-login variable, for a run (rule 1).

**Alternative.** Railway's own pgvector template (Postgres 16) from its template marketplace. Railway's default Postgres template has no extensions and Railway says it does not plan to add any (Railway docs: Databases, PostgreSQL), so only the pgvector template will do. This is less tested here: its admin user's rights are not confirmed (see the end).

Checks (a SQL console or any client with the admin login):
- `select version();` says PostgreSQL 16.
- `select name from pg_available_extensions where name = 'vector';` returns a row. **If it returns nothing, stop**: this is not a pgvector database. (Nyx would still run without it, with meaning search off, but then do not set `NYX_SEMANTIC` anywhere.)

### Step 4. Migrate
On `migrate` set `NYX_APP_PASSWORD` and `NYX_BACKUP_DB_PASSWORD`. Then set **`NYX_ADMIN_URL`** (the admin login's connection string, using the **private** address of `db`). Optional `NYX_VECTOR=off` only if you deliberately want no pgvector. Connect the repository to `migrate` and deploy. It runs once and exits.

Checks:
- The deploy log says `applied: 000_roles.sql, 001_core.sql, ... 013_page_embeddings_needs_vector.sql, ... 018_page_embeddings_768_needs_vector.sql` (or `migrations up to date` on a repeat run). On a database without pgvector it says `skipped (pgvector is not available, meaning search stays off): 013_..., 018_...`.
- If the log says `migrate stopped: ... is not allowed to: ...`, the admin login lacks a right (creating roles, a role with BYPASSRLS, tables in schema `public`, or the pgvector extension). Nothing was changed. Use the database's real admin login, or have its owner grant the named right, then redeploy `migrate`. **If the host will not allow the roles, row-level security or the extension, stop and report.**
- `select rolname, rolsuper, rolbypassrls, rolcanlogin from pg_roles where rolname in ('nyx_owner','nyx_app','nyx_backup');` shows `nyx_owner` (no login, bypassrls true), `nyx_app` (login, not super, bypassrls false) and `nyx_backup` (login, not super, bypassrls true; it is a member of `pg_read_all_data` and nothing else).
- `select relname from pg_class where relnamespace = 'nyx'::regnamespace and relkind = 'r' and not (relrowsecurity and relforcerowsecurity);` returns no rows (row-level security is on and forced on every table; the migrate step also fails if not).

Then **delete `NYX_ADMIN_URL` from `migrate`** (rule 1). `NYX_APP_PASSWORD` and `NYX_BACKUP_DB_PASSWORD` stay on `migrate`: each later run sets those two logins' passwords from them.

### Step 5. The two model services, `embed` and `rerank`
**The start command of each service must begin with `/app/entrypoint.sh` (section 1's table has it; set it in each service's Settings).** TEI started without it runs with no key at all. **The first deploy skips this step**: leave `embed` and `rerank` uncreated and `NYX_SEMANTIC` unset; Nyx then answers with plain search and needs no model service at all. Do this step at step 10, when meaning search is switched on.

Both are Hugging Face text-embeddings-inference (TEI, CPU build, image pinned by digest in the Dockerfiles). On each of `embed` and `rerank`: enter its settings from section 1's table in the service's Settings (Dockerfile path, the start command with `/app/entrypoint.sh` in front, healthcheck `/health` with timeout 120, restart on failure, 5 retries), set the variables below, connect the repository and deploy. Give neither a public domain, a TCP proxy or a volume. **No volume and no `RAILWAY_RUN_UID` are needed**: the model is downloaded at build time at a pinned revision, its weights are checked against a pinned sha256, and both are baked into the image, so nothing is fetched at start. The container runs as an unprivileged user (uid 10001) and refuses to run as root.

| Variable | Value |
|---|---|
| `NYX_MODEL_KEY` | the same value on `embed`, `rerank` and `core`: 32 or more characters, only letters, digits and `. _ ~ + / = -` (the entrypoint passes it to TEI as its API key; every call except `/health`, `/metrics` and the API docs needs it as a bearer token) |
| `PORT` | `8080` |
| `NYX_MODEL_HOST` | leave unset (listens on `0.0.0.0`). **On a legacy environment (IPv6 only on the private network) set `::`** |

The two services:

| Service | Model (licence) | Revision | Vector | sha256 of `onnx/model.onnx` (the weights TEI loads) |
|---|---|---|---|---|
| `embed` | `BAAI/bge-base-en-v1.5` (MIT) | `a5beb1e3e68b9ab74eb54cfd186867f64f240e1a` | 768 numbers | `9bc579acdba21c253c62a9bf866891355a63ffa3442b52c8a37d75b2ccb91848` |
| `rerank` | `cross-encoder/ms-marco-MiniLM-L6-v2` (Apache-2.0) | `233902d25c440f23af6f7d6e94d2946bac0bee0a` | scores | `5d3e70fd0c9ff14b9b5169a51e957b7a9c74897afd0a35ce4bd318150c1d4d4a` |

TEI image: `ghcr.io/huggingface/text-embeddings-inference@sha256:2538ea1c9640d3763b15af668039d24172d063b42337b0c27796fc2be180c78d` (TEI 1.9.4, x86-64). The build needs network access to download the model once and fails, naming the problem, if the download or the hash check fails. The settings TEI itself reads (`MODEL_ID`, `REVISION`, `AUTO_TRUNCATE=true`, `MAX_BATCH_TOKENS=2048`, `MAX_CLIENT_BATCH_SIZE=32`, `HUGGINGFACE_HUB_CACHE=/models`) are fixed in the Dockerfile: leave them alone. `models/env.example` carries the same pins and `models/README.md` the licences and speeds.

**Size.** Give `embed` **1 vCPU and 1 GB** and `rerank` **2 vCPU and 512 MB**. Measured on x86-64 with the images that deploy (`models/bench.py` and the checks run for this runbook). `embed`: 816 MB resident after loading (a burst of embedding 16 pages of 300 words was seen at 1.1 GB including the file cache, so if the platform kills at the limit, give it 1.5 GB); one query embeds in 43 ms (p50, 1 CPU) or 28 ms (2 CPUs); embedding pages runs at about 1.1 pages a second on one CPU, so a first re-embed of 1,000 pages takes about 15 minutes (the job runs in the background; search stays plain for the pages not done yet). `rerank`: 208 MB resident after loading, about 430 MB after a burst; 15 candidates of 300 words take 2.3 s on 1 CPU and 1.7 s on 2, and 10 candidates of 180 words (what the core sends by default) take about 0.65 to 1.1 s at p50 and 1.1 to 1.4 s at p95 on 2 CPUs when idle (the low end with the CPU quota spread over many cores, the high end on two dedicated cores). Both start in 3 to 6 s because the model is in the image (a first start that had to download it took 146 s). **Rerank settings on `core`** (meaning search gets 2 seconds in total; the query embed has its own 1 s limit): `NYX_RERANK_TOP_K` (default 10, 2 to 25): only the top merged candidates go to the reranker, each cut at about 180 words, and the rest follow in merged order; `NYX_RERANK_BUDGET_MS` (default 1200, 50 to 2000): if the reranker is late or fails, that search is answered in the merged order without reranking. **Late reranks are expected sometimes on 2 vCPU** (p95 sits close to the 1200 ms budget); they cost nothing but the rerank for that search. The `core` log counts them, as lines `counter rerank_late=<total since start>`, and counts the others separately: `rerank_skipped` (not tried, because almost none of the 2 seconds was left) and `rerank_failed` (an error or an unusable answer). The lines hold a number only, never a query. **Measure once on Railway** after step 10: if `rerank_late` is above about 10% of searches, lower `NYX_RERANK_TOP_K` to 8 (or give `rerank` more vCPU). Image sizes (uncompressed): `embed` 1.6 GB, `rerank` 1.1 GB. TEI answers `/health`, `/metrics` and its API docs without the key (counters and sizes only, no text; `/metrics` shows request counts and total token counts): this is one reason neither service may have a public domain. TEI prints its start-up settings, API key included, at start: the entrypoint replaces the key in every log line with `[key hidden]`.

Checks:
- Each deploy log shows TEI's own lines (a JSON line that the model is `Ready` and a line that it is listening) and no line about downloading a model. Start takes a few seconds: the healthcheck waits up to 120 s.
- Each deployment becomes healthy on `/health`. (Neither service has a public domain; keep it that way.)

### Step 6. The core
On `core` set:
- `PORT=3939`, `NYX_PORT=3939`
- `NYX_HOST=0.0.0.0` (the image default). **If your environment is a legacy one (created before 2025-10-16, IPv6 only on the private network), set `NYX_HOST=::`** (Railway docs: Private Networking, How it works).
- `NYX_DATABASE_URL`: the `nyx_app` login (user `nyx_app`, the password from `NYX_APP_PASSWORD`) on the **private** address of `db`.
- `NYX_PUBLIC_URL`: `<PUBLIC_URL>` (https).
- For hosted Talos access, set `NYX_RELAY_CALLBACK` to the exact HTTPS callback on your relay, or to several separated by commas (one per relay whose Talos may connect). See “Hosted relay access” in README.md for client registration and scopes.
- `NYX_JWT_KEYS`, `NYX_COOKIE_KEY`, `NYX_EDGE_KEY`.
- `NYX_ALLOWED_EMAILS`, `NYX_GOOGLE_CLIENT_ID`, `NYX_GOOGLE_CLIENT_SECRET` (from step 2).
- Do **not** set `NYX_DEV` or `NODE_ENV` (the image is production). The development token issuer and sign-in shortcut are not in the image at all, in no layer.
- Leave meaning search off for now: no `NYX_SEMANTIC`.

Connect the repository and deploy.

Checks:
- The deployment becomes healthy (`/healthz`).
- The log shows `allow-list sweep: 0 session(s) and 0 connection(s) ended` and `nyx listening on :3939`. A log that stops with `NYX_ALLOWED_EMAILS must not be empty ...` or `NYX_JWT_KEYS, NYX_COOKIE_KEY and NYX_EDGE_KEY are required ...` names the variable to fix.
- Log lines are JSON with method, path (no query string), status and milliseconds. They never carry a cookie, a token or a query.

### Step 7. The web app
On `web` set `NYX_PUBLIC_URL=<PUBLIC_URL>` (a **build** argument as well as a runtime variable: Railway passes service variables to a Dockerfile build as arguments, and the build fails with `NYX_PUBLIC_URL is required` if it is missing), `NYX_CORE_URL=<core private address with scheme and port, port 3939>`, `HOST=0.0.0.0` (`::` in a legacy environment), `PORT=3000`, and `NYX_DRAFT_SECRET` (the value generated in section 2). The image runs the app with `BODY_SIZE_LIMIT=210M` (the import upload streams up to 200 MB through `POST /import/upload`; do not lower it). Optional screen switches: `NYX_HISTORY=on` turns the page History screens on (needs the core's version routes, migration 030; unset means off), `NYX_REVIEWS=off` turns the Reviews screens off (unset means on), and `NYX_GRAPH=off` turns the Explore screens off, the page tree and the pages-and-links view (unset means on; they need the core's `GET /api/graph`). Connect the repository and deploy.

Checks: healthy (`/healthz` is answered by a small wrapper before the app). The app refuses to start if `NYX_PUBLIC_URL` differs from the one it was built for ("build again").

### Step 8. The edge
Configure the public hostname and private core and web upstreams from the private deployment inventory. Set the edge variables listed in section 7. Use the same generated edge key on the edge and core services. Publish only the edge and verify its routing before enabling sign-in.

Checks, from any machine (replace `<PUBLIC_URL>`):
1. `GET <PUBLIC_URL>/healthz` is 200 `{"ok":true,"edge":{"upload_max":209715200,"routes_hash":"<64 hex>"}}` (the edge answers it itself and says what it lets through). `routes_hash` is one sha256 over the `edge/Caddyfile` and then the `edge/routes.caddy` the image was built from (`edge/Dockerfile` works it out at build time; `Caddyfile.dev` is not covered, it is not in the image); it equals `EDGE_ROUTES_HASH` in `src/edge.ts` and the core's own `/healthz` `routes_hash` for the same commit. Every byte of the two files counts: an edit that changes only a comment changes the hash too, so redeploy `edge` after any edit to either file. If the hash file is missing (an edge not built from `edge/Dockerfile`), `/healthz` is still 200, with `"routes_hash":""`: the platform's healthcheck stays green and only `deploy-check` (step 10) catches it. `NYX_EDGE_ROUTES_HASH_FILE` points the edge at another hash file; it is for tests and local runs only and is never set in production.
2. `GET <PUBLIC_URL>/.well-known/oauth-authorization-server`: JSON whose `issuer` is exactly `<PUBLIC_URL>`.
3. `POST <PUBLIC_URL>/mcp` with no token: 401 with a `WWW-Authenticate: Bearer resource_metadata=...` header.
4. `GET <PUBLIC_URL>/sign-in` is 200 (the web app's page), with `Strict-Transport-Security` set once.
5. `GET <PUBLIC_URL>/auth/dev?user=x` and `/dev/token?user=x`: no session cookie and no token in the answer (the paths are not served).
6. `GET <PUBLIC_URL>/api/me` is not a core answer (the edge never forwards `/api/*`).
7. Neither `core`, `web`, `embed`, `rerank` nor `db` has a public domain or a TCP proxy. Opening their private addresses from outside fails.
8. `POST <PUBLIC_URL>/upload/import/aaaaaaaaaaaaaaaaaaaaaaaaaaaa` is 403 `bad_token` (the core answered: the one-time import upload address is the only upload path, takes bodies up to 200 MB, and is not in the edge's logs).
9. Body caps at the edge: 1 MB everywhere, 4 KB on the two password posts, and 200 MB on exactly two paths: `POST /upload/import/<token>` (to the core) and `POST /import/upload` (to the web app, the browser's folder or zip upload). Both are matched on the raw request target; a different method, a query string, a trailing slash, a different case or any `%xx` spelling keeps the 1 MB cap. A body whose Content-Length is over 1 MB on any path but those two is refused (413) by the edge itself, before the core or the web app sees it.
10. `node scripts/deploy-check.ts <PUBLIC_URL>` (from a checkout of the deployed commit) prints `deploy-check: OK`. It checks that the edge's `upload_max` and `routes_hash` are what the core expects (so an edge built from any other `Caddyfile` or `routes.caddy` fails, whatever else it says; only 64 hex digits count as a hash, anything else is reported as malformed), that a 2 MB body reaches the core on its upload path and is read in full by the web app on `POST /import/upload` (sent with the public Origin and no session, so the web app reads it and answers 401), and that every other path still stops at 1 MB, both for a declared length (2 MB, sent only if the edge asks for it with `100 Continue`) and for a chunked body (one byte over 1 MB). Those two must see the edge's own 413; a connection that drops before any answer is tried once more and never counts as a 413. Run it once per deploy, never in a loop: each run spends one of the ten wrong upload tokens the core allows an address per minute (behind the platform's proxy that budget may be shared), and an eleventh is answered 429 (`too_many`), which the check accepts as the core's own answer. Any `FAIL` line names what is wrong. `FAIL edge /healthz: routes_hash is ..., this checkout expects ...` means the edge runs another `Caddyfile` or `routes.caddy` than this commit; `routes_hash is empty` or `malformed` means an edge not built from `edge/Dockerfile`; `FAIL edge /healthz: says no routes_hash (routes 2)` means an edge built before the routes hash; `FAIL edge /healthz: says no upload_max or routes_hash` means an older edge still: deploy `edge` again in each case. It is run by hand, not by Railway: Railway's only deploy hook (`preDeployCommand`) runs before the new deployment takes traffic, so it would check the edge that is being replaced.

Check that automatic deploys are off on every service (rule 2: each was turned off right after it was connected).

### Step 9. First sign-in, a second person, and Claude
1. Open `<PUBLIC_URL>/sign-in` and sign in with Google as one of the allowed addresses. The first allowed, verified sign-in creates the person.
2. **For someone without Google**, use the one-off `admin` service (no public proxy and no checkout needed):
   1. On `admin` set `NYX_ADMIN_URL` (admin login, **private** address of `db`) and `NYX_PUBLIC_URL=<PUBLIC_URL>`; set the start command to `node src/admin-cli.ts add-user <handle> "<Name>"`; connect the repository and deploy. Check the log: the person was added (no error line).
   2. Change the start command to `node src/admin-cli.ts set-password-link <handle>` and deploy again.
   3. Copy the one-time link from that deploy's log and hand it to the person directly. **The link stays in Railway's deploy log, which every member of the project can read, until it is used.** It is single use and lasts 72 hours, and a new link kills older ones. Have the person use it promptly; if in doubt, run the command again for a new link.
   4. **Delete `NYX_ADMIN_URL` from `admin`** (or delete the service), and set its start command back to `node src/admin-cli.ts`.
   The other commands (`add-team`, `add-member`, `disable-user`, `end-sessions`, `set-config`) run the same way; see `src/admin.ts`. Passwords are never seen by anyone else.
3. Connect Claude: in claude.ai add a custom connector with the address `<PUBLIC_URL>/mcp`, or `claude mcp add --transport http nyx <PUBLIC_URL>/mcp`. The browser opens the sign-in and consent pages. Approve only if you started connecting yourself just now.

Checks: a connected Claude can call `nyx_search`; the consent page names the client and the return host.

### Step 10. Meaning search (when ready)
1. Do step 5: create `embed` and `rerank`, set their variables, deploy both, and check that both are healthy.
2. On `core` set `NYX_SEMANTIC=1`, `NYX_EMBED_URL=http://<embedding host>:8080`, `NYX_RERANK_URL=http://<reranking host>:8080` (http, not https; your service names) and `NYX_MODEL_KEY` (the same value as on `embed` and `rerank`). Leave `NYX_EMBED_MODEL` and `NYX_RERANK_MODEL` unset (their defaults are the two models in step 5; set them only together with a rebuilt image that serves another model). `core` checks each service's `/info` against these ids and refuses to use a service that runs another model. Optional `NYX_SEMANTIC_MAX_DISTANCE` (a number above 0 and at most 2; default 0.55, see below; anything else stops `core` from starting) and optional `NYX_RERANK_TOP_K` (a whole number from 2 to 25; default 10) and optional `NYX_RERANK_BUDGET_MS` (a whole number from 50 to 2000; default 1200); anything else stops `core` from starting. Redeploy `core` (rule 3 applies).
3. Wait for the re-embed: the log shows `embedded N page(s)` lines (counts only) until every page is done. To see the counts, use the one-off `admin` service like step 9: set `NYX_ADMIN_URL` and `NYX_PUBLIC_URL`, set the start command to `node src/admin-cli.ts semantic-status`, deploy, read the log, **delete `NYX_ADMIN_URL`** again and set the start command back to `node src/admin-cli.ts`. It prints counts only (current pages, embedded per model id and length, pending). Until `pending` is 0, meaning search finds only the pages already done; plain search is unaffected.
4. Then check.

Checks:
- `semantic-status` shows one embedded line, `BAAI/bge-base-en-v1.5@a5beb1e3e68b, 768 numbers`, with the count of current pages, and `pending: 0`.
- A search with a word no page contains (a synonym) finds the page: the related query finds the page. (Do not expect unrelated queries to find nothing: see the next paragraph.)
- If a model service is down or slow, search answers as plain search within 2 seconds. A core that cannot find the table (database without pgvector) refuses to start with a clear message instead of failing later.
- To switch it off: remove `NYX_SEMANTIC` and redeploy `core`. Nothing else changes, and `embed` and `rerank` can be stopped or deleted.

`NYX_SEMANTIC_MAX_DISTANCE` is a cosine distance (0 is identical): a page further from the question than this is not a meaning match. The default 0.55 comes from the model owner's evaluation of this embedder on 128 real questions over 5,291 notes: the distance from a question to its closest correct page is p50 0.374, p90 0.516, p95 0.546 and at most 0.603. At 0.55 that keeps 95% of the correct pages and leaves no question with nothing to show. It does **not** keep unrelated pages out (a cosine cut-off cannot separate them cleanly on page-sized text): the reranker orders what passes, and plain search is unchanged. Lower it if too much unrelated text shows up, raise it (up to about 0.6) if paraphrases are missed.

### Step 11. Backups
1. **First line: Railway's own volume backups** for `db` (service settings, Backups tab: daily is kept 6 days, weekly 27, monthly 89; Railway docs: Volumes, Backups). Turn on at least daily and weekly. The pages do not say which plans include them: check the Backups tab on `db`.
2. **Second line: the nightly encrypted dump.** On `backup` set `NYX_BACKUP_DATABASE_URL` (the **`nyx_backup`** login with `NYX_BACKUP_DB_PASSWORD`, private address, the same database name; **not** the admin login), `NYX_BACKUP_KEY`, `NYX_BACKUP_DIR=/backups`, `NYX_BACKUP_KEEP_DAYS=14` (default 14). Add a volume mounted at `/backups`. No `RAILWAY_RUN_UID`: the image makes the volume writable at start and then runs as an unprivileged user (the entrypoint at the front of the start command does this). Cron `17 3 * * *` (UTC; set in the service's Settings, see section 1). Connect the repository.
   - Optional bucket copy (any S3-compatible bucket): set all of `NYX_BACKUP_S3_ENDPOINT`, `NYX_BACKUP_S3_BUCKET`, `NYX_BACKUP_S3_REGION`, `NYX_BACKUP_S3_ACCESS_KEY_ID`, `NYX_BACKUP_S3_SECRET_ACCESS_KEY` (and optionally `NYX_BACKUP_S3_PREFIX`). Set none of them to skip it; setting only some stops the job with a message. Give the bucket its own 14-day expiry rule: the job prunes the volume, not the bucket.
   - Files are `nyx-<UTC stamp>.dump.enc`, AES-256-GCM, owner-only, readable only with `NYX_BACKUP_KEY`. The job checks each file decrypts and is a readable archive before it counts, and prunes older than 14 days (and unfinished files older than a day) only after a successful run.

Checks: trigger the job once by hand. Its log shows `written` (file name, bytes, entries) and `pruned`. Do the restore drill below within the first week, and after any change to the database.

### Step 12. The restore drill (do it once before relying on backups)
Restore only ever goes into a **fresh** database; it refuses an existing one, a file that does not decrypt, and a wrong app password, before creating anything. A restore that fails part-way drops the database it made.

1. **Make a fresh target.** Best: a **separate** Postgres service (the same image as step 3), so the drill cannot touch the live server. Roles live per server, not per database: if you restore onto the live server, `NYX_APP_PASSWORD` must be the live `nyx_app` password (the tool checks it and refuses otherwise; it never changes the password of a role that exists).
2. **Run the restore on the `backup` service** (it holds the volume with the files). Add to `backup`: `NYX_RESTORE_ADMIN_URL` (the target server's admin login **with the new database's name at the end**), `NYX_RESTORE_FILE=/backups/<file name>`, `NYX_APP_PASSWORD` (the live one, or a new one for a new server). Change its start command to `/app/railway/backup/entrypoint.sh node /app/railway/backup/restore.mjs` (keep the entrypoint in front) and deploy. The log says `restored` with a table count. On a server with no Nyx roles it creates them and sets the password.
3. **Put the backup service back. Do this before the next night.** Set its start command back to `/app/railway/backup/entrypoint.sh node /app/railway/backup/backup.mjs`; **delete** `NYX_RESTORE_ADMIN_URL`, `NYX_RESTORE_FILE` and `NYX_APP_PASSWORD` from `backup`; trigger the job once and check its log says `written`. (As a guard, the nightly job refuses to run while any restore setting is still there, and says so: a failed nightly run after a drill means this step was skipped.)
4. Run the `migrate` step against the restored database (add `NYX_ADMIN_URL` pointing at it for the run, then delete it): the log must say `migrations up to date`.
5. **Compare** with the `admin` service: set `PROOF_SOURCE_ADMIN_URL` (live database, admin login, private address), `PROOF_RESTORED_ADMIN_URL` (the restored one) and `PROOF_APP_PASSWORD` (that server's `nyx_app` password); set the start command to `node src/admin-cli.ts restore-proof` and deploy. The log lists `PASS` lines (same row counts per table, same pages by place and status, the roles and forced row-level security, what each person sees, embeddings only through visible pages, `nyx_app` cannot become the owner, delete audit rows or pages) and ends `RESTORE PROOF: PASSED`. Then **delete the three variables** and set the start command back to `node src/admin-cli.ts`.

To fail over to the restored database: point `NYX_DATABASE_URL` on `core` at it and redeploy `core`. Sessions and Claude connections come back with the data; people who signed in after the backup must sign in again.

## 4. Updating (every later deploy)

With automatic deploys off (rule 2), a new version goes out like this, in this order. The order matters: `migrate` must finish before `core` starts, because a new `core` may expect a table a new migration makes.

1. **Migrate first.** On `migrate` add `NYX_ADMIN_URL` (admin login, private address of `db`). Deploy `migrate` from the new commit. Read its log: `applied: ...` or `migrations up to date`, and no `migrate stopped` line.
2. **Delete `NYX_ADMIN_URL` from `migrate`** (rule 1).
3. Deploy `embed` and `rerank` (if they exist and changed), then `core`, then `web`, then `edge`, and finally `backup` and `admin` from the new commit too (they run nothing until their next run, but would otherwise keep old code for good). After each: healthy, and the new deployment is the active one (rule 3). `web` is built for the public address: if `NYX_PUBLIC_URL` ever changes, `web` must be rebuilt, and so must the Google client's redirect.
4. **After every edge or core deploy, run `node scripts/deploy-check.ts <PUBLIC_URL>`** (exit 0, `deploy-check: OK`). Then run the other edge checks of step 8 again, and sign in once.
5. A migration that went wrong changes nothing (each runs in one transaction); fix and repeat step 1. See section 6 for rolling back.

Changing only a variable: change it, redeploy that service, check rule 3. Changing `NYX_APP_PASSWORD` or `NYX_BACKUP_DB_PASSWORD`: change it on `migrate`, do steps 1 and 2 (it sets the login's password), then change it where it is used (`core`, `backup`) and redeploy those.

## 5. Client addresses (`NYX_CLIENT_IP_FROM`, `NYX_TRUSTED_PROXIES`)

The sign-in slow-down and the wrong-upload-token limit are kept per client address. The core believes an address only from the edge (`Nyx-Client-IP`, with the matching `Nyx-Edge-Key`); the edge decides what that address is.

**On Railway, set `NYX_CLIENT_IP_FROM=x-real-ip` on the `edge` service.** The edge then tells the core the `X-Real-IP` value (when it is address-shaped: only hex digits, dots and colons, up to 45 characters, and the core caps it again; anything else falls back to the connecting peer, which is Railway's proxy). Only Railway's edge is trusted to have set it. The per-address limits (sign-in, set-password and check-link, and wrong upload tokens) are only meaningful with this switch on: with it off, every request behind Railway comes from the proxy's address or a few of them, so the limits fall back to one shared bucket (no worse than before, but no per-client protection). **Set it when you deploy this change.** Leave `NYX_TRUSTED_PROXIES` unset: Railway publishes no proxy range, and that variable keeps its own meaning (CIDRs whose `X-Forwarded-For` may be believed) for hosts that do publish one.

Why it is safe, with the evidence:
- Railway's public networking specs page (https://docs.railway.com/networking/public-networking/specs-and-limits) names `X-Real-IP` as the header for the client's remote address. It does not say whether a visitor's own copy can survive.
- So it was probed on 2026-12-11 (16:33), through Railway's public edge, with a service that echoed its request headers. The request carried `X-Real-IP: 1.2.3.4` and `X-Forwarded-For: 1.2.3.4`. Result 1: the service received `x-real-ip` as the real client address; the spoofed value was gone. Result 2: it received `x-forwarded-for` as "<real client>, <edge hop>", with no `1.2.3.4` anywhere. So Railway's edge overwrites `X-Real-IP` and replaces a visitor's `X-Forwarded-For`.
- Caveat: traffic over `*.railway.internal` does not pass Railway's edge, so nothing there is overwritten and any service in the environment could send its own `X-Real-IP`. The `edge` service must therefore have no ingress except its public domain (no TCP proxy, no private-network callers), and only that public domain is trusted. Do not set the switch on any service that can be reached another way.
- The edge strips every visitor `X-Real-IP`, `X-Forwarded-*` and `Nyx-*` header before proxying, so a visitor-sent `Nyx-Client-IP` is never believed.

With the switch unset the edge behaves as before (the peer address, or the `X-Forwarded-For` entry `NYX_TRUSTED_PROXIES` vouches for). Without a trusted address the core puts every request in one "unknown" bucket, which is no looser than the old single sign-in window.

After any change, verify that a client-supplied `X-Real-IP`, `X-Forwarded-For` or `Nyx-Client-IP` cannot set the address the core sees (`test/edge.test.ts` does this against the real Caddy config).

## 6. Rollback

- **A bad deploy of `core`, `web`, `edge`, `embed` or `rerank`:** in that service's Deployments list, roll back to the previous successful deployment. Images are independent; migrations 013 and 018 only add and reshape the embeddings table (and two functions), so an older `core` runs fine on the newer database (with meaning search off: the old `core` expects the old model).
- **Meaning search misbehaving:** remove `NYX_SEMANTIC` from `core` and redeploy `core`. Plain search is exactly as before.
- **A bad migration:** migrations only move forward and each runs in one transaction, so a failed one changes nothing. Fix and redeploy `migrate` (section 4, step 1). To undo an applied migration, restore (step 12) from the last good backup into a fresh database and point `core` at it.
- **Wrong or leaked secret:** change the variable and redeploy the services that hold it. `NYX_JWT_KEYS`: add a new first key and keep the old for 15 minutes (access token life), then drop it. `NYX_COOKIE_KEY` and `NYX_EDGE_KEY`: change on all services that hold them together. `NYX_APP_PASSWORD`: see the end of section 4.
- **Lost or damaged database:** Railway's volume backup first (Backups tab, Restore, then Deploy); if that is not available, the encrypted dump (step 12).
- **Emergency stop of Google sign-in:** remove `NYX_GOOGLE_CLIENT_ID` and `NYX_GOOGLE_CLIENT_SECRET` from `core` and redeploy `core`. **Never empty `NYX_ALLOWED_EMAILS` to do this**: a production core with Google configured and an empty list refuses to start, the redeploy then fails its healthcheck, and Railway keeps serving the previous deployment with the old list, so Google sign-in would stay on. Check the new deployment is the active one (rule 3).
- **Ending one person's access at once:** `disable-user <handle>` through the `admin` service (step 9): it ends their sessions and Claude connections.

## 7. Variables, by name

Secrets are marked (S). Set secrets only as Railway variables. Variables marked (run) exist only for the run that needs them (rule 1).

| Service | Variables |
|---|---|
| `db` | `POSTGRES_USER`, `POSTGRES_PASSWORD` (S), `POSTGRES_DB`, `PGDATA` |
| `migrate` | `NYX_APP_PASSWORD` (S), `NYX_BACKUP_DB_PASSWORD` (S), `NYX_ADMIN_URL` (S, run), optional `NYX_VECTOR` |
| `admin` | `NYX_PUBLIC_URL`, `NYX_ADMIN_URL` (S, run); restore comparison: `PROOF_SOURCE_ADMIN_URL` (S, run), `PROOF_RESTORED_ADMIN_URL` (S, run), `PROOF_APP_PASSWORD` (S, run) |
| `core` | `PORT`, `NYX_PORT`, `NYX_HOST`, `NYX_DATABASE_URL` (S), `NYX_PUBLIC_URL`, `NYX_JWT_KEYS` (S), `NYX_COOKIE_KEY` (S), `NYX_EDGE_KEY` (S), `NYX_ALLOWED_EMAILS`, `NYX_GOOGLE_CLIENT_ID`, `NYX_GOOGLE_CLIENT_SECRET` (S), optional `NYX_IMPORT_DIR` (where an upload is staged until it is committed, cancelled or 24 hours old; default `data/imports` in the image, owned by the node user, mode 700, at most 2 GB of staged files at once; needs room for a few hundred MB per open import, and is emptied by the core itself at start and every hour); meaning search: `NYX_SEMANTIC`, `NYX_EMBED_URL`, `NYX_RERANK_URL`, `NYX_MODEL_KEY` (S), optional `NYX_SEMANTIC_MAX_DISTANCE`, optional `NYX_RERANK_TOP_K`, optional `NYX_RERANK_BUDGET_MS`; leave unset: `NYX_EMBED_MODEL`, `NYX_RERANK_MODEL`. Never: `NYX_DEV`, `NYX_DEV_KEY`, `NYX_GOOGLE_DISCOVERY_URL`, `NODE_ENV` |
| `web` | `NYX_PUBLIC_URL` (also a build argument), `NYX_CORE_URL`, `HOST`, `PORT`, `NYX_DRAFT_SECRET` (S): web server: optional for the app to start, required in production for drafts to survive restarts (and to match across instances); 32+ random bytes; rotate it only knowing that open drafts are lost; `NYX_HISTORY` (`on` shows the History screens, unset is off); `NYX_REVIEWS` (`off` hides the Reviews screens, unset is on); `NYX_GRAPH` (`off` hides the Explore screens, unset is on) |
| `edge` | `PORT`, `NYX_CORE_ADDR`, `NYX_WEB_ADDR`, `NYX_PUBLIC_HOST`, `NYX_EDGE_KEY` (S); `NYX_CLIENT_IP_FROM=x-real-ip` (section 5); leave unset: `NYX_TRUSTED_PROXIES`, `NYX_EDGE_LOG`, `NYX_EDGE_ERR_LOG`. Never: `NYX_EDGE_ROUTES_HASH_FILE` (tests only) |
| `embed`, `rerank` | `NYX_MODEL_KEY` (S), `PORT` (8080), on a legacy IPv6-only environment `NYX_MODEL_HOST=::`; everything else is fixed in the image (step 5) |
| `backup` | `NYX_BACKUP_DATABASE_URL` (S, the `nyx_backup` login), `NYX_BACKUP_KEY` (S), `NYX_BACKUP_DIR`, `NYX_BACKUP_KEEP_DAYS`, optional `NYX_BACKUP_S3_ENDPOINT`, `NYX_BACKUP_S3_BUCKET`, `NYX_BACKUP_S3_REGION`, `NYX_BACKUP_S3_ACCESS_KEY_ID` (S), `NYX_BACKUP_S3_SECRET_ACCESS_KEY` (S), `NYX_BACKUP_S3_PREFIX`; restore drill only (run): `NYX_RESTORE_ADMIN_URL` (S), `NYX_RESTORE_FILE`, `NYX_APP_PASSWORD` (S) |

Values that must agree: `NYX_PUBLIC_URL` on `core`, `web` and `admin` (and the domain on `edge`, and the Google client's redirect); `NYX_EDGE_KEY` on `core` and `edge`; `NYX_MODEL_KEY` on `core`, `embed` and `rerank`; `NYX_APP_PASSWORD` on `migrate` and inside `NYX_DATABASE_URL`; `NYX_BACKUP_DB_PASSWORD` on `migrate` and inside `NYX_BACKUP_DATABASE_URL`.

## 8. Deploy checklist

Tick every line before telling anyone it is live.

- [ ] **NYX_ALLOWED_EMAILS must not be empty, or Google-only people are signed out.** (A production `core` also refuses to start if Google is configured and the list is empty.)
- [ ] The database is the pinned pgvector image (or the pgvector template); `migrate` log shows `013_page_embeddings_needs_vector.sql` and `018_page_embeddings_768_needs_vector.sql` applied (or the skip lines, with meaning search then left off).
- [ ] No admin-login variable is left on any service: `NYX_ADMIN_URL` is gone from `migrate` and `admin`, and `NYX_RESTORE_ADMIN_URL` / `PROOF_*_ADMIN_URL` are gone from `backup` and `admin`. `core` uses the `nyx_app` login; `backup` uses the read-only `nyx_backup` login.
- [ ] `NYX_PUBLIC_URL` is the https address, identical on `core` and `web`; `web` was built with it; the Google client's redirect is `<PUBLIC_URL>/auth/google/callback`.
- [ ] `NYX_DEV` and `NODE_ENV` are not set on `core`.
- [ ] Only `edge` has a public domain. `core`, `web`, `embed`, `rerank`, `db`, `backup`, `admin` have none, and Postgres has no public TCP proxy.
- [ ] `NYX_DRAFT_SECRET` is set on `web` (32 or more random bytes) and **survives redeploys**: it must never be rotated casually, because every open on-device draft is lost when it changes.
- [ ] `NYX_EDGE_KEY` and `NYX_MODEL_KEY` are 32 or more characters and match where they must; `NYX_JWT_KEYS`, `NYX_COOKIE_KEY` are set.
- [ ] Every healthcheck is green; the edge checks in step 8 pass, `node scripts/deploy-check.ts <PUBLIC_URL>` included; each service's active deployment is the new one.
- [ ] Automatic deploys are off on every service (updates follow section 4: migrate first).
- [ ] A Google sign-in works for an allowed address and is refused for another.
- [ ] Backups: Railway volume backups on, the nightly job ran once and wrote a file, `NYX_BACKUP_KEY` is stored outside Railway, the restore drill passed, and `backup` is back on its nightly start command with no restore variable.
- [ ] `NYX_TRUSTED_PROXIES` left unset (no range is published); `NYX_CLIENT_IP_FROM=x-real-ip` set on `edge`, and `edge` has no ingress but its public domain (section 5).
- [ ] No secret, address or name was written to a file, a log or a chat. (A password link in a deploy log is a secret until it is used.)

## 9. Run the stack locally (the same images)

Needs Docker with compose, and Node 26 for the driver script. From a repository checkout:

```
docker compose -f docker-compose.railway.yml -f docker-compose.railway.local.yml up -d --build
npm install
node scripts/stack-e2e.ts          # a password person (link made by the one-off admin service) and a stand-in Google person sign in, connect Claude, run nyx_search with meaning search ON
docker compose -f docker-compose.railway.yml -f docker-compose.railway.local.yml down -v
```

The stack publishes only the edge, on a loopback port (see the compose file). Its private network has no route out. The local override adds a loopback port for the database and a stand-in for Google. The one difference from a deploy is `NODE_ENV=development` on `core` (plain http on loopback and the stand-in Google need it; a production core wants https and the real Google). The dev shortcuts are not in the images either way.

The one-off services run the same way: `docker compose -f docker-compose.railway.yml --profile admin run --rm admin set-password-link <handle>` and `docker compose -f docker-compose.railway.yml --profile backup run --rm backup`.

## 10. Not confirmed without Railway itself

- That a service that has never deployed can be given a public domain (step 1 has a fallback), and that a repository can be connected to an existing empty service one service at a time.
- That a cron service can mount a volume and reach `db` over the private network (Railway's cron and volume pages are silent on both). If not: set the `NYX_BACKUP_S3_*` group and point `NYX_BACKUP_DIR` at `/tmp`, or run the job from the `backup` image anywhere that can reach the database.
- That a Docker-image service on Railway starts the pinned pgvector image with `PGDATA` under the volume as described in step 3 (the same image ran in the local stack). If you use the pgvector template instead, its admin login must be allowed to create roles, a BYPASSRLS role and the extension; the `migrate` step checks this first and stops with a message that names what is missing.
- That a restart policy of "never" lets a one-off service (`migrate`, `admin`) stay finished after it exits.
- That Railway's own volume backups cover the database volume on your plan.
- Railway's healthcheck requests arrive under a host name of Railway's own (its Healthchecks page says so); `core`, `edge` and the `web` wrapper answer `/healthz` (and `embed` and `rerank` answer `/health`) for any host name, but this was only tried with ordinary host names.
- The S3 upload is written to the S3 signing rules and tested against a local server only; try it once against the real bucket (the first run's log says `uploaded to bucket` or `bucket upload failed (HTTP <code>)`).
- How fast `rerank` is on Railway's vCPUs: measured here, p95 for 10 candidates of 180 words is 1.1 to 1.4 s depending on the CPU layout, against a 1200 ms budget. Read `rerank_late` after the first day (step 5).
- That Railway's build can download the model for `embed` and `rerank` (the build needs outbound network and about 1.6 GB of image space) and that the service's memory and CPU can be set as step 5 sizes them. Locally both images build, start with no network at all, and answer with the real models.
- Railway's proxy address range (section 5).
- Real Google sign-in and the claude.ai connector (only the protocol, with a stand-in Google, was run here).
