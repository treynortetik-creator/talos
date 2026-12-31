// Org pages, phase 1 (docs/ORG-PAGES-SPEC.md, and its "Owner decisions"): an agent publishes an HTML page from a thread; the
// relay keeps it, versioned, past the 7-day media buffer, and serves it to the owner's own logged-in devices in the sandbox
// every agent page runs in. A public link opens one frozen version. Company shares wait for viewer sign-in
// (phase 3). The agent publishes and updates, and may share by link once the owner said yes on a card (bridge page-share.ts); restore,
// delete and company shares are owner frames, signed by the device key.
import { z } from 'zod'
import { CardId, DeviceId, IsoTs, MediaId, PageId, ThreadId } from './ids.ts'

const KIB = 1024
const MIB = KIB * KIB

/** One list of every cap, so the bridge, the relay and the app read the same numbers. */
export const PAGE_LIMITS = {
  /** One version's HTML (UTF-8). */
  versionBytes: 10 * MIB,
  /** Versions kept per page: the 11th drops the oldest (never the current or linked version). */
  versionsPerPage: 10,
  titleChars: 200,
  /** Default relay-wide caps (env PAGES_MAX_MB / PAGES_MAX, clamped); past either a publish is refused with 507 pages_full. */
  totalMb: 500,
  pages: 500,
  /** A share ends this many days after it was made, unless the owner gave another end (or none). */
  shareDefaultDays: 30,
  /** People a share may name. */
  shareEmails: 200,
} as const

/** The payload key of the bridge's own card "Share ... by link?" (bridge page-share.ts). An agent's card cannot carry it. */
export const PAGE_SHARE_PAYLOAD_KEY = 'page_share'
/** That card's field with the password: shown on the card, left out of every notification (card-words.ts). */
export const PAGE_SHARE_PASSWORD_FIELD = 'link_password'
export const isPageShareCard = (card: { payload?: unknown }): boolean => {
  const mark = (card.payload as Record<string, unknown> | null | undefined)?.[PAGE_SHARE_PAYLOAD_KEY]
  return typeof mark === 'object' && mark !== null
}

/** A version is named by the SHA-256 of its bytes: immutable, and the same bytes twice are one version. */
export const PageHash = z.string().regex(/^[0-9a-f]{64}$/)

export const PageTitle = z
  .string()
  .min(1)
  .max(PAGE_LIMITS.titleChars)
  // one line of visible text: no control characters
  .refine((t) => ![...t].some((ch) => (ch.codePointAt(0) as number) < 0x20 || ch === '\u007f'), 'one line, no controls')

// ---- publish (the bridge, signed with its key) ---------------------------------------------------------------------------

/**
 * `POST /bridge/pages?thread_id=&title=[&page_id=]`, the body the page's HTML bytes (`text/html; charset=utf-8`). The query is
 * signed with the request (the bridge signature covers the path and query), so the relay stores only what the Mac asked for.
 * With `page_id`, a new version of that page, and only a page the same thread published (any other is `not_found`).
 */
export const PagePublishQuery = z.strictObject({
  thread_id: ThreadId,
  title: PageTitle,
  page_id: PageId.optional(),
})
export type PagePublishQueryT = z.infer<typeof PagePublishQuery>

export const PagePublished = z.strictObject({
  page_id: PageId,
  /** The version now current (its hash). */
  version: PageHash,
  /** The bytes were already the current version: the page did not change. False when an older version became current again. */
  unchanged: z.boolean(),
  /** Where the owner opens it (signed in): the private link. */
  owner_url: z.string().url(),
})
export type PagePublishedT = z.infer<typeof PagePublished>

/**
 * What a thread's message carries about a page publish_page put there (`Message.page`): which page and version. No link: the
 * app builds `/p/<page_id>` itself, so a message can never point the owner's Open somewhere else (a thread session may mint
 * this field). Nothing that changes later (versions, share) is in it either: the app reads those from GET /api/pages/:id
 * when it shows the card, so a thread's history never holds a stale share.
 */
export const PageRef = z.strictObject({
  page_id: PageId,
  title: PageTitle,
  version: PageHash,
})
export type PageRefT = z.infer<typeof PageRef>

// ---- public links and company shares ------------------------------------------------------------------

export const PAGE_PASSWORD_FEATURE = 'page_password/1'
export const PAGE_LINKS_FEATURE = 'page_links/1'

