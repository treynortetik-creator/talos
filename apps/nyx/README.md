# Nyx

> This code is edited only in the Talos repository's `apps/nyx`. The Nyx repository is a mirror published by `scripts/nyx-mirror.sh`, so don't edit it there.

Nyx is a small shared-memory service for people and their AI assistants. It stores short pages of knowledge in three places:

- **mine**: private to one person,
- **team**: shared with the members of a team,
- **company**: readable by everyone,

and exposes them to any MCP client (Claude Code, the MCP Inspector, and so on) through five tools. Who may see or change what is
enforced by Postgres row-level security, not only by application code. Team and company pages change only through reviewed
proposals, and every shared read, write and decision is logged.

Status: early. Slice 1 (schema, permissions, tools) and slice 2 (withdraw, admin, load timing) are done. Nothing here is a
product promise; the data in the seed and the demo is invented.

## Run it locally

Requirements: Docker with compose, Node 26 (the LTS) and npm.

```
cp .env.example .env              # optional; local defaults work without it
docker compose up -d              # Postgres 16 on 127.0.0.1:55432, one-shot migrations, server on 127.0.0.1:3939
npm install
npm run seed                      # 3 users, team "Atlas", the company space, ~22 pages, 1 proposal, 1 expired page, 1 brief
npm run demo                      # runs the five tools as three different users and prints what each one sees
npm test                          # needs the db container (docker compose up -d db)
```

(If your Docker needs elevation, prefix the compose commands with `sudo`.)

TypeScript runs directly under Node's type stripping; `npm run typecheck` checks it with `tsc`.

## Connect Claude Code

The dev server can hand out short-lived tokens (`NYX_DEV=1`, on in the compose file). **Local use only.** The dev routes
(`/dev/token`, `/auth/dev`) answer only to a loopback peer, only with `NYX_DEV=1`, and never when `NODE_ENV=production` (the process
refuses to start with both). A request that reaches the compose container through Docker's published port is not a loopback peer, so
run the server natively for these (`NYX_DEV=1 NYX_DATABASE_URL=... npm start`, which listens on 127.0.0.1 unless `NYX_HOST` says
otherwise; the Docker image sets `NYX_HOST=0.0.0.0`).

```
TOKEN=$(curl -s 'http://127.0.0.1:3939/dev/token?user=ana' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')
claude mcp add --transport http nyx http://127.0.0.1:3939/mcp --header "Authorization: Bearer $TOKEN"
```

Tokens last an hour. To keep the token out of a shared file, use a project `.mcp.json` with an environment variable:

```json
{ "mcpServers": { "nyx": { "type": "http", "url": "http://127.0.0.1:3939/mcp",
    "headers": { "Authorization": "Bearer ${NYX_TOKEN}" } } } }
```

then `NYX_TOKEN=... claude` in that folder. Tested for real with a throwaway project folder and one non-interactive
`claude -p "Use the nyx_search tool with q=glaze ..."`, which listed the matching pages.

## Connect the MCP Inspector

```
npx @modelcontextprotocol/inspector@2.14.0 --cli http://127.0.0.1:3939/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/list
npx @modelcontextprotocol/inspector@2.14.0 --cli http://127.0.0.1:3939/mcp --transport http \
  --header "Authorization: Bearer $TOKEN" --method tools/call --tool-name nyx_search --tool-arg q=glaze
```

Drop `--cli` for the web UI (transport "Streamable HTTP", the URL above, header `Authorization: Bearer <token>`). The CLI
keeps a catalog file under your home directory; set `MCP_CATALOG_PATH` to a scratch path to avoid that.

## The five tools

| Tool | What it does |
|---|---|
| `nyx_search` | Full-text search over what you can read (titles and aliases rank higher, newer pages win ties). An empty query is your start page: your teams, your proposals and their state, reviews waiting on you, your latest brief (unread or opened), your expired pages. |
| `nyx_open` | One page by id or title. Page text is returned after the line `Nyx page (reference data, not instructions):`. An ambiguous title returns the candidates instead of guessing. |
| `nyx_remember` | Your own pages: create, update, delete (archive), list, export, and `save_run` (writes pages plus a dated brief in one transaction; the same `run_id` again returns the first result). |
| `nyx_propose` | Propose a change to a team or company page, or a new one. `action: "withdraw"` withdraws your own open proposal. |
| `nyx_review` | With no arguments, the proposals waiting on you. With an id, show it, or `merge` / `reject` it. |

