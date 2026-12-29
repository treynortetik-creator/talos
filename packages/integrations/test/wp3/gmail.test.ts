import { describe, expect, it } from 'vitest'
import { getIntegration, renderGmailScript } from '../../src/index.ts'
import { newWebhookSecret, verifyStandard } from '../../src/standard-webhooks.ts'
import { makeGas, thread } from './gas-fake.ts'
import { conn, raw } from './helpers.ts'

const gmail = getIntegration('gmail')
const VARS = {
  hookUrl: 'https://relay.example.com/hook/gmail/cn_aaaaaaaaaaaaaaaaaaaaaa',
  claimCode: 'cc_abcdefghijklmnopqrstuv',
}

describe('gmail Apps Script template', () => {
  it('escapes hostile query and label values into string literals', () => {
    const s = renderGmailScript({ ...VARS, query: "x'; evil(); //", forwardLabel: 'a\nb\\c</script>' })
    expect(() => makeGas({ script: s })).not.toThrow()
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
  const post = (g: ReturnType<typeof makeGas>) => g.fetched.filter((f) => f.url === VARS.hookUrl)

  it('signs exactly the bytes it sends, for a non-ASCII subject', () => {
    const g = makeGas({
      script,
      props: props(),
      main: [thread(1, { subject: 'Réunion à 15 h — 会議 🎉', from: 'Zoë <zoe@example.com>' })],
    })
    g.tick()
    const [p] = post(g)
    expect(p?.body).toContain('Réunion à 15 h — 会議 🎉')
    const res = verifyStandard(
      { headers: p?.headers ?? {}, rawBody: p?.payload ?? new Uint8Array(), url: VARS.hookUrl, now: Date.now() },
      { secrets: [secret] },
    )
    expect(res.ok).toBe(true)
  })

  // an outage: threads 7 s apart over the last hour, the owner's mail script ran last an hour ago
  const spaced = (n: number) =>
    Array.from({ length: n }, (_, i) => thread(i, { date: new Date(Date.now() - 5_000 - i * 7_000) }))
  type Item = { message_id: string; forwarded: boolean; text: string }
  const items = (g: ReturnType<typeof makeGas>) =>
    post(g).flatMap((p) => (JSON.parse(p.body) as { items: Item[] }).items)
  const ids = (g: ReturnType<typeof makeGas>) => items(g).map((i) => i.message_id)

  it("450 threads after an outage: the next runs read the rest, each run within one run's cap, nothing skipped", () => {
    const main = spaced(450)
    // A reply moves a thread to the front while its original message belongs in the backlog.
    main.at(-1)?.messages.push({
      id: 'reply',
      date: new Date(Date.now() - 1000),
      from: 'x@example.com',
      subject: 're',
      body: 'reply',
    })
    const g = makeGas({ script, props: props(), main })
    const perRun: number[] = []
    for (let run = 0; run < 6; run++) {
      const before = ids(g).length
      g.tick()
      perRun.push(ids(g).length - before)
    }
    expect(new Set(ids(g))).toEqual(new Set(main.flatMap((t) => t.messages.map((m) => m.id))))
    expect(Math.max(...perRun)).toBeLessThanOrEqual(200 + 40) // the cap, plus the 2-minute overlap re-read
    expect(post(g).every((p) => JSON.parse(p.body).truncated === false)).toBe(true)
    expect(g.props.get('TALOS_GAPS')).toBe('[]')
  })

  it('a failed chunk leaves the cursor unchanged', () => {
    const g = makeGas({
      script,
      props: props(),
      main: Array.from({ length: 120 }, (_v, i) => thread(i)),
      status: (n) => (n === 1 ? 500 : 200),
    })
    const before = g.props.get('TALOS_CURSOR')
    g.tick()
    expect(ids(g)).toContain('m0')
    expect(g.props.get('TALOS_CURSOR')).toBe(before)
  })

  it.each([
    ['in:inbox', false],
    ['from:me', true],
    ['in:inbox OR from:(alias@example.org)', true],
  ] as const)('only sends own replies for explicit searches (%s)', (query, own) => {
    const conversation = thread(1, { id: 'answer', from: 'sam@example.com' })
    conversation.messages.unshift({
      id: 'mine',
      date: new Date(Date.now() - 60000),
      from: 'owner@example.com',
      subject: 'Lunch',
      body: 'My reply',
      inInbox: false,
    })
    const g = makeGas({
      script: renderGmailScript({ ...VARS, query }),
      props: props(),
      main: [conversation],
      aliases: ['alias@example.org'],
    })
    g.tick()
    expect(ids(g).sort()).toEqual(own ? ['answer', 'mine'] : ['answer'])
  })

  // RELAY-8: labelling is the owner's act whenever the mail came; the label search had the inbox's cursor and date check
  it('older mail labelled by hand goes out in full, once: the label search has no cursor, and sent ids are remembered', () => {
    const old = thread(7, { date: new Date(Date.now() - 30 * 86_400_000), subject: 'Old receipt' }, ['Talos/Inbound'])
    const g = makeGas({ script, props: props(), main: [], forwarded: [old] })
    g.tick()
    const label = g.searches.find((s) => s.startsWith('label:'))
    expect(label).toBe('label:"Talos/Inbound"')
    expect(items(g)).toEqual([expect.objectContaining({ message_id: 'm7', forwarded: true })])
    // the next run sends nothing more for it
    g.fetched.length = 0
    g.tick()
    expect(items(g)).toEqual([])
    // the inbox search keeps its cursor: an old inbox message is still not sent
    const h = makeGas({ script, props: props(), main: [thread(8, { date: new Date(Date.now() - 30 * 86_400_000) })] })
    h.tick()
    expect(post(h)).toHaveLength(0)
  })

  it('a failed post remembers no labelled message as sent', () => {
    const g = makeGas({ script, props: props(), forwarded: [thread(1, {}, ['Talos/Inbound'])], status: () => 500 })
    g.tick()
    expect(g.props.get('TALOS_FWD_SENT')).toBe('[]')
  })

  it('a forwarded copy has its own dedup key, so mail labelled after its preview still comes in full', async () => {
    const item = { message_id: 'abc', from: 'x@example.com', subject: 's', text: 't', date: new Date().toISOString() }
    const body = JSON.stringify({ v: 1, account: 'a@example.com', items: [item, { ...item, forwarded: true }] })
    const evs = await gmail.normalize(raw(body), conn())
    expect(evs.map((e) => e.dedup_key)).toEqual(['gmail:abc', 'gmail:fwd:abc'])
  })
})
