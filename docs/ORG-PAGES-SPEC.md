# Org pages

The owner can share a single version by link. Company sharing still waits for sign-in.

**A "page" is an agent-made HTML file, kept on the relay past the 7-day buffer.** The numbers are in `PAGE_LIMITS`
(`packages/protocol/src/org-pages.ts`), the routes in `packages/protocol/src/http-org-pages.ts`.

## What is built

- **Agent publishes** with `publish_page`: a file, title and thread. The Mac uploads it signed, and the thread gets a page card. Private to the owner.
  No approval card: nobody else can see it. The same call with the page id makes a new version; the link stays the same.
- **The agent never shares.** Share, unshare, restore and delete need a device-signed owner frame.
- Versions are immutable and named by SHA-256. A re-upload of the current version's bytes is a no-op; an older kept version's bytes make it current again.
- `GET /p/:id` is a small trusted page that holds the frame, `GET /p/:id/frame` the page bytes with the sandbox policy, `GET /p/:id/download` the current
  version as an attachment under the locked policy. All three need the owner's session. A page that is missing and one that is not kept get the same answer.
- **The sandbox** (`PAGE_CSP`): `sandbox="allow-scripts"`, inline script and style only; images, media and fonts as `data:` or `blob:`; **no `connect-src`**, so no
  fetch, XHR or WebSocket. No forms, popups, downloads or top navigation. The page can't read the Talos cookie, storage, API or the shell around it.
  Everything has to be inline. **A page only knows its own contents.**
- Past the relay's caps (`PAGES_MAX_MB`, `PAGES_MAX`) a publish is refused with 507. A page stays until the owner deletes it; at expiry only the share ends.

## Share link

On their own server, the owner can choose **Share link** on a page or an HTML attachment (owner decision, 2026-12-28).
Anyone with the link can open that version without signing in. Later edits stay private. A link ends after 30 days unless
the owner picks 1 day, 7 days or Never. Deleting the page or its thread ends its link. Making another link gives it a new address.
**Settings → Share from other apps → Shared pages** lists active links.

- `PUBLIC_PAGE_LINKS=0` hides the controls and makes every `/s/` address return 404 while off. The default is 1.
- The relay advertises `page_links/1` to apps. The device signs `page.share` with scope `link`, the thread and the version hash.
  For an attachment, its media ID takes the place of the page ID and the relay keeps a copy until its last share ends. App views are excluded.
- The signed-in owner can recover links from `GET /api/page-links`. To end one, sign `page.unshare` with scope `link` and the page ID.
  The relay keeps a hash for lookup and an encrypted copy of each random token. The public view uses the same sandbox as a private page.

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
