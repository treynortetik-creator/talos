// The Gmail Apps Script (spec 7.6), shipped as a template. The rendered text holds a one-time claim code, never a
// live signing secret. Differences from the spec text, all behaviour-neutral: the `whsec_` prefix is stripped by
// position instead of by a regex naming it (so the rendered script contains no `whsec_` at all), and the template is
// rendered by `renderGmailScript`, which escapes every value into a JS string literal.

const TEMPLATE = `/** Talos Inbox: Gmail → your Talos relay. Paste into a new Apps Script project, then Run ▸ install. */
const TALOS = {
  HOOK_URL: '{{HOOK_URL}}', // https://<host>/hook/gmail/<connection_id>
  CLAIM_CODE: '{{CLAIM_CODE}}', // single use; useless after install
  QUERY: '{{QUERY}}', // default: in:inbox category:primary
  FORWARD_LABEL: '{{FORWARD_LABEL}}', // default: Talos/Inbound ('' = off)
  EVERY_MINUTES: 5,
  PAGE: 40,
  MAX_PAGES: 5,
  CHUNK: 50,
  PREVIEW_CHARS: 300,
  FULL_CHARS: 4000,
  LABEL_PAGES: 2, // the label search has no cursor: its 80 newest conversations each run
  FWD_KEEP: 400, // recent ids kept even when they leave the label scan
  GAP_PAGES: 2, // pages of each run kept for the backlog while there is one, so a busy inbox cannot starve it
  DEDUP_DAYS: 7, // how long the relay remembers a message id (DEDUP_TTL_MS): a gap older than this is dropped
  GAPS_KEEP: 20, // unread stretches of the inbox remembered (a long outage's backlog, read over the next runs)
}
function install() {
  claim_()
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'tick')
    .forEach((t) => ScriptApp.deleteTrigger(t))
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(TALOS.EVERY_MINUTES).create()
  const p = PropertiesService.getScriptProperties()
  if (!p.getProperty('TALOS_CURSOR')) p.setProperty('TALOS_CURSOR', String(Math.floor(Date.now() / 1000) - 3600))
  tick()
  console.log('Talos: installed. New mail shows up within ' + TALOS.EVERY_MINUTES + ' minutes.')
}
function uninstall() {
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t))
  PropertiesService.getScriptProperties().deleteAllProperties()
  console.log('Talos: removed. Delete the connection in the app too.')
}
function claim_() {
  const p = PropertiesService.getScriptProperties()
  if (p.getProperty('TALOS_SECRET')) return
  const r = UrlFetchApp.fetch(TALOS.HOOK_URL + '/claim', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ claim_code: TALOS.CLAIM_CODE }),
    muteHttpExceptions: true,
  })
  if (r.getResponseCode() !== 200)
    throw new Error('Talos: claim failed (' + r.getResponseCode() + '). Make a fresh script in the app.')
  p.setProperty('TALOS_SECRET', JSON.parse(r.getContentText()).secret)
}
function tick() {
  const lock = LockService.getScriptLock()
  if (!lock.tryLock(5000)) return
  try {
    const p = PropertiesService.getScriptProperties()
    const secret = p.getProperty('TALOS_SECRET')
    if (!secret) throw new Error('Talos: not installed. Run install.')
    const cursor = Number(p.getProperty('TALOS_CURSOR') || 0)
    // The original property is the first page, including on older installations.
    const fwdKey = (page) => page ? 'TALOS_FWD_SENT_' + page : 'TALOS_FWD_SENT'
    const seeding = p.getProperty(fwdKey(0)) === null
    const pageCount = Number(p.getProperty('TALOS_FWD_PAGES') || 1)
    const sentFwd = new Set()
    for (let page = 0; page < pageCount; page++) {
      try {
        const ids = JSON.parse(p.getProperty(fwdKey(page)) || '[]')
        if (Array.isArray(ids)) ids.forEach((id) => sentFwd.add(id))
      } catch (e) {}
    }
    // stretches of the inbox a run had no room to read: [after, up to, threads of it already read]. Search returns the newest
    // threads first, so a run over 200 threads reads the newest 200, moves the cursor on, and remembers what is left here;
    // the next runs read it, newest first again, a share of each run's pages at a time. A stretch older than the relay's dedup
    // memory is let go, and the owner is told once (dropped, below).
    let gaps = []
    try {
      gaps = JSON.parse(p.getProperty('TALOS_GAPS') || '[]')
    } catch (e) {}
    const dropped = [] // stretches let go as too old: reported to the Inbox once, by the first POST of this run
    gaps = Array.isArray(gaps)
      ? gaps.filter((g) => Array.isArray(g) && g.length === 3 && g.every((n) => isFinite(n)) && g[0] < g[1])
      : []
    // older than the relay's dedup memory: re-reading what was sent is no longer harmless, so the stretch is let go (and said)
    gaps = gaps.filter((g) => {
      if (g[1] >= Math.floor(Date.now() / 1000) - TALOS.DEDUP_DAYS * 86400) return true
      dropped.push(g)
      return false
    })
    const items = []
    const taken = {}
    const visibleFwd = new Set()
    let max = cursor
    let pagesLeft = TALOS.MAX_PAGES // one run's inbox work: at most MAX_PAGES x PAGE threads, however big the backlog
    const addLabel = (query) => {
      // the label has no cursor, so it reads fewer pages each run: what is labelled is found while it is among the label's
      // LABEL_PAGES x PAGE newest conversations. A long label fills every page each run, and its newest (what was just
      // labelled) always comes first
      for (let page = 0; page < TALOS.LABEL_PAGES; page++) {
        const threads = GmailApp.search(query, page * TALOS.PAGE, TALOS.PAGE)
        threads.forEach((t) => addThread(t, true, 0, 0, false))
        if (threads.length < TALOS.PAGE) return
      }
    }
    // reads the inbox mail dated after lo (and up to hi, when given), newest first, skipping the first skip threads,
    // while the run has pages left (the newest mail leaves reserve of them for the gaps). Returns what is left unread as a gap, or null when the range was read to its end.
    const addRange = (lo, hi, skip, fresh, reserve) => {
      const query = TALOS.QUERY + ' after:' + lo + (hi === null ? '' : ' before:' + (hi + 1))
      let rest = [lo, hi === null ? Math.floor(Date.now() / 1000) : hi, skip]
      // Resuming at an offset (skip > 0): a thread of the unread rest that got a reply since the last run moved to the top of
      // the list, above the offset, and its older mail would never be read. So a resumed run first re-reads the top page
      // (page -1); what it read before is dropped by the relay's dedup.
      for (let page = skip > 0 ? -1 : 0; pagesLeft > reserve; page++) {
        pagesLeft--
        const threads = GmailApp.search(query, page < 0 ? 0 : skip + page * TALOS.PAGE, TALOS.PAGE)
        threads.forEach((t) => addThread(t, false, lo, hi, fresh))
        if (threads.length < TALOS.PAGE) return null
        if (page < 0) continue
        // the threads still unread are older than the last one read, so their mail is dated at or before its last message
        const last = Math.floor(threads[threads.length - 1].getLastMessageDate().getTime() / 1000)
        rest = last < rest[1] ? [lo, last, 0] : [lo, rest[1], rest[2] + TALOS.PAGE]
      }
      return rest
    }
    // A thread is read whole, so what the owner wrote in it is there too: a reply of theirs is not new mail. Mail they sent to
    // themselves, or that carries the Inbox label, still counts; so does everything when the search itself asks for sent mail.
    let mine = null // the account's own addresses, read once a run
    let wantsSent = false
    const ownReply = (m) => {
      if (m.isInInbox()) return false
      if (!mine) {
        mine = [Session.getActiveUser().getEmail()].concat(GmailApp.getAliases())
        wantsSent = asksForSent_(TALOS.QUERY, mine)
      }
      if (wantsSent || !hasOwn_(m.getFrom(), mine)) return false
      const toSelf = [m.getTo(), m.getCc(), m.getBcc()].some((list) => hasOwn_(list, mine))
      return !toSelf
    }
    const addThread = (t, full, lo, hi, fresh) => {
      t.getMessages().forEach((m) => {
        const at = Math.floor(m.getDate().getTime() / 1000)
        if (m.isInTrash() || m.isDraft()) return
        // outside this range the message is another range's (or already sent): it is not marked taken here
        if (!full && (at < lo || (hi !== null && at > hi) || ownReply(m))) return
        const id = m.getId()
        // the label search runs first, and every labelled message is taken, sent now or before: a labelled message is never
        // sent as an inbox preview (it would come under its own key, a second notification)
        if (taken[id]) return
        taken[id] = true
        if (full) {
          visibleFwd.add(id)
          if (seeding || sentFwd.has(id)) return
        }
        const body = m.getPlainBody() || ''
        items.push({
          message_id: m.getId(),
          thread_id: t.getId(),
          from: m.getFrom(),
          to: m.getTo(),
          subject: m.getSubject(),
          date: m.getDate().toISOString(),
          unread: m.isUnread(),
          starred: m.isStarred(),
          labels: t.getLabels().map((l) => l.getName()),
          forwarded: full,
          text: body.slice(0, full ? TALOS.FULL_CHARS : TALOS.PREVIEW_CHARS),
          link: 'https://mail.google.com/mail/u/0/#all/' + t.getId(),
        })
        if (fresh && at > max) max = at
      })
    }
    // the newest mail first, then the remembered gaps, until the run's pages are used
    let left = gaps // what is still unread when this run ends
    let caughtUp = false // the newest stretch was read to its end
    const addInbox = () => {
      left = []
      const newGap = addRange(cursor - 120, null, 0, true, gaps.length ? TALOS.GAP_PAGES : 0) // 2-minute overlap; the relay dedups on message_id
      if (newGap) left.push(newGap)
      caughtUp = !newGap
      gaps.forEach((g) => {
        const rest = pagesLeft > 0 ? addRange(g[0], g[1], g[2], false, 0) : g
        if (rest) left.push(rest)
      })
      // a gap inside one already kept adds nothing: that one will read it (a busy inbox would pile up near copies otherwise).
      // Only a gap not yet resumed: one resumed at an offset re-reads just its top page, so what lies between would fall out
      if (newGap && left.some((g) => g !== newGap && g[2] === 0 && g[0] <= newGap[0] && g[1] >= newGap[1]))
        left.splice(left.indexOf(newGap), 1)
      // over GAPS_KEEP: join the two neighbours with the least mail between them (that stretch is read again; the relay's dedup
      // absorbs what was already sent), never a far pair
      left.sort((a, b) => a[0] - b[0])
      while (left.length > TALOS.GAPS_KEEP) {
        let best = 0
        for (let i = 1; i < left.length - 1; i++) if (left[i + 1][0] - left[i][1] < left[best + 1][0] - left[best][1]) best = i
        left.splice(best, 2, [left[best][0], Math.max(left[best][1], left[best + 1][1]), 0])
      }
    }
    // the label first (RELAY-9): the relay keeps the first copy of a message, so the full one must come before any preview
    if (TALOS.FORWARD_LABEL) addLabel('label:"' + TALOS.FORWARD_LABEL + '"')
    addInbox()
    // Without this a quiet inbox keeps its cursor at the newest message, the 2-minute overlap keeps finding it, and once the
    // relay forgets its id (DEDUP_DAYS) it is sent again. The cursor moves on only to a day inside the relay's memory, so
    // mail that Gmail dates well before it arrives is still read, and a message that is read again is dropped by the relay.
    const nextCursor = () => (caughtUp ? Math.max(max, Math.floor(Date.now() / 1000) - (TALOS.DEDUP_DAYS - 1) * 86400) : max)
    const saveFwd = () => {
      if (seeding || Array.from(visibleFwd).some((id) => !sentFwd.has(id))) {
        const recent = Array.from(sentFwd).filter((id) => !visibleFwd.has(id)).slice(-TALOS.FWD_KEEP)
        const ids = recent.concat(Array.from(visibleFwd))
        // Gmail message ids are hexadecimal. Leave room for JSON delimiters in each 9 KB property.
        const pages = [[]]
        let size = 2
        for (const id of ids) {
          if (size + id.length + 3 > 8500) {
            pages.push([])
            size = 2
          }
          pages[pages.length - 1].push(id)
          size += id.length + 3
        }
        const updates = { TALOS_FWD_PAGES: String(pages.length) }
        pages.forEach((ids, i) => { updates[fwdKey(i)] = JSON.stringify(ids) })
        for (let i = pages.length; i < pageCount; i++) updates[fwdKey(i)] = '[]'
        p.setProperties(updates)
      }
      p.setProperty('TALOS_GAPS', JSON.stringify(left))
    }
    // told to the Inbox with the first POST (an empty one when there is no mail): the stretch dropped as too old, by date
    const skipped = dropped.length
      ? {
          from: new Date(Math.min.apply(null, dropped.map((g) => g[0])) * 1000).toISOString().slice(0, 10),
          to: new Date(Math.max.apply(null, dropped.map((g) => g[1])) * 1000).toISOString().slice(0, 10),
        }
      : null
    if (!items.length && !skipped) {
      p.setProperty('TALOS_CURSOR', String(nextCursor()))
      saveFwd()
      return
    }
    const account = Session.getActiveUser().getEmail()
    for (let i = 0; i < Math.max(items.length, 1); i += TALOS.CHUNK) {
      // ≤50 items per POST keeps bodies well under 1 MB
      const payload = JSON.stringify({
        v: 1,
        account: account,
        truncated: false, // a run with no room for the rest reads it next time; only a stretch let go is reported, as skipped
        ...(skipped && i === 0 ? { skipped: skipped } : {}),
        items: items.slice(i, i + TALOS.CHUNK),
      })
      const code = post_(payload, secret)
      if (code < 200 || code >= 300) {
        console.warn('Talos: relay answered ' + code + '; retrying next run.')
        return
      }
    }
    p.setProperty('TALOS_CURSOR', String(nextCursor())) // only after every chunk landed
    saveFwd()
  } finally {
    lock.releaseLock()
  }
}
/** Whether an address list ('"Name" <a@b.c>, d@e.f') holds one of the addresses in mine. Names do not count. */
function hasOwn_(list, mine) {
  // Gmail ignores the dots in its own addresses
  const same = (address) => {
    const [name, domain] = address.trim().toLowerCase().split('@')
    if (domain !== 'gmail.com' && domain !== 'googlemail.com') return name + '@' + domain
    return name.split('.').join('') + '@gmail.com'
  }
  const own = mine.filter(Boolean).map(same)
  return String(list || '')
    .replace(/"[^"]*"/g, '') // a quoted name can hold a comma, or an address
    .split(',')
    .map((one) => same(one.slice(one.lastIndexOf('<') + 1).split('>')[0]))
    .some((a) => own.includes(a) || own.includes(a.replace(/[+][^@]*/, ''))) // mail to me+tag@ is mail to me@
}
/** Whether a Gmail search asks for sent mail (in:sent, in:anywhere, from:me, ...) and does not also rule it out (-from:me). */
function asksForSent_(query, mine) {
  // Each term is 1 (asks for sent mail), -1 (rules it out) or 0 (says nothing of it). A minus is carried down to the single
  // terms, where it also swaps "all of" and "any of": -(from:me subject:x) rules out only some sent mail, so it is 0.
  let i = 0
  let depth = 0 // how many terms and brackets are open here
  const blank = () => i < query.length && !query[i].trim()
  const word = () => {
    const start = i
    while (i < query.length && !blank() && !'(){}"'.includes(query[i])) i++
    return query.slice(start, i)
  }
  const value = (op, text, not) => {
    const v = text.trim().toLowerCase()
    const sent =
      op === 'from'
        ? v === 'me' || hasOwn_(v, mine)
        : (v === 'sent' && ['in', 'is', 'label'].includes(op)) || (v === 'anywhere' && op === 'in')
    return sent ? (not ? -1 : 1) : 0
  }
  // one term; op is the operator it belongs to: from:(a OR me) is the terms a and me of from
  const term = (op, not) => {
    while (blank()) i++
    const c = query[i]
    if (c === '-' || c === '+') {
      i++
      return i < query.length && !blank() ? term(op, c === '-' ? !not : not) : 0
    }
    if (c === '(' || c === '{') {
      i++
      return group(op, not, c === '{')
    }
    if (c === '"') {
      const end = query.indexOf('"', i + 1)
      const text = query.slice(i + 1, end < 0 ? query.length : end)
      i = end < 0 ? query.length : end + 1
      return value(op, text, not)
    }
    const start = i
    const text = word()
    const colon = op ? -1 : text.indexOf(':')
    if (colon < 1) return value(op, text, not)
    i = start + colon + 1
    return term(text.slice(0, colon).toLowerCase(), not)
  }
  // terms up to the closing bracket: all of them must hold, any of them in {} and around OR
  const group = (op, not, any) => {
    const every = (a, b) => (a < 0 || b < 0 ? -1 : Math.max(a, b))
    const either = (a, b) => Math.max(a, b)
    const and = not ? either : every
    const or = not ? every : either
    const terms = []
    let join = false
    let flip = false
    while (i < query.length) {
      if (blank()) {
        i++
        continue
      }
      if (query[i] === ')' || query[i] === '}') {
        i++
        if (depth) break
        continue // closes nothing
      }
      const start = i
      const next = word()
      if (next === 'OR' || next === 'AND' || next === 'NOT') {
        if (next === 'OR') join = true
        if (next === 'NOT') flip = true
        continue
      }
      i = start
      depth++
      const v = term(op, flip ? !not : not)
      depth--
      terms.push(join && terms.length ? or(terms.pop(), v) : v)
      join = flip = false
    }
    return terms.length ? terms.reduce(any ? or : and) : 0
  }
  return group('', false, false) > 0
}
function post_(payload, secret) {
  const id = 'gm_' + Utilities.getUuid()
  const ts = String(Math.floor(Date.now() / 1000))
  const key = Utilities.base64Decode(secret.slice(secret.indexOf('_') + 1)) // drop the "<prefix>_" the relay adds
  const mac = Utilities.computeHmacSignature(
    Utilities.MacAlgorithm.HMAC_SHA_256,
    Utilities.newBlob(id + '.' + ts + '.' + payload).getBytes(),
    key,
  )
  return UrlFetchApp.fetch(TALOS.HOOK_URL, {
    method: 'post',
    contentType: 'application/json; charset=utf-8',
    payload: Utilities.newBlob(payload).getBytes(),
    muteHttpExceptions: true,
    headers: { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': 'v1,' + Utilities.base64Encode(mac) },
  }).getResponseCode()
}
`

