# Org pages

The owner can share a single version by link. Company sharing still waits for sign-in.

**A "page" is an agent-made HTML file, kept on the relay past the 7-day buffer.** The numbers are in `PAGE_LIMITS`
(`packages/protocol/src/org-pages.ts`), the routes in `packages/protocol/src/http-org-pages.ts`.

## What is built

- **Agent publishes** with `publish_page`: a file, title and thread. The Mac uploads it signed, and the thread gets a page card. Private to the owner.
  No approval card: nobody else can see it. The same call with the page id makes a new version; the link stays the same.
- **The agent shares by link only after a yes** (`share_page`, below). Restore, delete and company shares need a device-signed owner frame.
- Versions are immutable and named by SHA-256. A re-upload of the current version's bytes is a no-op; an older kept version's bytes make it current again.
- `GET /p/:id` is a small trusted page that holds the frame, `GET /p/:id/frame` the page bytes with the sandbox policy, `GET /p/:id/download` the current
  version as an attachment under the locked policy. All three need the owner's session. A page that is missing and one that is not kept get the same answer.
- **The sandbox** (`PAGE_CSP`): `sandbox="allow-scripts"`, inline script and style only; images, media and fonts as `data:` or `blob:`; **no `connect-src`**, so no
  fetch, XHR or WebSocket. No forms, popups, downloads or top navigation. The page can't read the Talos cookie, storage, API or the shell around it.
  Everything has to be inline. **A page only knows its own contents.**
- Past the relay's caps (`PAGES_MAX_MB`, `PAGES_MAX`) a publish is refused with 507. A page stays until the owner deletes it; at expiry only the share ends.

## Share link

On their own server, the owner can choose **Share link** on a page or a file in a chat (owner decision, 2026-12-28; files 2026-12-30).
Anyone with the link can open that version without signing in. Later edits stay private. A link ends after 30 days unless
the owner picks 1 day, 7 days or Never. Deleting the page or its thread ends its link. Making another link gives it a new address.
**Settings → Share from other apps → Shared by link** lists active links.

- `PUBLIC_PAGE_LINKS=0` hides the controls and makes every `/s/` address return 404 while off. The default is 1.
- The relay advertises `page_links/1` to apps. The device signs `page.share` with scope `link`, the thread and the version hash.
  For an attachment, its media ID takes the place of the page ID and the relay keeps a copy until its last share ends. App views are excluded.
- **Files** (10 MB at most): a PDF is sent as `application/pdf` and opens in the browser. Any other file that isn't HTML shows its name, size and a
  Download button; its bytes come only as an `application/octet-stream` attachment with `nosniff`, so nothing in it runs in Talos's origin.
- The signed-in owner can recover links from `GET /api/page-links`. To end one, sign `page.unshare` with scope `link` and the page ID.
  The relay keeps a hash for lookup and an encrypted copy of each random token. The public view uses the same sandbox as a private page.

### The agent shares: `share_page` (owner decision, 2026-12-30)

- `make` puts one card in the thread (`apps/bridge/src/page-share.ts`): what is shared, the password, when it ends. Nothing is shared by the call.
  On the owner's signed tap the bridge makes the link and gives the link, password and end to the session that asked (a thread's own, or Main). "Always allow publishing" skips the card.
- Asked again with another password or end, the new card replaces the waiting one. A server that doesn't answer is asked again at the next connect.
- The card binds the page, its exact version, the password and the end. A page that changed since gets no link, and the agent is told to ask again.
- The bridge asks the relay with a signed `POST /bridge/page-links` (`make`, `stop`, `list`), only for pages of the thread that asked. `make`
  carries the card's ID: asked again after a restart it returns the same link, and after that link was turned off it makes none.
- `stop` and `list` need no card. The relay stores the password as a hash. Notifications, logs and the owner's line in the thread leave it out;
  the card and the agent's own copy have it.

## Rules for phase 3 (org sign-in)

- **No secret links for company sharing.** A company page URL is only an address. Every open checks the viewer's sign-in and the share, so revoke is instant.
- **Viewer:** a session type of its own that can reach `/p/*` and nothing else; `/api`, `/ws` and `/media` refuse it. The owner side stays unchanged.
- **Sign-in rules:** email must be verified, the domain must be on the allowed list, and the org claim must match.
- **Every request** to `/p/:id/frame` re-checks: session live, share there, not expired, not revoked. Not shared and missing look the same.
- Changing the relay's main domain voids every passkey, so a second hostname for the frames must be an added host.

## Owner decisions (2026-11-11)

1. Build and test on the owner's own relay; a work-hosted relay later.
2. Coworker login: Google sign-in (OAuth/OIDC) with two-factor, or riding the Claude login if that proves possible.
3. PHI: do NOT block or scan. No PHI scan, no required tick, no BAA switch; at most a quiet notice in docs.
4. Sharing: "everyone at the company" is allowed (all behind the org login; never public). Named people too.
5. Expiry: 30 days by default; the sharer can extend it.