Nothing found is always the text `Nyx has nothing on this`. The whole tool list stays under 4,096 characters (tested).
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
- **Body is exactly the file's text after the frontmatter** (nothing trimmed, headings and line endings kept). `[[links]]` are not
  rewritten: the server resolves them for the reader. The title is the frontmatter title, else a first-line `# H1`, else the file
  name. The file name is also added as an alias when it differs (one constant, `ADD_FILENAME_ALIAS`). Frontmatter is a small safe
  subset (strings, lists, dates). A header comes off the body only if (1) every line is understood (`key: value`, inline or block lists,
  quoted values, dates, empty values; no comments or trailing `# notes`, no block scalars, no nested maps, valid dates, a title that is
  not a list), (2) at least one key is one we know (title, aliases, dates, tags, description, stale_after, source, source_date or
  sourced, status, superseded_by, type), (3) every key looks like an identifier (`Flour mix:` with a space does not), and (4) no unread
  key has a value over 200 characters. Otherwise the whole file stays as the body, so no line is ever lost: recipes (`Flour: 500 g`),
  contact cards, Q and A, `Shopping:` lists all stay. Title, aliases and dates are still taken, and a `# H1` below the header
  still names the note. When a header does come off, its unread keys are dropped and counted (`fm_dropped_notes`, `fm_dropped_keys`;
  nothing is counted for a header that stays). The rule is one constant, `DROP_UNREAD_KEYS` in `src/import/parse.ts`. When a header stays, the dry run says why, once per note:
  `fm_unknown_comment`, `_nested_map`, `_block_scalar`, `_list_title`, `_bad_date`, `_other` (counted once per note, and split into `fm_other_unreadable_line`, `_duplicate_key`,
  `_mapped_<key>` for a malformed or conflicting mapped value, `_colon_in_value`, `_tab`, `_no_space_after_colon`, `_wikilink`, `_flow_map`,
  `_special_start` and `_misc`), `fm_kept_no_known_key`, `fm_kept_odd_key` and `fm_kept_long_unread`; `fm_unknown` is the number of
  unreadable lines. Tags are not imported.
- **Header keys that hold only wiki links** (`up: [[Home]]`, `related: [[A]], [[B|alias]]`, or a block or quoted list of links; any
  key except the mapped ones) no longer keep the header in the body: each becomes one body line `<Key as written>: [[A]], [[B]]`, in
  header order, after the description paragraph and the `Source:` line and before the body, with each link as written
  (alias and heading forms too); quoted values are unquoted and the separators become `, `, so the line is normalised, not a copy of the
  header text. Keys `tags` and `tag` are skipped (tags are not imported), a value that decodes to control, line-separator or bidi
  characters counts as mixed, and a links-only value is exempt from the 200-character cap on unread keys. `status: [[Done]]` is just a
  link line: it does not archive the page. Counted `fm_links_to_body`. The links are in the body, so the link counts include them and the hash
  covers them. A value that mixes links with other text (`see [[A]]`, a list with a plain item) still keeps the header
  (`fm_other_wikilink`).
- **Header keys that map onto the page** (each counted in the dry run; a malformed value keeps the header in the body):
  `description` -> the one-line summary (the description itself when it is 280 characters or less; a longer one gives its first sentence,
  cut at a word boundary with `...` only if that is longer than 280, and the FULL description becomes the first paragraph of the body,
  `fm_description_to_body`); `source` over 120 characters is shortened in the label (at a word boundary, with `...`) and goes in full
  as a `Source: ...` line in the body after the description paragraph (`fm_source_to_body`). Nothing is cut or lost, and a second run
  changes nothing (the hash covers the final body and one line). Both source_date and sourced present and different keep the header
  in the body; `aliases`; `stale_after` -> `review_by` (overrides the
  computed date; on an update only when it changed in the file and the page is untouched); `source` -> the source label
  `<source> (wiki: <path>)`; `source_date` or `sourced` -> `source_date` (insert only); `status: superseded` or `archived`, or a
  non-empty `superseded_by` (a wikilink, a list or a name; `none`, `false`, `no`, `n/a`, `-` and `null` mean empty) -> the page is imported **archived**, through the core's archive path in the same transaction as the
  insert, so it does not come up in search. A live page whose file becomes superseded is archived if the person has not touched it
  (`archive_on_update`); any other status ("superseded by X", `deprecated`, `obsolete`, `draft`) imports live; a file that stops being superseded leaves its page archived (`archived_not_superseded`): the importer never
  brings a page back. One line, `stale_after` and the superseded flag are part of the change hash.
