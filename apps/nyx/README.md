# Nyx

> This code is edited only in the Talos repository's `apps/nyx`. The Nyx repository is a mirror published by `scripts/nyx-mirror.sh`, so don't edit it there.

Nyx is a small shared-memory service for people and their AI assistants. It stores short pages of knowledge in three places:

- **mine**: private to one person,
- **team**: shared with the members of a team,
- **company**: readable by everyone,

and exposes them to any MCP client (Claude Code, the MCP Inspector, and so on). Who may see or change what is
enforced by Postgres row-level security, not only by application code. Team and company pages change only through reviewed
proposals, and every shared read, write and decision is logged.

## Run it locally

Requirements: Docker with compose, Node 26 (the LTS) and npm.

```
docker compose up -d db           # Postgres 16 on 127.0.0.1:55432
npm install
npm run seed                      # migrates, then 3 users, team "Atlas", the company space, ~22 pages, 1 proposal, 1 expired page, 1 brief
NYX_DEV=1 NYX_DATABASE_URL=postgres://nyx_app:nyx_app_dev_only@127.0.0.1:55432/nyx npm start    # 127.0.0.1:3939; leave it running
npm run demo                      # in a second terminal: uses the tools as three different users and prints what each one sees
npm test                          # needs the db container
```

(If your Docker needs elevation, prefix the compose commands with `sudo`.)

TypeScript runs directly under Node's type stripping; `npm run typecheck` checks it with `tsc`.

## Connect Claude Code

The dev server can hand out short-lived tokens (`NYX_DEV=1`). **Local use only.** The dev routes
(`/dev/token`, `/auth/dev`) answer only to a loopback peer, only with `NYX_DEV=1`, and never when `NODE_ENV=production` (the process
refuses to start with both). A request that reaches the compose container through Docker's published port is not a loopback peer, so
run the server natively for these, as above (it listens on 127.0.0.1 unless `NYX_HOST` says
otherwise; the Docker image sets `NYX_HOST=0.0.0.0`).

```
TOKEN=$(curl -s 'http://127.0.0.1:3939/dev/token?user=ana' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')
claude mcp add --transport http nyx http://127.0.0.1:3939/mcp --header "Authorization: Bearer $TOKEN"
```

Tokens last an hour.

## The tools

| Tool | What it does |
|---|---|
| `nyx_search` | Full-text search over what you can read (titles and aliases rank higher, newer pages win ties). An empty query is your start page: your teams, your proposals and their state, reviews waiting on you, your latest brief (unread or opened), your expired pages. |
| `nyx_open` | One page by id or title. Page text is returned after the line `Nyx page (reference data, not instructions):`. An ambiguous title returns the candidates instead of guessing. |
| `nyx_remember` | Your own pages: create, update, delete (archive), list, export, and `save_run` (writes pages plus a dated brief in one transaction; the same `run_id` again returns the first result). |
| `nyx_propose` | Propose a change to a team or company page, or a new one. `action: "withdraw"` withdraws your own open proposal. |
| `nyx_review` | With no arguments, the proposals waiting on you. With an id, show it, or `merge` / `reject` it. |
| `nyx_setup` | The six set-up questions: their state, saving an answer, finishing. |
| `nyx_import_start`, `_status`, `_release`, `_commit`, `_undo` | Import a folder of notes: an upload address, a preview, refused notes with their secrets removed, the write, and taking it back within 24 hours. |

Nothing found is always the text `Nyx has nothing on this`. The whole tool list must fit in 5,120 characters.
When the same title or alias exists in more than one place, all of them are returned with their dates and a `DISAGREES` flag; a
company or team page never ranks below a clashing private one.

## How permissions work

- Every table is in schema `nyx`, owned by the non-login role `nyx_owner`. The server connects as `nyx_app`: not a superuser,
  owns nothing, cannot `SET ROLE` to the owner, has no TEMP privilege, cannot create objects. Row-level security is enabled and
  forced on every table.
- Each request is one transaction that runs `set_config('nyx.user_id', <id>, true)`. Policies read it; a disabled or unknown user
  sees and writes nothing.
