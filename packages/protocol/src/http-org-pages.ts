// The org-pages app routes of the route table (http.ts spreads them into `routes`; kept here so http.ts stays under its size limit).
import type { RouteDef } from './http.ts'
import { BridgePageLinks, PageInfo, PageLink, PageList, PageOwnerAction } from './org-pages.ts'

export const orgPageRouteDefs = {
  bridgePageLinks: {
    method: 'POST',
    path: '/bridge/page-links',
    auth: 'bridge-sig',
    req: BridgePageLinks,
    note: "one thread's share links: list answers BridgePageLinksList, make a PageLink, stop {stopped}. 403 off (PUBLIC_PAGE_LINKS=0); 409 changed; 410 not_found | gone | ended; 413 too_large; 507 pages_full. Never 404: that is a relay without this route",
  },
  pageLinks: {
    method: 'GET',
    path: '/api/page-links',
    auth: 'session',
    res: PageLink.array(),
    note: 'Active links, for the owner only.',
  },
  openSharedPage: {
    method: 'POST',
    path: '/s/:token',
    auth: 'none',
    note: 'A correct password sets a cookie for this link and returns to the page.',
  },
  sharedPage: {
    method: 'GET',
    path: '/s/:token',
    auth: 'none',
    note: 'A frozen page under PAGE_CSP; a shared PDF as itself, any other file as a page with a Download button (?download). Missing, ended and disabled links all answer 404.',
  },
  pagesList: {
    method: 'GET',
    path: '/api/pages',
    auth: 'session',
    res: PageList,
    note: "every page, newest change first, with its versions, its stored share and how full the store is; ?thread=<id> one thread's pages only (400 bad_request for a malformed id)",
  },
  pageGet: {
    method: 'GET',
    path: '/api/pages/:id',
    auth: 'session',
    res: PageInfo,
    note: '404 not_found (missing and malformed look the same)',
  },
  pageShare: {
    method: 'POST',
    path: '/api/pages/:id/share',
    auth: 'session',
    req: PageOwnerAction,
    res: PageInfo.or(PageLink),
    note: "page.share, signed by the session's pinned device (osig, fresh ts, single-use nonce); session + CSRF. Makes or replaces the share (extend = share again); expires_at left out = 30 days, null = until unshared. For link scope the signed version and thread are required, id may name a file in a chat (media). 400 bad_request | stale, 401 bad_signature, 403 wrong_device, 404 not_found, 409 replay",
  },
  pageUnshare: {
    method: 'POST',
    path: '/api/pages/:id/unshare',
    auth: 'session',
    req: PageOwnerAction,
    res: PageInfo,
    note: 'page.unshare, signed as page.share is; ends the share at once',
  },
  pageCurrent: {
    method: 'POST',
    path: '/api/pages/:id/current',
    auth: 'session',
    req: PageOwnerAction,
    res: PageInfo,
    note: 'page.current {hash}, signed as page.share is: restores a kept version as the current one; 404 not_found for a hash this page does not keep',
  },
  pageDelete: {
    method: 'DELETE',
    path: '/api/pages/:id',
    auth: 'session',
    req: PageOwnerAction,
    note: 'page.delete, signed as page.share is: the page, every version and its share go; 204',
  },
  pageOpen: {
    method: 'GET',
    path: '/p/:id',
    auth: 'session',
    note: "the page's link. Phase 1: a small trusted wrapper page (app CSP plus the hash of its one inline script) that frames /p/:id/frame, for the owner's session (the viewer shell and sign-in come in phase 3); 404 otherwise",
  },
  pageFrame: {
    method: 'GET',
    path: '/p/:id/frame',
    auth: 'session',
    note: 'the current version (or ?v=<hash>, one the page keeps) as text/html under PAGE_CSP with the link script (FRAME_LINK_SCRIPT) at its start, Cache-Control private, no-store; 404 not_found for missing, malformed or not kept, all identical',
  },
  pageDownload: {
    method: 'GET',
    path: '/p/:id/download',
    auth: 'session',
    note: 'the current version as an attachment (.html, the bytes as published) under LOCKED_PAGE_CSP, Cache-Control private, no-store; 404 not_found for missing or malformed, same as the frame',
  },
} as const satisfies Record<string, RouteDef>