/** A JS single-quoted string literal for arbitrary text (no raw quotes, backslashes, line breaks or `</`). */
export function jsLiteral(value: string): string {
  const body = value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`)
    .replace(/</g, '\\x3C')
  return `'${body}'`
}

export type GmailScriptVars = {
  hookUrl: string
  claimCode: string
  /** Default `in:inbox category:primary`. */
  query?: string
  /** Default `Talos/Inbound`; '' turns forwarding off. */
  forwardLabel?: string
}

export const DEFAULT_QUERY = 'in:inbox category:primary'
export const DEFAULT_FORWARD_LABEL = 'Talos/Inbound'
/** The longest search and forward label a script takes. The setup fields and the wizard's messages use the same limits. */
export const MAX_QUERY = 300
export const MAX_FORWARD_LABEL = 100

export function renderGmailScript(vars: GmailScriptVars): string {
  let url: URL
  try {
    url = new URL(vars.hookUrl)
  } catch {
    throw new Error('hookUrl is not a URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('hookUrl must be http(s)')
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(vars.claimCode)) throw new Error('claimCode has an unexpected shape')
  const query = vars.query ?? DEFAULT_QUERY
  const label = vars.forwardLabel ?? DEFAULT_FORWARD_LABEL
  if (query.length > MAX_QUERY || label.length > MAX_FORWARD_LABEL) throw new Error('query or forward label too long')
  const values: Record<string, string> = {
    HOOK_URL: vars.hookUrl,
    CLAIM_CODE: vars.claimCode,
    QUERY: query,
    FORWARD_LABEL: label,
  }
  return TEMPLATE.replace(/'\{\{(HOOK_URL|CLAIM_CODE|QUERY|FORWARD_LABEL)\}\}'/g, (_m, k: string) =>
    jsLiteral(values[k] as string),
  )
}

/** The unrendered template (placeholders intact). */
export const GMAIL_SCRIPT_TEMPLATE = TEMPLATE