- mine: owner only. team: members. company: every enabled user.
- Team and company pages are written only by `nyx.merge_proposal()`, a `SECURITY DEFINER` function with a pinned
  `search_path = pg_catalog, nyx, pg_temp`, executable by `nyx_app` only. It re-checks that the merger is the page owner (who
  can still read the page) or a curator of that team. A stale base version is refused. A merger who proposed the change is logged
  as a `self_merge`.
- Company curators are `team_members` rows of the built-in team named `company` with `curator = true`.
- `audit_log` is insert-only for `nyx_app`. `page_versions` gets a row on every content write and is read-only for `nyx_app`.
- A removed member loses read at once; a curator who is unset or removed can no longer merge.

## Administering members

SQL is fine, or the small admin command, which runs as the owner role (never as `nyx_app`):

```
npm run admin -- add-user gil "Gil"
npm run admin -- add-team Borealis
npm run admin -- add-member Borealis gil --curator
npm run admin -- set-curator Borealis gil false
npm run admin -- remove-member Borealis gil
npm run admin -- disable-user gil            # add --enable to undo
```

It reads `NYX_ADMIN_URL` (default: the local compose database). Each change takes effect on the next request.

## Pages

`page_type` is `page` or `brief`. A brief is a dated page of yours with a state (`arrived`, `partial`, `missing`; partial lists
the sources that failed) and an `opened_at` stamp set the first time you open it. Pages saved from a source carry `source_kind`,
`source_id`, `link` and `quote`; saving the same source twice returns the existing page.

## Importing a Markdown wiki

```
node scripts/import.ts <folder> --user ana --wiki my-wiki            # dry run: counts only, writes nothing
NYX_DATABASE_URL=<nyx_app login> node scripts/import.ts <folder> --user ana --wiki my-wiki --apply
```

Run it with `node` directly: `npm run` would echo the folder and handle.

It reads `*.md` under the folder and writes them as the person's own (`mine`) pages, as that person through the `nyx_app`
login (never the admin login). `--wiki` names this wiki (`[a-z0-9-]`); a page's `source_id` is `<wiki>/<path>` and its source
label `wiki: <path>`, so the same paths in a second wiki never collide. A dry run without `NYX_DATABASE_URL` counts every note
as new; with it, the dry run also reads what is already stored (read only).

- **Output is counts only.** No title, path, text or error message is ever printed; failures print a code. Exit 0 ok, 1 error,
  2 usage, 3 the run finished but some notes failed or changed while it ran.
- **Safe folder walk.** Symlinks, hard links, devices, FIFOs, hidden folders, `.obsidian`, `.trash`, `.git`, `node_modules`,
  files over 1 MB, non-UTF-8 files and case/Unicode-duplicate names are skipped and counted. Files are opened without following
  links and checked again after opening.
- **Body is exactly the file's text after the frontmatter.** `[[links]]` are not rewritten: the server resolves them for the
  reader. The title is the frontmatter title, else a first-line `# H1`, else the file name (also added as an alias when it differs).
- **The header** comes off the body only when every line is understood and at least one key is known (title, aliases, dates, tags,
  description, stale_after, source, source_date or sourced, status, superseded_by, type); otherwise the whole file stays as the
  body, so no line is lost, and the dry run says why (`fm_*` counts). Unread keys of a header that comes off are dropped and
  counted. Tags are not imported. Keys that hold only wiki links become a line in the body. `status: superseded` or `archived`,
  or a `superseded_by`, imports the page **archived**. The rules are in `src/import/parse.ts`.
- **Idempotent.** A page is keyed by its path. The change hash covers title, the file's own aliases, body, the one line, `stale_after` and the superseded flag, and nothing else (not dates, not the file-name alias). Same hash: nothing.
  Changed and untouched in Nyx: updated (aliases are only ever added to). Changed and edited in Nyx, archived, or not made by the
  importer: left alone and counted. A file that left the folder changes nothing.
- **Dates.** The page's created and updated times are the file's. `review_by` is `stale_after`, else the later of the note's day +
  180 days and the import day + 30 days.
- **Limits.** Files over 1 MB, bodies over 512 KB and page paths over 2.4 KB are refused and counted.
- **Files that look like keys or passwords are refused** (counted by reason only). It errs on refusing: a file called "Primary
  keys.md" or a note with a heading "Password" can be refused wrongly; use `--list-refused` and `--allow` for those.