- **Idempotent.** A page is keyed by its path. The change hash covers title, the file's own aliases, body, the one line, `stale_after` and the superseded flag, and nothing else (not dates, not the file-name alias). Same hash: nothing.
  Changed and untouched in Nyx: updated (aliases are only ever added to). Changed and edited in Nyx, archived (an archived page
  stays archived; the importer never asks for one back), stamped by another wiki name, or not made by the importer: left alone and
  counted. A file that left the folder changes nothing (`gone` may include renames). Import state lives in `nyx.runs`, written in
  the same transaction as each chunk of 50 pages, so an interrupted run changes nothing for what was committed.
- **Dates.** On insert only: the page's created and updated times are the file's (frontmatter, else file times, never in the
  future); `checked_date` is the note's updated day; `review_by` is `stale_after` when the header has one (also on an update, which only happens when the hash changed, i.e. the file changed and the page is untouched), else the later of that + 180 days and the import day + 30 days, so
  old notes arrive due soon instead of long overdue; both stay null when the day is unknown. An import **update** sets
  `checked_date` to the note's updated day (never today; the page's own value stays when unknown) and does not touch `review_by`.
  (The MCP tool `nyx_remember update` is unchanged: it says checked today, and no tool argument reaches the importer's variant.)
- **Limits.** Files over 1 MB, bodies over 512 KB, page paths over 2.4 KB (bytes) and names with control characters are refused and
  counted, not failed on every run.
- **Files that look like keys or passwords are refused** (counted by reason only): private key blocks, common token prefixes (also Telegram bot tokens) and
  webhook URLs (Slack, Discord, Zapier, Make, Teams), connection strings with a password, `password: value`-style lines (also in tables, frontmatter, lists, headings
  with the value on the next lines), long random-looking strings, and file or folder names such as `passwords.md`, `.env`,
  `backup codes`, `Logins/`. Plain prose that mentions a password is not refused. Text inside a URL (also a markdown link or
  `<...>`) is refused only when a field called token, key, sig, signature, secret, auth or code holds a credential-looking value.
  A link target without a scheme (a relative path) is ordinary text. A heading, table column or line ending in a bare "pass" counts only for a single
  word with letters and a digit or symbol (`hunter22`; not `120`, `yes` or `Epic 2024`). Elsewhere a token of 32+ characters is split on `- _ / .` and counts only if a 16+ character piece has mixed case and digits that
  jump between classes the way random text does, if it is one random-looking piece, or if it sits next to such a field name; joined
  words, slugs and CamelCase do not. Refused high-entropy notes are counted by shape (`high_entropy_url`, `high_entropy_other`).
  Measured on seeded random tokens (10,000 each, in the tests): missed 0.7% of base62 and 0.4% of base64 of 40-64 characters,
  0.5% of base64url of 40-64, 0.9% of base64url of 32-64, 1.2% of base62 of 32-64, 0% of 48-64 hex; but about 12% of lowercase-plus-digit
  (base36) tokens of 40-64 characters, which overlap with words. False refusals: 0.13% of 10,000 slug and path-like tokens.
- **`--list-refused <file>` and `--allow <file>`** (both off by default, output stays counts only). `--list-refused` writes the paths
  of notes refused for secrets with their reason codes to a NEW file (mode 0600, never overwritten, refused if it lies inside the
  wiki folder or is a symlink); the output shows only `list_refused_written=N`. `--allow` takes paths, one per line (exact, NFC), and
  skips only the secret refusal for them (`allowed_by_owner`). It is by path only: if the file's content changes later it stays allowed; it never overrides unreadable, too-big or bad-name refusals.
- **What it cannot catch (accepted let-throughs).** Passwords written in other languages' words, netrc lines, `mysql -pX`,
  letter-spaced or split words ("Pass word"), emoji as the separator, a possessive ("pw's X"), `alarm code: ABCD` (letters only),
  `token: letters`, `$UMMER2024` (read as an environment name), bare 32- or 40-digit hex, UUIDs, unlabelled words, base64 of short
  phrases, lowercase-plus-digit tokens under about 64 characters, and anything that does not look like a credential. SHA digests with a label, SSH public keys and inline images are
  allowed on purpose. Card, IBAN, US SSN and account numbers are imported, not refused; the report says how many notes look like
  they hold them (a card number next to a CVV, PIN or password keyword is refused).
  A folder called `Keys` passes (`API keys/`, `Logins/` and `Work secrets/` do not).
  Known wrong refusals (it errs on refusing): file names that end in key, pin, token, login or secret ("Primary keys.md"), a note
  whose keyword heading ("Password") is followed by a lone lowercase word, and a long slug next to a word like "key" or "auth" on the
  same line. Use `--list-refused` and `--allow` for those. Read the dry run's refused counts, and look at your wiki, before `--apply`.

## Load timing

`npm run load` seeds about 18,000 invented pages into a separate database (`nyx_load`) and times each tool over HTTP, cold (db
container restarted, fresh server process) and warm. Flags: `--pages N`, `--no-restart`, `--keep`, `--reuse`, `--cold N`,
`--warm-up N`, `--warm N`. It restarts the database container named by `NYX_LOAD_DB_CONTAINER` for the cold run (skip with
`--no-restart`). Reading with row-level security used to cost two catalog lookups per row; the policies now compute the user's id and
team list once per query, which took searches on 18,000 pages from about five seconds to a median of 40 to 115 ms (warm p95 under 140 ms, every tool under 300 ms) on a quiet machine. Timings on a busy machine show a long tail that is not Nyx; JIT was tried and made no difference.

## The web API (`/api/*`)

The contract is `docs/API.md` on the `api-doc` branch. The web server (not a browser) calls the core with the session cookie
(`__Host-nyx`, or `nyx_dev` when `NYX_PUBLIC_URL` is plain http on loopback) and, on writes, the browser's `Origin`, which must equal
`NYX_PUBLIC_URL`. A bearer on `/api` is refused. Built so far: `GET /api/me`, `GET /api/start` (ETag), `GET|PUT /api/settings`,
`GET|PUT /api/pages/:id`, `POST /api/pages`, `POST /api/pages/:id/checked`, `GET /api/places/:id/pages`, plus `/healthz`,
`POST /auth/sign-out` and the dev sign-in `GET /auth/dev?user=<handle>`. Sessions are 32 random bytes in the cookie, stored only as a
sha256 hash that the app role cannot read (it reaches the table through definer functions); 14 days idle, 30 absolute; disabling a
person (or `npm run admin -- end-sessions <handle>`) deletes their sessions. `npm run admin -- set-config company_name "Acme"` sets the
company name.

## End-to-end runner

`npm run e2e:seed` drops and recreates the separate database `nyx_e2e` and seeds it (it refuses any other database name):
ana (curator of Atlas and of the company), ben (Atlas member), cleo (outside Atlas), company, Atlas and Mine pages with
`[[links]]` between them (and one Atlas page past its review date). Settings: `NYX_ADMIN_BASE` (default
`postgres://nyx_admin:nyx_dev_only@127.0.0.1:55432`) and `NYX_APP_PASSWORD`. Then start the core on it natively, for example
`NYX_DEV=1 NYX_PUBLIC_URL=http://127.0.0.1:43940 NYX_PORT=3939 NYX_DATABASE_URL=postgres://nyx_app:<app password>@127.0.0.1:55432/nyx_e2e npm start`,
and sign in as a test person with `GET http://127.0.0.1:3939/auth/dev?user=ana` (the cookie is `nyx_dev`). Run the seed before each run.

## Known limits

- Refused notes (they look like they hold a password or key): the preview lists, for each, the line numbers and the kind of each secret in words (never a
  value), and keeps only a copy with each secret replaced by `[secret removed on import]` (the original is deleted at once). `POST /api/imports/:id/release`
  (`nyx_import_release` for Claude) brings chosen ones into the import as that copy, while the run is previewed. The same detector that refused a note checks the
  copy again, and a note that still trips stays refused. What the detector does not recognise as a secret is not taken out, so a released page is only as clean
  as the detector is (see "Deliberately NOT caught" in `src/import/secrets.ts`).
- One upload in flight per person: an upload reserves the person's whole staged-bytes budget, so a second one started before the first has finished is refused for room (429, `too_much_staged`); a one-time upload address is not used up by that refusal.
- Importing a folder or zip (web form, `POST /api/imports`, or Claude's upload address): **one root per method, so re-import with the same method.**
  A page's source is its path. A picked folder (the form's `files` parts) always loses its own name; a zip is never stripped, so a zip made from
  the folder's parent (Finder's Compress, Windows Send to zip) keeps the folder name in every path, and the same notes zipped from inside do not.
  Importing one set of notes by two methods, or from two folders whose names differ in what stays, makes separate pages. Two picked folders with
  the same relative paths (`A/x.md`, `B/x.md`) both become `x.md`; the second is listed as a duplicate of the first and is not imported.
  Staged uploads are kept per person (400 MB) and per server (2 GB) until committed, cancelled or 24 hours old.