export function pagePasswordForm(error?: 'limit' | 'wrong' | 'empty') {
  const message =
    error &&
    {
      limit: 'Too many tries. Try again in 15 minutes.',
      wrong: 'That password didn’t work. Try again.',
      empty: 'Enter a password.',
    }[error]
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Protected page</title><style>
body{font:1rem/1.5 system-ui;margin:0 auto;padding:16vh 1.5rem;max-width:22rem;background:white;color:#202323}
input,button{box-sizing:border-box;font:inherit;width:100%;padding:.7rem;border:1px solid #999;border-radius:.5rem;margin-top:1rem}
button{background:#203f38;color:white;border:none;cursor:pointer}p{color:#983322}
</style><form method="post"><label>This page is protected. Enter the password you were given.
<input name="password" type="password" autocomplete="current-password" maxlength="256" required></label>
${message ? `<p role="alert">${message}</p>` : ''}<button>Open</button></form></html>`
}

/** What a shared link shows for a file a browser does not open itself: its name, its size and a button. Every value is escaped by the caller. */
export function sharedFilePage(name: string, size: string) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${name}</title><style>
body{font:1rem/1.5 system-ui;margin:0 auto;padding:16vh 1.5rem;max-width:22rem;background:white;color:#202323}
h1{font-size:1.25rem;line-height:1.35;margin:0;overflow-wrap:anywhere}p{margin:.35rem 0 0;color:#5a6160}
a{display:block;padding:.7rem;border-radius:.5rem;margin-top:1.5rem;background:#203f38;color:white;text-align:center;text-decoration:none}
</style><h1>${name}</h1><p>${size}</p><a href="?download" download>Download</a></html>`
}

// Link details travel only on the owner's link routes. Older readers keep their strict PageInfo shape.
export const PageLink = z.strictObject({
  page_id: PageId,
  media_id: MediaId.nullable(),
  title: PageTitle,
  version: PageHash,
  shared_at: IsoTs,
  expires_at: IsoTs.nullable(),
  url: z.string().url(),
  protected: z.literal(true).optional(),
})
export type PageLinkT = z.infer<typeof PageLink>

const PageLinkPassword = z
  .string()
  .max(256)
  .regex(/^[^\r\n]*\S[^\r\n]*$/)

/**
 * `POST /bridge/page-links`: the links of ONE thread's pages, asked by the Mac (share_page). `make` only after the owner's yes; `once`
 * is the card's id, so asking twice gives the link already made, and never a second one. `list` with a page_id also says what that page is now.
 */
export const BridgePageLinks = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), thread_id: ThreadId, page_id: PageId.optional() }),
  z.strictObject({ action: z.literal('stop'), thread_id: ThreadId, page_id: PageId }),
  z.strictObject({
    action: z.literal('make'),
    thread_id: ThreadId,
    page_id: z.union([PageId, MediaId]),
    version: PageHash,
    password: PageLinkPassword.optional(),
    /** 0 = until it is turned off. */
    ends_days: z.number().int().min(0).max(365),
    once: CardId,
  }),
])
export type BridgePageLinksT = z.infer<typeof BridgePageLinks>
export const BridgePageLinksList = z.object({
  links: PageLink.array(),
  page: z.object({ title: PageTitle, version: PageHash }).optional(),
})
export const PageShareScope = z.enum(['people', 'org', 'link'])

export const PageShare = z.strictObject({
  scope: PageShareScope.exclude(['link']),
  /** `people`: who; `org`: empty (everyone at the company, behind the org sign-in). */
  emails: z.array(z.email().max(254)).max(PAGE_LIMITS.shareEmails),
  shared_at: IsoTs,
  /** When the share ends; null = until the owner unshares. The sweeper ends it then. */
  expires_at: IsoTs.nullable(),
})
export type PageShareT = z.infer<typeof PageShare>

// ---- what the owner's devices read --------------------------------------------------------------------------------------

export const PageVersion = z.strictObject({ hash: PageHash, bytes: z.number().int().nonnegative(), at: IsoTs })

export const PageInfo = z.strictObject({
  id: PageId,
  title: PageTitle,
  thread_id: ThreadId,
  created_at: IsoTs,
  updated_at: IsoTs,
  current: PageHash,
  /** Newest first. */
  versions: z.array(PageVersion).max(PAGE_LIMITS.versionsPerPage),
  share: PageShare.nullable(),
})
export type PageInfoT = z.infer<typeof PageInfo>

/** `GET /api/pages`: every page (newest change first) and how full the store is. */
export const PageList = z.strictObject({
  pages: z.array(PageInfo),
  used_bytes: z.number().int().nonnegative(),
  max_bytes: z.number().int().positive(),
  max_pages: z.number().int().positive(),
})

// ---- owner changes (device-signed) ---------------------------------------------------------------------------------------

const signed = {
  v: z.literal(1),
  device_id: DeviceId,
  page_id: PageId,
  ts: IsoTs,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  osig: z.string().length(86),
}

/**
 * The owner's changes to a page, each an owner frame signed by the device key (`signOwnerFrame`), fresh, single use, and for
 * the page in the path. `page.share` makes or replaces the share: to extend one, share again with a later (or no) end;
 * `expires_at` left out = PAGE_LIMITS.shareDefaultDays from now.
 */
export const PageOwnerAction = z.union([
  z.strictObject({
    ...signed,
    type: z.literal('page.share'),
    scope: z.literal('link'),
    page_id: z.union([PageId, MediaId]),
    thread_id: ThreadId,
    version: PageHash,
    password: PageLinkPassword.optional(),
    edit_link: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    expires_at: IsoTs.nullable().optional(),
  }),
  z.strictObject({
    ...signed,
    type: z.literal('page.share'),
    scope: PageShareScope.exclude(['link']),
    emails: z.array(z.email().max(254)).max(PAGE_LIMITS.shareEmails),
    expires_at: IsoTs.nullable().optional(),
  }),
  z.strictObject({ ...signed, type: z.literal('page.unshare'), scope: z.literal('link').optional() }),
  z.strictObject({ ...signed, type: z.literal('page.current'), hash: PageHash }),
  z.strictObject({ ...signed, type: z.literal('page.delete') }),
])
export type PageOwnerActionT = z.infer<typeof PageOwnerAction>

/** 507 past the relay's page caps: its own code, never the Mac's `storage_full`. */
export const PAGES_FULL = {
  error: 'pages_full',
  message: 'The relay has no room for more pages. Delete some old pages, then publish again.',
} as const