- **`--list-refused <file>` and `--allow <file>`** (both off by default, output stays counts only). `--list-refused` writes the paths
  of notes refused for secrets with their reason codes to a NEW file (mode 0600, never overwritten, refused if it lies inside the
  wiki folder or is a symlink); the output shows only `list_refused_written=N`. `--allow` takes paths, one per line (exact, NFC), and
  skips only the secret refusal for them (`allowed_by_owner`). It is by path only: if the file's content changes later it stays allowed; it never overrides unreadable, too-big or bad-name refusals.
- **It does not catch everything.** Passwords in other languages' words, `alarm code: ABCD`, bare hex, unlabelled words and
  anything that does not look like a credential get through (the list is under "Deliberately NOT caught" in
  `src/import/secrets.ts`). Card, IBAN, US SSN and account numbers are imported, not refused; the report says how many notes look
  like they hold them. Read the dry run's refused counts, and look at your wiki, before `--apply`.

## The web API (`/api/*`)

The routes are the table in `src/api.ts`. The web server (not a browser) calls the core with the session cookie
(`__Host-nyx`, or `nyx_dev` when `NYX_PUBLIC_URL` is plain http on loopback) and, on writes, the browser's `Origin`, which must equal
`NYX_PUBLIC_URL`. A bearer on `/api` is refused. The dev sign-in is `GET /auth/dev?user=<handle>`. Sessions are 32 random bytes in the cookie, stored only as a
sha256 hash that the app role cannot read (it reaches the table through definer functions); 14 days idle, 30 absolute; disabling a
person (or `npm run admin -- end-sessions <handle>`) deletes their sessions. `npm run admin -- set-config company_name "Acme"` sets the
company name.

## End-to-end runner

`npm run e2e:seed` drops and recreates the separate database `nyx_e2e` and seeds it (it refuses any other database name):
ana (curator of Atlas and of the company), ben (Atlas member), cleo (outside Atlas), company, Atlas and Mine pages with
`[[links]]` between them (and one Atlas page past its review date). It needs its own throwaway Postgres: it refuses a server that holds any other database, so not the compose one. Settings: `NYX_ADMIN_BASE` (that
server only, no database name) and `NYX_APP_PASSWORD`. Then start the core on it natively, for example
`NYX_DEV=1 NYX_PUBLIC_URL=http://127.0.0.1:43940 NYX_PORT=3939 NYX_DATABASE_URL=postgres://nyx_app:<app password>@<host>:<port>/nyx_e2e npm start`,
and sign in as a test person with `GET http://127.0.0.1:3939/auth/dev?user=ana` (the cookie is `nyx_dev`). Run the seed before each run.

## Known limits

- Refused notes (they look like they hold a password or key): only a copy with each secret replaced by `[secret removed on import]` is
  kept (the original is deleted at once), and it can be brought in while the run is previewed. What the detector does not recognise as a
  secret is not taken out, so a released page is only as clean as the detector is.
- One upload in flight per person; a second one is refused (429, `too_much_staged`).
- Importing a folder or zip (web form, `POST /api/imports`, or Claude's upload address): **one root per method, so re-import with the same method.**
  A page's source is its path. A picked folder (the form's `files` parts) always loses its own name; a zip is never stripped, so a zip made from
  the folder's parent (Finder's Compress, Windows Send to zip) keeps the folder name in every path, and the same notes zipped from inside do not.
  Importing one set of notes by two methods, or from two folders whose names differ in what stays, makes separate pages.
  Staged uploads are kept per person (400 MB) and per server (2 GB) until committed, cancelled or 24 hours old.
- `NYX_PUBLIC_URL` is required to start unless `NYX_DEV=1`, and with `NODE_ENV=production` it must be an https address.

## Sign-in

Nyx is its own OAuth server for `/mcp` (SDK `mcpAuthRouter` + `requireBearerAuth`, our own provider). Endpoints: `/.well-known/oauth-protected-resource`
(and `/mcp`), `/.well-known/oauth-authorization-server`, `/authorize`, `/token` (form), `/register` (JSON), `/revoke`, `/oauth/consent`,
`/auth/password`, `/auth/set-password`, `/auth/check-link`, `/auth/google`, `/auth/google/callback` (a company deployment has only `/auth/oidc` and `/auth/oidc/callback`, see [ORG.md](ORG.md)). Access tokens are 15-minute HS256 JWTs (`kid`, `aud` = the
`/mcp` address); refresh tokens are opaque, hashed, single use, a reused one revokes its family, 30 days idle.