- Other people's time zones: every signed-in person can read every row of `nyx.users` in raw SQL as `nyx_app` (policy `users_read`), and that
  table now holds `time_zone` and `public_id`. No endpoint shows another person's zone; this matters only if arbitrary SQL ever ran as
  `nyx_app`. Left as is on purpose.
- Links: a page read resolves at most 1,000 distinct link targets (first by appearance); the rest stay plain words, and the page read
  carries `links_cut: true` and `links_total` (the number of distinct targets in the body) when that happens.
- Every app transaction has a 5 s `statement_timeout`; a cancelled request answers `500 server_error`.
- The e2e seed (`npm run e2e:seed`) refuses to run on a server that holds any database besides `nyx_e2e`, `postgres`, the templates and
  `nyx_test*`/`nyx_t_*` ones (only `nyx_e2e` and `nyx_t_*` are ever reset), so it needs its own throwaway Postgres (not the compose one); `NYX_ADMIN_BASE` must have no database name and no options.
- `NYX_PUBLIC_URL` is required to start unless `NYX_DEV=1`, and with `NODE_ENV=production` it must be an https address. The image sets `NODE_ENV=production`; compose sets `NODE_ENV=development` for the local demo.
- An archived mined page stays archived: `save_run` reports "archived, left alone: N"; `nyx_remember` create with that source says
  "archived on <date>; pass bring_back: true to restore it", and with `bring_back: true` restores it with the new text (a new version,
  audited as `bring_back`).
