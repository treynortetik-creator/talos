import { NormalizedEvent } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { GMAIL_SCRIPT_TEMPLATE } from '../../src/gmail/apps-script.ts'
import { getIntegration, renderGmailScript } from '../../src/index.ts'
import { newWebhookSecret, verifyStandard } from '../../src/standard-webhooks.ts'
import { makeGas, thread } from './gas-fake.ts'
import { conn, fixture, OTHER_SECRET, raw, SECRET, signedReq, stable } from './helpers.ts'

const gmail = getIntegration('gmail')
const VARS = {
  hookUrl: 'https://relay.example.com/hook/gmail/cn_aaaaaaaaaaaaaaaaaaaaaa',
  claimCode: 'cc_abcdefghijklmnopqrstuv',
}

describe('gmail verifier', () => {
  const body = fixture('gmail/fixtures/batch.json')
  it('is Standard Webhooks: valid, tampered, wrong secret, stale, rotated', async () => {
    const c = { secrets: [SECRET], extra: {} }
    expect((await gmail.verify(signedReq(body), c)).ok).toBe(true)
    expect((await gmail.verify({ ...signedReq(body), rawBody: new TextEncoder().encode(`${body} `) }, c)).ok).toBe(
      false,
    )
    expect((await gmail.verify(signedReq(body, OTHER_SECRET), c)).ok).toBe(false)
    expect((await gmail.verify(signedReq(body, SECRET, { tsS: 5 }), c)).ok).toBe(false)
    expect((await gmail.verify(signedReq(body), { secrets: [OTHER_SECRET, SECRET], extra: {} })).ok).toBe(true)
  })
})

describe('gmail normalizer', () => {
  const batch = fixture('gmail/fixtures/batch.json')
  it('turns the batch fixture into the expected events', async () => {
    const events = await gmail.normalize(raw(batch), conn({ integration: 'gmail', extra: { vips: 'vip@example.com' } }))
    expect(stable(events)).toMatchSnapshot()
    for (const e of events) expect(NormalizedEvent.safeParse(e).success).toBe(true)
  })
  it('drops a javascript: link and still yields the event', async () => {
    const events = await gmail.normalize(raw(batch), conn({ integration: 'gmail' }))
    const receipt = events.find((e) => e.title === 'Your receipt')
    expect(receipt).toBeDefined()
    expect(receipt?.url).toBeUndefined()
  })
  it('notes when the script had to skip mail, once per hour', async () => {
    const body = JSON.stringify({ v: 1, truncated: true, items: [] })
    const [a] = await gmail.normalize(raw(body, {}, Date.parse('2026-10-28T15:01:00Z')), conn())
    const [b] = await gmail.normalize(raw(body, {}, Date.parse('2026-10-28T15:50:00Z')), conn())
    expect(a?.title).toBe('Some mail was skipped')
    expect(a?.dedup_key).toBe(b?.dedup_key)
  })
  it('says once, in plain words, when the script let go of a stretch of old mail', async () => {
    const body = JSON.stringify({ v: 1, skipped: { from: '2026-10-01', to: '2026-10-03' }, items: [] })
    const [a] = await gmail.normalize(raw(body, {}, Date.parse('2026-10-28T15:01:00Z')), conn())
    const [b] = await gmail.normalize(raw(body, {}, Date.parse('2026-10-28T19:01:00Z')), conn())
    expect(a?.summary).toBe('Some older mail from 2026-10-01 to 2026-10-03 could not be read. Check Gmail for it.')
    expect(a?.dedup_key).toBe(b?.dedup_key)
    const bad = JSON.stringify({ v: 1, skipped: { from: '<b>x</b>', to: 'y' }, items: [] })
    expect(await gmail.normalize(raw(bad), conn())).toEqual([])
  })
  it('ignores junk', async () => {
    expect(await gmail.normalize(raw('nope'), conn())).toEqual([])
    expect(await gmail.normalize(raw('{"items":[1,null,{"message_id":5}]}'), conn())).toEqual([])
  })
  it('toggles: primary off keeps only VIP and forwarded mail', async () => {
    const c = conn({
      integration: 'gmail',
      extra: { vips: 'vip@example.com', 'filter:vips': '1', 'filter:primary': '0' },
    })
    const events = await gmail.normalize(raw(batch), c)
    const toggle = (await import('../../src/index.ts')).moduleExtras(gmail).toggle
    const kept = events.filter((e) => toggle?.('primary', false, e, c)).map((e) => e.title)
    expect(kept).toEqual(['Contract draft', 'Fwd: Flight confirmation'])
  })
})

