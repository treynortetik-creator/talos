# Nyx web

The web app for Nyx: SvelteKit 3 on the node adapter. Only this server talks to the core. It sends the core the person's session cookie and nothing else of the browser's cookies, and the browser never sees the cookie's value (it is `HttpOnly`, and no page, script or data answer carries it).

## Run

    npm ci
    npm run dev          # development
    NYX_PUBLIC_URL=https://your.address npm run build
    NYX_PUBLIC_URL=https://your.address NYX_CORE_URL=https://core.address npm start

`npm run build` makes two things, in this order: the pages-and-links screen's 3D code as its own file (`vite.graph.config.ts`, into `static/graph/`, which is not committed), then the app. They are apart on purpose: the app is one code file (see `vite.config.ts`), and a dynamic import would fold the 3D libraries, about 1.7 MB, into it for every screen. The graph screen asks for that file by its address only when it will draw a graph, and never in a browser without WebGL. Its licences are in `THIRD-PARTY.md` at the repository root. `vite build` alone stops with a message when the graph file is not there.

The app is built per address: `NYX_PUBLIC_URL` is part of the build (see Settings), and a build without it fails. `npm start` runs `server.js`, the node adapter's request handler behind a small guard that gives every answer, the hashed files and the 404 for a missing `/_app/` file included, the same security headers (referrer policy, no sniffing, no framing).

The web app sits behind an edge (a reverse proxy) that sends the core's own paths (`/auth/*`, `/authorize`, `/token`, `/mcp` and the like) to the core and everything else here. Sign-in is the core's: this app draws the `/sign-in` and `/choose-password` pages, and the core answers their form posts.

## Settings

All are read when the server starts; nothing here reaches the browser.