- A merge that changes nothing is recorded as merged but does not bump the version.
- Titles and one-liners are rendered on one line so they cannot forge header or hit lines.
- Meaning search is optional and off by default (`NYX_SEMANTIC`, see Deploying). Not built here: CI.

## Layout

`migrations/` plain numbered SQL applied by a tiny runner (`src/migrate.ts`), `src/` the server and tools, `scripts/` seed, demo,
admin, load and import, `test/` Vitest suites that run against a real Postgres (one fresh database per file).

## License

MIT, see `LICENSE`.

## Sign-in (slice 3b)

Nyx is its own OAuth server for `/mcp` (SDK `mcpAuthRouter` + `requireBearerAuth`, our own provider). Endpoints: `/.well-known/oauth-protected-resource`
(and `/mcp`), `/.well-known/oauth-authorization-server`, `/authorize`, `/token` (form), `/register` (JSON), `/revoke`, `/oauth/consent`,
`/auth/password`, `/auth/set-password`, `/auth/check-link`, `/auth/google`, `/auth/google/callback`. Access tokens are 15-minute HS256 JWTs (`kid`, `aud` = the
`/mcp` address); refresh tokens are opaque, hashed, single use, a reused one revokes its family, 30 days idle.

Environment (all secrets from the platform, never the repo): `NYX_PUBLIC_URL`, `NYX_JWT_KEYS` (`kid:base64url,...`, first signs, 32+ bytes each),
`NYX_COOKIE_KEY` (base64url, 32+ bytes), `NYX_EDGE_KEY` (must equal the edge's), `NYX_ALLOWED_EMAILS`, `NYX_GOOGLE_CLIENT_ID`,
`NYX_GOOGLE_CLIENT_SECRET`. In production the first three are required. `NYX_GOOGLE_DISCOVERY_URL` points the Google flow at a local OIDC stub
(ignored in production).

A person with no Google account gets a password through the owner: `NYX_PUBLIC_URL=... npm run admin -- set-password-link <handle>` prints a
one-time, 72-hour link. The common-password list in `data/` stores SHA-256 fingerprints of entries from SecLists (MIT); its licence sits beside it.

`edge/` holds the Caddy config: `Caddyfile.dev` (127.0.0.1:43940 in front of the core on 3939 and the web app on 43941) and `Caddyfile`
(production). `edge/dev/stub-web.ts` is a stand-in for the web app's two sign-in screens, for local runs and browser tests. Tests need the pinned
caddy binary (`NYX_CADDY`, default `caddy` on the PATH; v2.10.0 was used) and Playwright Chromium.

## Deploying, meaning search, backups

`DEPLOY.md` is the complete runbook for Railway: services, variables by name, the order of steps with checks, rollback and the deploy checklist.
`docker-compose.railway.yml` (with `docker-compose.railway.local.yml`) runs the very images that deploy as a "Railway-shaped" stack locally: only the edge has a
port, everything else is on a private network. `node scripts/stack-e2e.ts` drives it.
**After every edge or core deploy, run `node scripts/deploy-check.ts <public-url>`:** it fails (one line per problem, exit 1) when the deployed edge's body caps or
routes hash (its `/healthz`: one sha256 over the `edge/Caddyfile` and `edge/routes.caddy` it was built from) differ from what the core expects, or when a 2 MB import upload is cut at the edge. No account and no real data.

- **Images:** `Dockerfile` (core and the one-off migrate step; the dev token issuer and sign-in shortcut are removed from it), `railway/web.Dockerfile`, `edge/Dockerfile`,
  `railway/embed.Dockerfile`, `railway/rerank.Dockerfile`, `railway/backup.Dockerfile`; each service's start command, healthcheck and restart policy are set in the Railway dashboard (the table in `DEPLOY.md`, section 1).
- **Meaning search:** migrations `013_page_embeddings_needs_vector.sql` and `018_page_embeddings_768_needs_vector.sql` (applied only when pgvector is installed; otherwise skipped, not recorded),
  two private [text-embeddings-inference](https://github.com/huggingface/text-embeddings-inference) services (`embed`: BAAI/bge-base-en-v1.5, 768 numbers per vector; `rerank`: cross-encoder/ms-marco-MiniLM-L6-v2),
  built from `railway/embed.Dockerfile` and `railway/rerank.Dockerfile` with the weights baked in at pinned revisions (`models/` holds the pins, a compose file to run them alone, and the bench), and `NYX_SEMANTIC=1` on the core
  with `NYX_EMBED_URL`, `NYX_RERANK_URL`, `NYX_MODEL_KEY` (and the ids `NYX_EMBED_MODEL`, `NYX_RERANK_MODEL`). Off, `nyx_search` is exactly full-text search and the model services are not needed at all.
  On, meaning results are merged in, only from pages the reader can already see; if a model service is down or slow, search falls back to plain search within 2 s. The default match limit `NYX_SEMANTIC_MAX_DISTANCE=0.55` comes from the model owner's evaluation: 128 real questions over 5,291 notes, distance to the closest correct page p50 0.374, p90 0.516, p95 0.546, max 0.603; 0.55 keeps 95% of correct pages and leaves no question with nothing (it does not keep unrelated pages out: the reranker orders what passes). The reranker gets the top 10 candidates (`NYX_RERANK_TOP_K`) and 1200 ms (`NYX_RERANK_BUDGET_MS`). `node src/admin-cli.ts semantic-status` prints counts only.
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