describe('gmail Apps Script template', () => {
  it('renders with the claim code and no live secret', () => {
    const s = renderGmailScript(VARS)
    expect(s).toContain("CLAIM_CODE: 'cc_abcdefghijklmnopqrstuv'")
    expect(s).toContain("HOOK_URL: 'https://relay.example.com/hook/gmail/cn_aaaaaaaaaaaaaaaaaaaaaa'")
    expect(s).not.toContain('whsec_')
    expect(s).not.toContain('{{')
    expect(GMAIL_SCRIPT_TEMPLATE).not.toContain('whsec_')
  })
  it('escapes hostile query and label values into string literals', () => {
    const s = renderGmailScript({ ...VARS, query: "x'; evil(); //", forwardLabel: 'a\nb\\c</script>' })
    expect(s).toContain("QUERY: 'x\\'; evil(); //'")
    expect(s).toContain("FORWARD_LABEL: 'a\\nb\\\\c\\x3C/script>'")
    expect(() => makeGas({ script: s })).not.toThrow()
  })
  it('refuses a bad hook url or claim code', () => {
    expect(() => renderGmailScript({ ...VARS, hookUrl: 'javascript:alert(1)' })).toThrow()
    expect(() => renderGmailScript({ ...VARS, hookUrl: 'nope' })).toThrow()
    expect(() => renderGmailScript({ ...VARS, claimCode: "x'; y" })).toThrow()
  })
})