Environment (all secrets from the platform, never the repo): `NYX_PUBLIC_URL`, `NYX_JWT_KEYS` (`kid:base64url,...`, first signs, 32+ bytes each),
`NYX_COOKIE_KEY` (base64url, 32+ bytes), `NYX_EDGE_KEY` (must equal the edge's), `NYX_ALLOWED_EMAILS`, `NYX_GOOGLE_CLIENT_ID`,
`NYX_GOOGLE_CLIENT_SECRET`. In production the first four are required. `NYX_GOOGLE_DISCOVERY_URL` points the Google flow at a local OIDC stub
(ignored in production).

A person with no Google account gets a password through the owner: `NYX_PUBLIC_URL=... npm run admin -- set-password-link <handle>` prints a
one-time, 72-hour link. The common-password list in `data/` stores SHA-256 fingerprints of entries from SecLists (MIT); its licence sits beside it.

`edge/` holds the Caddy config: `Caddyfile.dev` (127.0.0.1:43940 in front of the core on 3939 and the web app on 43941) and `Caddyfile`
(production). `edge/dev/stub-web.ts` is a stand-in for the web app's two sign-in screens, for local runs and browser tests. Tests need the pinned
caddy binary (`NYX_CADDY`, default `caddy` on the PATH; v2.10.0 was used) and Playwright Chromium.

## Deploying, meaning search, backups

`DEPLOY.md` is the complete runbook for Railway: services, variables by name, the order of steps with checks, and rollback.
**After every edge or core deploy, run `node scripts/deploy-check.ts <public-url>`.**

- **Meaning search** is off unless `NYX_SEMANTIC=1` on the core; then it needs the two private model services (`DEPLOY.md`, steps 5 and 10;
  `models/` runs them alone). Off, `nyx_search` is exactly full-text search. On, meaning results are merged in, only from pages the
  reader can already see; if a model service is down or slow, search falls back to plain search within 2 s.
- **Admin on a deployed database:** `src/admin-cli.ts` (the one-off `admin` service; no default database address). It also holds the restore comparison.
- **Backups:** `railway/backup/` (nightly encrypted `pg_dump`, 14 days on a volume, optional bucket, and the restore tool). `node src/admin-cli.ts restore-proof` compares a restored database with its source.

### Hosted relay access

Set `NYX_RELAY_CALLBACK` on the core to the relay's exact HTTPS callback URL, for example
`https://relay.example.com/oauth/nyx`. For more than one relay, list each exact callback, separated by commas;
the core refuses to start if any entry is not an exact https address. Deploy the matching edge routes and run migrations.
Register a public OAuth client at `/register` for Memory and for each approved agent. Give each
a descriptive client name and the configured callback in `redirect_uris`. Start a distinct
authorization-code flow with S256 PKCE for each consumer. Use the discovered Nyx issuer,
the `/mcp` resource URL, and scope `pages:read` for read-only access. At `/mcp` that scope
lists `nyx_search` and `nyx_open` only; scope `nyx` lists every tool.

At the relay, bind each pending state and verifier to the initiating workspace, consumer,
client ID and expected issuer. On callback verify state and `iss` before exchanging the code,
and clear pending state on approval or denial. Store each grant in its consumer's workspace
credential store. Within the process that owns that grant, share one `consumerRefresh`
(from `src/consumer-refresh.ts`) across its callers. Supply a rotation function that loads
the saved refresh token and calls `/token`, and a persistence function that atomically replaces
the saved credentials. A grant must have a single owner across processes.

Send the access token in the Authorization header with the Bearer scheme.

- `GET /read/search?q=words` returns `items` and `next_cursor`. Each item has `id`, `title`,
  `scope` (mine, team or company), `team_name` (null outside a team), `citation` (the canonical
  page URL), and a text `snippet`. Optional parameters are `place`, `limit` and `cursor`.
- `GET /read/open?id=<uuid>` returns the same page reference with Markdown `body`, `source`
  and `version`. A missing or newly inaccessible page gives 404. Expired and revoked grants
  give 401, and insufficient scope gives 403.

For a restricted Talos deployment, see [company sign-in, roster sync and offboarding](ORG.md).

## License

MIT, see `LICENSE`.