- `NYX_CORE_URL`: where the core answers (server to server).
- `NYX_PUBLIC_URL`: this web app's own address, an origin: `https://host`, or `http://localhost`, `http://127.0.0.1` or `http://[::1]` for development. It is needed twice: when the app is BUILT (it becomes SvelteKit's `paths.origin`, which the node adapter uses as the base of every request URL, and which SvelteKit's own form check compares the `Origin` header to; the build fails without it or on anything else: a path, a query, a sign-in in it, http on another host) and when it STARTS (the server does not start when it differs from the address it was built for: "build again"). The app takes its address from this and nothing else, never from `Host` or `X-Forwarded-*`. The session cookie's name follows it: `__Host-nyx` on https, `nyx_dev` on loopback http. There is no `ORIGIN` setting: the node adapter reads none at run time.
- `NYX_REVIEWS`: `off` turns the Reviews screens off: the side-list and tab link and their count, `/reviews` and `/reviews/:id` (404), and the reviews panel on Mine. Unset, or anything else, is on. Suggesting a change and the suggestion's own page stay; owners then decide through Claude.
- `NYX_GRAPH`: `off` turns the Explore screens off: the side-list entry and the top-bar icon, `/explore` and `/explore/graph` (404). Unset, or anything else, is on.
- `HOST` (default `0.0.0.0`) and `PORT` (default `3000`): read by `server.js`, which reads nothing else. `BODY_SIZE_LIMIT` and `ADDRESS_HEADER` still work (the adapter's handler reads them). Run the app with `BODY_SIZE_LIMIT=210M` (the image does): the import upload, `POST /import/upload`, streams up to 200 MB through it, and the adapter's own default (512 KB) would refuse it. The edge keeps 1 MB on every other path. The adapter's own entry settings do NOT: `SOCKET_PATH`, socket activation, `SHUTDOWN_TIMEOUT` (fixed at 10 seconds), `IDLE_TIMEOUT`, `KEEP_ALIVE_TIMEOUT`, `HEADERS_TIMEOUT`, `ORIGIN`, `HOST_HEADER`, `PROTOCOL_HEADER`.

Hosting it: one build serves one address. It cannot be moved from staging to production; a Docker or CI image needs `NYX_PUBLIC_URL` when it is BUILT, not only when it runs; a new domain, or a second name for the same app (www, a bare address), needs its own build; a write from any other origin is refused (403).

Every write (`POST`, `PUT`, `PATCH`, `DELETE`, and anything else that is not `GET` or `HEAD`) must carry an `Origin` header exactly equal to `NYX_PUBLIC_URL`'s origin, or it is answered `403` before any route runs. The web server passes the browser's own `Origin` on to the core unchanged. Every page sends `Referrer-Policy: same-origin`, never `no-referrer`: with `no-referrer`, browsers send `Origin: null` on a form post, and the core refuses that, so no sign-in would work.

## Test

    npm test             # unit tests (vitest)
    npm run typecheck
    npm run test:e2e     # builds, then runs Playwright against the mock core, on desktop, pixel and iphone
    npm run test:real    # builds, then runs the real-core rules (see below)

A Playwright test that fails keeps a trace under `test-results/` (gitignored: `test-results/artifacts/<test>/trace.zip`, and `test-results/real/` for `test:real`). Open it with `npx playwright show-trace <file>`. A trace holds session cookies and anything typed, passwords included: never share one. (The `signin` and `consent` groups of the real suite turn tracing off for that reason.)

### The mock suite (`test:e2e`)

Three small servers start together, like a deployment: the mock core (`test/mock/core.ts`, port 44940), the web app (44941), and a test-only front (`test/mock/front.ts`, 44942) that plays the edge: the contract's `/auth/*` paths go to the core, everything else to the web app. The tests talk to the front's address only, which is the web app's `NYX_PUBLIC_URL`. Nothing of the mock or the front ships in `src`.

The mock core answers the API's shapes (`docs/API.md`), checks the session cookie the way the real core does (one cookie, by name, alone: any other cookie, or an `Authorization` header, fails the request and is recorded), and requires the exact `Origin` on writes. It also answers `PUT /api/pages/:id` with the real core's rules (version check, 409 with the page now, 422 with `fields[]`, 403 for a page that is not yours), and holds the pages in memory so a save changes them; `/__bump` makes someone else save, `/__page` shows a page as it stands. The fixtures are checked against the app's parsers by a unit test.

### The real-core suite (`test:real`)

The same kind of tests, written as rules, against a real core and edge that someone else runs. It starts only the web app, on `NYX_WEB_PORT`, with `NYX_PUBLIC_URL` set to `NYX_BASE_URL` (`npm run test:real` also builds the app for that address). It does not start the core or the edge.

- `NYX_CORE_URL`, `NYX_BASE_URL`, `NYX_WEB_PORT`: required.
- `NYX_REAL_ROUTES`: required: a comma list of `home`, `page`, `search`, `team`, `reviews`, `history`, `graph`, `import`, `signin`, `consent` (`graph` needs the core's `GET /api/graph`; `import` needs the core's import routes and `NYX_IMPORT_ZIP`, the path of the zip that the core's `scripts/import-e2e-zip.ts` makes). Unset, empty or an unknown name is an error at config time; a group not listed is reported skipped. The run fails when no test passed (everything skipped), so it cannot be green and empty.
- `NYX_REAL_USER`, `NYX_REAL_PASSWORD`: a local account, for `consent` (skipped when unset).

It signs in with `GET /auth/dev?user=<handle>&return_to=/` in the browser. The seeded people are `ana`, `ben` and `cleo`, and the database is reseeded before the run. The tests assert who sees what, what is private and what the browser is told; the `search` group and the page-links tests also assert some seeded titles ("Refund policy", "Refund letters", "Refund limits", "Old checklist"), so a change to the seed in `scripts/e2e-seed.ts` can fail them.

## Import notes

`/import` (linked from Settings, and from an empty Mine) is the guided import of a folder or a zip: Choose (where, what, the upload with its progress), Check (what will happen, the held-back files, nothing saved yet), Done (and Undo while the core allows it). Every call to the core is made on the server; the one call the browser makes is the upload, `POST /import/upload`, which streams the body to the core's `POST /api/imports` (never read into memory) with the session's cookie and the request's own `Origin`. It needs `BODY_SIZE_LIMIT=210M` on the web app (the image sets it; the adapter's default is 512 KB), and the edge's 200 MB path for exactly that address. A refused upload is answered only after the rest of what the browser is sending has been read and dropped: a server that answers while the browser is still sending resets the connection under its own answer. The mock core serves every import route, including the three the core is still building (the list of mine, the places, and undo), and each error has a trigger in the state's `imports` flags (`test/mock/imports.ts`).

## Offline copy

Not in this version. No service worker is built or registered, and nothing is kept on the device.
