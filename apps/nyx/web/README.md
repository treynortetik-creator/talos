# Nyx web

The web app for Nyx: SvelteKit 3 on the node adapter. Only this server talks to the core. It sends the core the person's session cookie and nothing else of the browser's cookies, and the browser never sees the cookie's value (it is `HttpOnly`, and no page, script or data answer carries it).

## Run

    npm ci
    npm run dev          # development
    NYX_PUBLIC_URL=https://your.address npm run build
    NYX_PUBLIC_URL=https://your.address NYX_CORE_URL=https://core.address npm start

`npm run build` makes two things, in this order: the pages-and-links screen's 3D code as its own file (`vite.graph.config.ts`, into `static/graph/`, which is not committed), then the app. Its licences are in `../THIRD-PARTY.md`. `vite build` alone stops with a message when the graph file is not there.

The app is built per address: `NYX_PUBLIC_URL` is part of the build (see Settings), and a build without it fails.

The web app sits behind an edge (a reverse proxy) that sends the core's own paths (`/auth/*`, `/authorize`, `/token`, `/mcp` and the like) to the core and everything else here. Sign-in is the core's: this app draws the `/sign-in` and `/choose-password` pages, and the core answers their form posts.

## Settings

All are read when the server starts; nothing here reaches the browser.

- `NYX_CORE_URL`: where the core answers (server to server).
- `NYX_PUBLIC_URL`: this web app's own address, an origin: `https://host`, or `http://localhost`, `http://127.0.0.1` or `http://[::1]` for development. It is needed twice: when the app is BUILT (it becomes SvelteKit's `paths.origin`, which the node adapter uses as the base of every request URL, and which SvelteKit's own form check compares the `Origin` header to; the build fails without it or on anything else: a path, a query, a sign-in in it, http on another host) and when it STARTS (the server does not start when it differs from the address it was built for: "build again"). The app takes its address from this and nothing else, never from `Host` or `X-Forwarded-*`. The session cookie's name follows it: `__Host-nyx` on https, `nyx_dev` on loopback http. There is no `ORIGIN` setting: the node adapter reads none at run time.
- `NYX_REVIEWS`: `off` turns the Reviews screens off: the side-list and tab link and their count, `/reviews` and `/reviews/:id` (404), and the reviews panel on Mine. Unset, or anything else, is on. Suggesting a change and the suggestion's own page stay; owners then decide through Claude.
- `NYX_GRAPH`: `off` turns the Explore screens off: the side-list entry and the top-bar icon, `/explore` and `/explore/graph` (404). Unset, or anything else, is on.
- `NYX_HISTORY`: `on` turns the page History screens on. Unset, or anything else, is off.
- `NYX_DRAFT_SECRET`: keys the on-device drafts and the form tokens. Unset, a new one is made at every start, so open drafts are lost.
- `NYX_ORG_ID`: a company deployment, see `../ORG.md`.
- `HOST` (default `0.0.0.0`) and `PORT` (default `3000`): read by `server.js`, which reads nothing else. `BODY_SIZE_LIMIT` and `ADDRESS_HEADER` still work (the adapter's handler reads them). Run the app with `BODY_SIZE_LIMIT=210M` (the image does): the import upload, `POST /import/upload`, streams up to 200 MB through it, and the adapter's own default (512 KB) would refuse it. The edge keeps 1 MB on every other path.

Hosting it: one build serves one address. It cannot be moved from staging to production; a Docker or CI image needs `NYX_PUBLIC_URL` when it is BUILT, not only when it runs; a new domain, or a second name for the same app (www, a bare address), needs its own build; a write from any other origin is refused (403).

Every write (`POST`, `PUT`, `PATCH`, `DELETE`, and anything else that is not `GET` or `HEAD`) must carry an `Origin` header exactly equal to `NYX_PUBLIC_URL`'s origin, or it is answered `403` before any route runs. The web server passes the browser's own `Origin` on to the core unchanged. Every page sends `Referrer-Policy: same-origin`, never `no-referrer`: with `no-referrer`, browsers send `Origin: null` on a form post, and the core refuses that, so no sign-in would work.

## Test

    npm test             # unit tests (vitest)
    npm run typecheck
    npm run test:e2e     # builds, then runs Playwright against the mock core, on desktop, pixel and iphone
    npm run test:real    # builds, then runs the real-core rules (see below)

A Playwright test that fails keeps a trace under `test-results/` (gitignored: `test-results/artifacts/<test>/trace.zip`, and `test-results/real/` for `test:real`). Open it with `npx playwright show-trace <file>`. A trace holds session cookies and anything typed, passwords included: never share one.

### The mock suite (`test:e2e`)

Small servers start together, like a deployment: the mock core (`test/mock/core.ts`, port 44940), the web app (44941), and a test-only front (`test/mock/front.ts`, 44942) that plays the edge: the contract's `/auth/*` paths go to the core, everything else to the web app. Three more web apps (44943 to 44945) run the same build with a screen switched on or off. The tests talk to the front's address only, which is the web app's `NYX_PUBLIC_URL`. Nothing of the mock or the front ships in `src`.

### The real-core suite (`test:real`)

The same kind of tests, written as rules, against a real core and edge that someone else runs. It starts only the web app, on `NYX_WEB_PORT`, with `NYX_PUBLIC_URL` set to `NYX_BASE_URL` (`npm run test:real` also builds the app for that address). It does not start the core or the edge.

- `NYX_CORE_URL`, `NYX_BASE_URL`, `NYX_WEB_PORT`: required.
- `NYX_REAL_ROUTES`: required: a comma list of `home`, `page`, `search`, `team`, `reviews`, `history`, `graph`, `import`, `signin`, `consent` (only `page`, `import` and `consent` have tests today; `import` needs the core's import routes and `NYX_IMPORT_ZIP`, the path of the zip that the core's `scripts/import-e2e-zip.ts` makes). Unset, empty or an unknown name is an error at config time; a group not listed is reported skipped. The run fails when no test passed (everything skipped), so it cannot be green and empty.
- `NYX_REAL_USER`, `NYX_REAL_PASSWORD`: a local account, for `consent` (skipped when unset).

It signs in with `GET /auth/dev?user=<handle>&return_to=/` in the browser. The seeded people are `ana`, `ben` and `cleo`, and the database is reseeded before the run. The page tests also assert some seeded titles, so a change to the seed in `scripts/e2e-seed.ts` can fail them.

## Rules

1. The server decides who may do what. The app only hides what the server would refuse.
2. Approve, reject, save and bring back all send the version they were made against; a mismatch shows the conflict or "Someone else decided first" state and keeps the person's words.
3. An own approval writes both names in the history.
4. A shared page needs an owner, a source and a source date.
5. Of a person's words, only the drafts are kept on the device, and those are cleared at sign-out.
6. Keyboard works everywhere; states are announced; before and after never rely on color alone.
7. Every string a person sees is in `src/lib/words*.ts`.