describe('gmail tick (the rendered script, run in a vm)', () => {
  const script = renderGmailScript(VARS)
  const secret = newWebhookSecret()
  // an installed script past its first run (TALOS_FWD_SENT exists: the first run only records what is labelled)
  const props = () => ({
    TALOS_SECRET: secret,
    TALOS_CURSOR: String(Math.floor(Date.now() / 1000) - 3600),
    TALOS_FWD_SENT: '[]',
  })
  const mainSearches = (g: ReturnType<typeof makeGas>) => g.searches.filter((s) => !s.query.startsWith('label:'))
  const post = (g: ReturnType<typeof makeGas>) => g.fetched.filter((f) => f.url === VARS.hookUrl)

  it('signs exactly the bytes it sends, for a non-ASCII subject', () => {
    const g = makeGas({
      script,
      props: props(),
      main: [thread(1, { subject: 'Réunion à 15 h — 会議 🎉', from: 'Zoë <zoe@example.com>' })],
    })
    g.tick()
    const [p] = post(g)
    expect(p).toBeDefined()
    expect(p?.body).toContain('Réunion à 15 h — 会議 🎉')
    const res = verifyStandard(
      { headers: p?.headers ?? {}, rawBody: p?.payload ?? new Uint8Array(), url: VARS.hookUrl, now: Date.now() },
      { secrets: [secret] },
    )
    expect(res.ok).toBe(true)
    expect(p?.headers['webhook-id']).toMatch(/^gm_/)
  })

  it('pages through 120 threads (4 searches) and sends 3 chunks, then moves the cursor', () => {
    const g = makeGas({ script, props: props(), main: Array.from({ length: 120 }, (_v, i) => thread(i)) })
    const before = g.props.get('TALOS_CURSOR')
    g.tick()
    expect(mainSearches(g).map((s) => s.start)).toEqual([0, 40, 80, 120])
    const sent = post(g).map((p) => JSON.parse(p.body) as { items: unknown[]; truncated: boolean })
    expect(sent.map((s) => s.items.length)).toEqual([50, 50, 20])
    expect(sent.every((s) => s.truncated === false)).toBe(true)
    expect(g.props.get('TALOS_CURSOR')).not.toBe(before)
  })

  it('250 threads: one run reads the newest 200 and never says mail was skipped', () => {
    const g = makeGas({ script, props: props(), main: Array.from({ length: 250 }, (_v, i) => thread(i)) })
    g.tick()
    expect(mainSearches(g)).toHaveLength(5)
    const sent = post(g).map((p) => JSON.parse(p.body) as { items: unknown[]; truncated: boolean })
    expect(sent.reduce((n, s) => n + s.items.length, 0)).toBe(200)
    expect(sent.every((s) => s.truncated === false)).toBe(true)
  })

  // an outage: threads 7 s apart over the last hour, the owner's mail script ran last an hour ago
  const spaced = (n: number, extra: Parameters<typeof thread>[1] = {}) =>
    Array.from({ length: n }, (_v, i) => thread(i, { date: new Date(Date.now() - 5_000 - i * 7_000), ...extra }))
  const ids = (g: ReturnType<typeof makeGas>) =>
    post(g).flatMap((p) =>
      (JSON.parse(p.body) as { items: Array<{ message_id: string }> }).items.map((i) => i.message_id),
    )

  it("450 threads after an outage: the next runs read the rest, each run within one run's cap, nothing skipped", () => {
    const main = spaced(450)
    const g = makeGas({ script, props: props(), main })
    const perRun: number[] = []
    const searchesPerRun: number[] = []
    for (let run = 0; run < 6; run++) {
      const before = ids(g).length
      const searchesBefore = mainSearches(g).length
      g.tick()
      perRun.push(ids(g).length - before)
      searchesPerRun.push(mainSearches(g).length - searchesBefore)
    }
    expect(new Set(ids(g))).toEqual(new Set(main.map((t) => `m${t.id.slice(1)}`)))
    expect(Math.max(...perRun)).toBeLessThanOrEqual(200 + 40) // the cap, plus the 2-minute overlap re-read
    expect(Math.max(...searchesPerRun)).toBeLessThanOrEqual(5)
    expect(post(g).every((p) => JSON.parse(p.body).truncated === false)).toBe(true)
    expect(g.props.get('TALOS_GAPS')).toBe('[]')
  })

  it('mail that arrives while a backlog is being read is delivered too', () => {
    const main = spaced(450)
    const g = makeGas({ script, props: props(), main })
    g.tick()
    const fresh = thread(900, { date: new Date(Date.now() + 1_000) })
    main.unshift(fresh)
    for (let run = 0; run < 6; run++) g.tick()
    expect(ids(g)).toContain('m900')
    expect(new Set(ids(g)).size).toBe(451)
  })

  it('threads bumped by a recent reply still get their older message read, and the runs end', () => {
    const main = spaced(450).map((t, i) =>
      i >= 100
        ? t
        : {
            ...t,
            messages: [
              ...t.messages,
              {
                id: `r${i}`,
                date: new Date(Date.now() - 1_000 - i),
                from: 'x@example.com',
                subject: 're',
                body: 'reply',
              },
            ],
          },
    )
    const g = makeGas({ script, props: props(), main })
    for (let run = 0; run < 12; run++) g.tick()
    const got = new Set(ids(g))
    for (let i = 0; i < 450; i++) expect(got.has(`m${i}`) && (i >= 100 || got.has(`r${i}`))).toBe(true)
    expect(g.props.get('TALOS_GAPS')).toBe('[]')
  })

  const bumped = (n: number) =>
    spaced(450).map((t, i) =>
      i >= n
        ? t
        : {
            ...t,
            messages: [
              ...t.messages,
              {
                id: `r${i}`,
                date: new Date(Date.now() - 1_000 - i),
                from: 'x@example.com',
                subject: 're',
                body: 'reply',
              },
            ],
          },
    )

  it('a thread of the unread rest that gets a reply while a gap is resumed at an offset still has its older mail read', () => {
    const main = bumped(250)
    const g = makeGas({ script, props: props(), main })
    g.tick()
    g.tick()
    const gaps = JSON.parse(g.props.get('TALOS_GAPS') ?? '[]') as number[][]
    expect(gaps.some((x) => (x[2] ?? 0) > 0)).toBe(true) // resumed at an offset: the bumped threads keep the range from shrinking
    expect(ids(g)).not.toContain('m400')
    // thread 400 (unread) gets a reply: it jumps to the top of the list, above the offset
    main[400]?.messages.push({
      id: 'r400',
      date: new Date(Date.now()),
      from: 'x@example.com',
      subject: 're',
      body: 'reply',
    })
    for (let run = 0; run < 12; run++) g.tick()
    expect(ids(g)).toContain('m400')
    for (let i = 0; i < 450; i++) expect(ids(g)).toContain(`m${i}`)
  })

  it('over 20 gaps, the two nearest neighbours are joined, never a far pair', () => {
    const now = Math.floor(Date.now() / 1000)
    // 24 stretches a day back, 1,000 s apart, except the 10th and 11th, 50 s apart; the mail itself is not there to read
    const gaps = Array.from({ length: 24 }, (_v, k) => {
      const lo = now - 86_400 + k * 1_000 + (k > 10 ? -950 : 0)
      return [lo, lo + 100, 0]
    })
    const g = makeGas({ script, props: { ...props(), TALOS_GAPS: JSON.stringify(gaps) }, main: spaced(450) })
    g.tick()
    const left = JSON.parse(g.props.get('TALOS_GAPS') ?? '[]') as number[][]
    expect(left.length).toBeLessThanOrEqual(20)
    const joined = left.filter((x) => (x[1] ?? 0) - (x[0] ?? 0) > 100)
    expect(joined.length).toBeGreaterThan(0)
    for (const x of left) if ((x[0] ?? 0) < now - 3_600) expect((x[1] ?? 0) - (x[0] ?? 0)).toBeLessThan(5_000)
    // the newest mail's own gap is not joined to a gap a day back
    expect(left.some((x) => (x[0] ?? 0) > now - 4_000)).toBe(true)
  })

  it("a gap older than the relay's 7 day dedup memory is not read again, and the owner is told once, by date", () => {
    const now = Math.floor(Date.now() / 1000)
    const old = [now - 9 * 86_400, now - 8 * 86_400, 0]
    const day = (t: number | undefined) => new Date((t ?? 0) * 1000).toISOString().slice(0, 10)
    const g = makeGas({ script, props: { ...props(), TALOS_GAPS: JSON.stringify([old]) }, main: spaced(5) })
    g.tick()
    expect(g.searches.some((s) => s.query.includes(`after:${old[0]}`))).toBe(false)
    expect(g.props.get('TALOS_GAPS')).toBe('[]')
    const sent = post(g).map((p) => JSON.parse(p.body) as { skipped?: { from: string; to: string }; items: unknown[] })
    expect(sent[0]?.skipped).toEqual({ from: day(old[0]), to: day(old[1]) })
    g.tick()
    expect(post(g).filter((p) => p.body.includes('"skipped"'))).toHaveLength(1)
  })

  it('the notice goes out even when there is no mail to send, and a failed post keeps it for the next run', () => {
    const now = Math.floor(Date.now() / 1000)
    const old = [now - 9 * 86_400, now - 8 * 86_400, 0]
    const g = makeGas({
      script,
      props: { ...props(), TALOS_GAPS: JSON.stringify([old]) },
      main: [],
      status: (n) => (n === 0 ? 500 : 200),
    })
    g.tick()
    expect(g.props.get('TALOS_GAPS')).toBe(JSON.stringify([old])) // not saved: the post failed
    g.tick()
    expect(post(g)).toHaveLength(2)
    expect(post(g)[1]?.body).toContain('"skipped"')
    expect(g.props.get('TALOS_GAPS')).toBe('[]')
  })

  it('a new gap inside a gap that is being resumed at an offset is kept (that gap re-reads only its top page)', () => {
    // 200 threads got a reply, all in one second; the gap being resumed ends in that second, so it cannot shrink
    const sec = Math.floor(Date.now() / 1000) - 2
    const main = spaced(450).map((t, i) =>
      i >= 200
        ? t
        : {
            ...t,
            messages: [
              ...t.messages,
              {
                id: `r${i}`,
                date: new Date(sec * 1000 + 500 - i),
                from: 'x@example.com',
                subject: 're',
                body: 'reply',
              },
            ],
          },
    )
    const cursor = Number(props().TALOS_CURSOR)
    const resumed = [cursor - 120 - 1_000, sec, 40]
    const g = makeGas({ script, props: { ...props(), TALOS_GAPS: JSON.stringify([resumed]) }, main })
    g.tick()
    const left = JSON.parse(g.props.get('TALOS_GAPS') ?? '[]') as number[][]
    expect(left.some((x) => x[0] === resumed[0] && (x[2] ?? 0) > 0)).toBe(true) // still resumed at an offset
    // the run's own newest-mail gap starts at cursor - 120: kept, not dropped as "inside" the other
    expect(left.some((x) => x[0] === cursor - 120)).toBe(true)
  })

  it('a quiet inbox moves the cursor on, so a seen message is never sent again after the relay forgets it', () => {
    const start = Date.now()
    const g = makeGas({
      script,
      props: props(),
      main: [thread(1, { date: new Date(start), subject: 'One message' })],
    })
    let seen = 0
    // a fake clock: the script's own Date.now, moved on, with the trigger firing at each stop; returns the ids sent then
    const tickAt = (now: number) => {
      g.run(`Date.now = () => ${now}`)
      g.tick()
      const fresh = post(g).slice(seen)
      seen += fresh.length
      return fresh.flatMap((p) =>
        (JSON.parse(p.body) as { items: Array<{ message_id: string }> }).items.map((i) => i.message_id),
      )
    }
    expect(tickAt(start)).toEqual(['m1'])
    // while the inbox is quiet the cursor stays inside the relay's memory, so a copy sent again then is dropped by the relay
    const day = 86_400_000
    for (let d = 1; d <= 12; d++) {
      const first = tickAt(start + d * day)
      const next = tickAt(start + d * day + 300_000)
      // from day 7 on (the relay has forgotten the id) nothing may come back
      if (d >= 7) expect([first, next]).toEqual([[], []])
    }
  })

  it('mail dated 2 hours before it arrives is still read after a quiet stretch', () => {
    const start = Date.now()
    const main = [thread(1, { date: new Date(start), subject: 'First' })]
    const g = makeGas({ script, props: props(), main })
    const tickAt = (now: number) => {
      g.run(`Date.now = () => ${now}`)
      g.tick()
    }
    tickAt(start)
    const hour = 3_600_000
    for (let h = 1; h <= 5; h++) tickAt(start + h * hour)
    // it arrives now, but Gmail dates it 2 hours back
    main.push(thread(2, { date: new Date(start + 3 * hour), subject: 'Late dated' }))
    tickAt(start + 5 * hour + 300_000)
    const sent = post(g).flatMap((p) =>
      (JSON.parse(p.body) as { items: Array<{ message_id: string }> }).items.map((i) => i.message_id),
    )
    expect(sent).toContain('m2')
  })

  it('a failed chunk leaves the cursor where it was and stops sending', () => {
    const g = makeGas({
      script,
      props: props(),
      main: Array.from({ length: 120 }, (_v, i) => thread(i)),
      status: (n) => (n === 1 ? 500 : 200),
    })
    const before = g.props.get('TALOS_CURSOR')
    g.tick()
    expect(post(g)).toHaveLength(2)
    expect(g.props.get('TALOS_CURSOR')).toBe(before)
  })

  it('a forwarded message goes out in full and flagged', () => {
    const long = 'x'.repeat(5000)
    const g = makeGas({
      script,
      props: props(),
      main: [thread(1, { body: long })],
      forwarded: [thread(2, { subject: 'Fwd: tickets', body: long }, ['Talos/Inbound'])],
    })
    g.tick()
    const items = post(g).flatMap(
      (p) => (JSON.parse(p.body) as { items: Array<{ forwarded: boolean; text: string; subject: string }> }).items,
    )
    const fwd = items.find((i) => i.subject === 'Fwd: tickets')
    const normal = items.find((i) => i.subject === 'Subject 1')
    expect(fwd).toMatchObject({ forwarded: true })
    expect(fwd?.text.length).toBe(4000)
    expect(normal).toMatchObject({ forwarded: false })
    expect(normal?.text.length).toBe(300)
    expect(g.searches.some((s) => s.query.startsWith('label:"Talos/Inbound"'))).toBe(true)
  })

  type Item = { message_id: string; forwarded: boolean; text: string }
  const items = (g: ReturnType<typeof makeGas>) =>
    post(g).flatMap((p) => (JSON.parse(p.body) as { items: Item[] }).items)

  // RELAY-9: the relay keeps the first copy of a message, and the inbox's 300-character preview used to go first
  it('a labelled message also in the inbox goes out once, in full: the label search runs first', () => {
    const t = thread(1, { body: 'y'.repeat(5000) }, ['Talos/Inbound'])
    const g = makeGas({ script, props: props(), main: [t], forwarded: [t] })
    g.tick()
    expect(g.searches[0]?.query.startsWith('label:"Talos/Inbound"')).toBe(true)
    expect(items(g)).toEqual([expect.objectContaining({ message_id: 'm1', forwarded: true })])
    expect(items(g)[0]?.text.length).toBe(4000)
  })

  // RELAY-8: labelling is the owner's act whenever the mail came; the label search had the inbox's cursor and date check
  it('older mail labelled by hand goes out in full, once: the label search has no cursor, and sent ids are remembered', () => {
    const old = thread(7, { date: new Date(Date.now() - 30 * 86_400_000), subject: 'Old receipt' }, ['Talos/Inbound'])
    const g = makeGas({ script, props: props(), main: [], forwarded: [old] })
    g.tick()
    const label = g.searches.find((s) => s.query.startsWith('label:'))
    expect(label?.query).toBe('label:"Talos/Inbound"')
    expect(items(g)).toEqual([expect.objectContaining({ message_id: 'm7', forwarded: true })])
    expect(JSON.parse(g.props.get('TALOS_FWD_SENT') ?? '[]')).toEqual(['m7'])
    // the next run sends nothing more for it
    g.fetched.length = 0
    g.tick()
    expect(post(g)).toHaveLength(0)
    // the inbox search keeps its cursor: an old inbox message is still not sent
    const h = makeGas({ script, props: props(), main: [thread(8, { date: new Date(Date.now() - 30 * 86_400_000) })] })
    h.tick()
    expect(post(h)).toHaveLength(0)
    expect(mainSearches(h)[0]?.query).toMatch(/ after:\d+$/)
  })

  it('a failed post remembers no labelled message as sent, and a long label never reports mail as skipped', () => {
    const g = makeGas({
      script,
      props: props(),
      forwarded: Array.from({ length: 250 }, (_v, i) => thread(i, {}, ['Talos/Inbound'])),
      status: () => 500,
    })
    g.tick()
    expect(g.props.get('TALOS_FWD_SENT')).toBe('[]')
    const ok = makeGas({ script, props: props(), forwarded: Array.from({ length: 250 }, (_v, i) => thread(i)) })
    ok.tick()
    const sent = post(ok).map((p) => JSON.parse(p.body) as { truncated: boolean })
    expect(sent.every((s) => s.truncated === false)).toBe(true)
    // the label reads 2 pages a run (no cursor): its 80 newest conversations
    expect(ok.searches.filter((s) => s.query.startsWith('label:')).map((s) => s.start)).toEqual([0, 40])
    expect(JSON.parse(ok.props.get('TALOS_FWD_SENT') ?? '[]')).toHaveLength(80)
  })

  // Opus review on 924d204f: a labelled message the label search had sent before came back next run as an inbox preview
  it('a labelled message still in the inbox is never previewed on a later run', () => {
    const t = thread(1, {}, ['Talos/Inbound'])
    const g = makeGas({ script, props: props(), main: [t], forwarded: [t] })
    g.tick()
    expect(items(g)).toEqual([expect.objectContaining({ message_id: 'm1', forwarded: true })])
    g.fetched.length = 0
    g.tick()
    expect(post(g)).toHaveLength(0)
  })

  it('the first run records what is labelled and sends none of it; then only newly labelled mail goes', () => {
    const fwd = [thread(1, {}, ['Talos/Inbound']), thread(2, {}, ['Talos/Inbound'])]
    const { TALOS_FWD_SENT: _drop, ...fresh } = props()
    const g = makeGas({ script, props: fresh, main: [...fwd, thread(3)], forwarded: fwd })
    g.tick()
    // the inbox mail goes; the labelled mail is recorded, neither sent in full nor previewed
    expect(items(g).map((i) => i.message_id)).toEqual(['m3'])
    expect(JSON.parse(g.props.get('TALOS_FWD_SENT') ?? '')).toEqual(['m1', 'm2'])
    // nothing labelled at all: the empty record is still kept, so the next run is not a first run again
    const none = makeGas({ script, props: fresh, main: [] })
    none.tick()
    expect(none.props.get('TALOS_FWD_SENT')).toBe('[]')
    // later a new message is labelled: it goes in full
    fwd.unshift(thread(9, { subject: 'Fwd: new' }, ['Talos/Inbound']))
    g.fetched.length = 0
    g.tick()
    // (the inbox's own 2-minute overlap sends m3 again, as before; the relay dedups it)
    expect(
      items(g)
        .filter((i) => i.forwarded)
        .map((i) => i.message_id),
    ).toEqual(['m9'])
    expect(items(g).some((i) => !i.forwarded && ['m1', 'm2', 'm9'].includes(i.message_id))).toBe(false)
  })

  it('a forwarded copy has its own dedup key, so mail labelled after its preview still comes in full', async () => {
    const body = JSON.stringify({
      v: 1,
      account: 'a@example.com',
      items: [
        { message_id: 'abc', from: 'x@example.com', subject: 's', text: 't', date: new Date().toISOString() },
        {
          message_id: 'abc',
          from: 'x@example.com',
          subject: 's',
          text: 't',
          date: new Date().toISOString(),
          forwarded: true,
        },
      ],
    })
    const evs = await gmail.normalize(raw(body), conn())
    expect(evs.map((e) => e.dedup_key)).toEqual(['gmail:abc', 'gmail:fwd:abc'])
  })

  it('claims once on install and stores the secret it is given', () => {
    const g = makeGas({ script, props: { TALOS_CURSOR: '1' }, main: [] })
    g.run('install()')
    expect(g.fetched[0]?.url).toBe(`${VARS.hookUrl}/claim`)
    expect(JSON.parse(g.fetched[0]?.body ?? '{}')).toEqual({ claim_code: VARS.claimCode })
    expect(g.props.get('TALOS_SECRET')).toBe('whsec_x')
  })
})

it('keeps pre-existing labelled messages silent on the tick after setup', () => {
  const forwarded = Array.from({ length: 5 }, (_, i) => ({
    id: 't' + i,
    messages: Array.from({ length: i === 4 ? 81 : 80 }, (_, j) => thread(i * 80 + j).messages[0]!),
  }))
  const g = makeGas({ script: renderGmailScript(VARS), forwarded, props: { TALOS_SECRET: SECRET } })
  g.run('install()')
  expect(g.fetched).toHaveLength(0)
  g.tick()
  expect(
    g.fetched.flatMap((post) => JSON.parse(post.body).items.map((item: { message_id: string }) => item.message_id)),
  ).toEqual([])
})
