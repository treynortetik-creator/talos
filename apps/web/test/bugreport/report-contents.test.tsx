import { BugReportBody, createDeviceKey, RELAY_STORAGE_LOW, verifyOwnerFrame } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BLUR_BLOCK, type Mark, pixelate, render } from '../../src/features/bugreport/ink.ts'
import { buildReport, githubIssueUrl, NO_MAC_NOTE, previewText } from '../../src/features/bugreport/payload.ts'
import { BugReportsSection } from '../../src/features/settings/BugReportsSection.tsx'
import { TalosClientError } from '../../src/lib/client.ts'
import { base64Of, createSocketBugs } from '../../src/lib/socketBugs.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

// The annotation model: Blur really pixelates the picture it is exported from, other marks do not, and an empty click leaves no mark.
describe('ink', () => {
  /** A canvas context over a plain pixel array: enough of the 2D API for the code under test. */
  function fakeCtx(w: number, h: number, paint: (x: number, y: number) => [number, number, number, number]) {
    const data = new Uint8ClampedArray(w * h * 4)
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(paint(x, y), (y * w + x) * 4)
    const ctx = {
      canvas: { width: w, height: h },
      getImageData: (sx: number, sy: number, sw: number, sh: number) => {
        const out = new Uint8ClampedArray(sw * sh * 4)
        for (let y = 0; y < sh; y++)
          out.set(data.subarray(((sy + y) * w + sx) * 4, ((sy + y) * w + sx + sw) * 4), y * sw * 4)
        return { data: out, width: sw, height: sh }
      },
      putImageData: (img: { data: Uint8ClampedArray; width: number; height: number }, dx: number, dy: number) => {
        for (let y = 0; y < img.height; y++)
          data.set(img.data.subarray(y * img.width * 4, (y + 1) * img.width * 4), ((dy + y) * w + dx) * 4)
      },
      clearRect: () => {},
      drawImage: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {},
      strokeRect: () => {},
      fillText: () => {},
    }
    return { ctx: ctx as unknown as CanvasRenderingContext2D, data }
  }
  const px = (data: Uint8ClampedArray, w: number, x: number, y: number) => [
    ...data.subarray((y * w + x) * 4, (y * w + x) * 4 + 4),
  ]
  // a hard checker: every pixel differs from its neighbour, so any smoothing is visible
  const checker = (x: number, y: number): [number, number, number, number] =>
    (x + y) % 2 === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255]

  describe('pixelate', () => {
    it('turns the region into flat blocks of the average colour and leaves the rest untouched', () => {
      const w = 48
      const { ctx, data } = fakeCtx(w, 48, checker)
      pixelate(ctx, { x: 12, y: 12, w: 24, h: 24 })
      // inside: every pixel of one block is the same
      const a = px(data, w, 12, 12)
      expect(px(data, w, 13, 12)).toEqual(a)
      expect(px(data, w, 12, 13)).toEqual(a)
      expect(px(data, w, 12 + BLUR_BLOCK - 1, 12 + BLUR_BLOCK - 1)).toEqual(a)
      // and it is the average, not one of the originals
      expect(a[0]).toBeGreaterThan(100)
      expect(a[0]).toBeLessThan(160)
      // outside: unchanged
      expect(px(data, w, 0, 0)).toEqual([255, 0, 0, 255])
      expect(px(data, w, 1, 0)).toEqual([0, 0, 255, 255])
      expect(px(data, w, 36, 36)).toEqual(checker(36, 36))
    })
  })

  describe('render', () => {
    it('a blur mark pixelates the picture it covers', () => {
      const { ctx, data } = fakeCtx(48, 48, checker)
      const marks: Mark[] = [{ kind: 'blur', from: { x: 0, y: 0 }, to: { x: 24, y: 24 } }]
      render(ctx, null, marks)
      expect(px(data, 48, 0, 0)).toEqual(px(data, 48, 1, 0))
      expect(px(data, 48, 40, 40)).toEqual(checker(40, 40))
    })
    it('works in picture pixels when the picture is larger than the screen (scale)', () => {
      const { ctx, data } = fakeCtx(48, 48, checker)
      render(ctx, null, [{ kind: 'blur', from: { x: 0, y: 0 }, to: { x: 12, y: 12 } }], 2)
      expect(px(data, 48, 20, 20)).toEqual(px(data, 48, 21, 20))
    })
  })
})

// The report is built once: owner words cleaned, messages off by default and at most 5, and the preview is the exact payload.
describe('payload', () => {
  const base = {
    wentWrong: 'Send did nothing',
    expected: '',
    includeMessages: false,
    versions: { app: '1.0.0', relay: '2.0.0' },
    context: { bridgeVersion: '3.0.0', claudeCode: '4.0.0', recentErrors: ['web: TypeError: x'], logs: 'a\nb' },
    threadId: 'trip',
    screen: 'thread',
    client: 'iphone_app' as const,
    routes: ['home', 'thread', 'memory'],
    messages: [] as Array<{ author: string; text: string }>,
  }

  describe('buildReport', () => {
    it('fills the four versions, the thread and screen, the errors and the logs, and parses as a BugReportBody', () => {
      const r = buildReport(base)
      expect(BugReportBody.safeParse(r).success).toBe(true)
      expect(r.versions).toEqual({ app: '1.0.0', bridge: '3.0.0', relay: '2.0.0', claude_code: '4.0.0' })
      expect(r.thread_id).toBe('trip')
      expect(r.recent_errors).toEqual(['web: TypeError: x'])
      expect(r.logs).toBe('a\nb')
      expect(r.expected).toBeUndefined()
    })
    it('leaves out each automatic part the owner unticked, and still parses', () => {
      const r = buildReport({ ...base, attach: { versions: false, thread: false, errors: false, logs: false } })
      expect(BugReportBody.safeParse(r).success).toBe(true)
      expect(r.versions).toEqual({ app: 'unknown', bridge: 'unknown', relay: 'unknown', claude_code: 'unknown' })
      expect(r.thread_id).toBeUndefined()
      expect(r.screen).toBeUndefined()
      expect(r.recent_errors).toEqual([])
      expect(r.logs).toBe('')
    })
    it('says in the log field that it went without Mac details when the Mac did not answer', () => {
      const r = buildReport({ ...base, context: null, macMissing: true })
      expect(r.logs).toBe(NO_MAC_NOTE)
      expect(buildReport({ ...base, context: null, macMissing: true, attach: { logs: false } }).logs).toBe(NO_MAC_NOTE)
      expect(r.recent_errors).toEqual([])
      expect(BugReportBody.safeParse(r).success).toBe(true)
    })
    it('leaves the thread messages out unless asked, and then sends only the last 5', () => {
      const messages = Array.from({ length: 8 }, (_, i) => ({ author: i % 2 ? 'agent' : 'owner', text: `m${i}` }))
      expect(buildReport({ ...base, messages }).messages).toBeUndefined()
      const r = buildReport({ ...base, messages, includeMessages: true })
      expect(r.messages?.map((m) => m.text)).toEqual(['m3', 'm4', 'm5', 'm6', 'm7'])
      expect(r.messages?.[0]?.role).toBe('agent')
    })
    it('takes keys, tokens and the home folder out of the owner’s words and messages', () => {
      const token = 'gh' + 'p_abcdefghijklmnopqrstuvwxyz0123456789ABCD'
      const r = buildReport({
        ...base,
        wentWrong: `It failed in /home/alex/Projects with Bearer ${token}`,
        includeMessages: true,
        messages: [{ author: 'owner', text: `my key is ${token}` }],
      })
      const all = JSON.stringify(r)
      expect(all).not.toContain(token)
      expect(all).not.toContain('/home/alex')
      expect(r.what_went_wrong).toContain('~/Projects')
    })
  })

  describe('githubIssueUrl', () => {
    it('carries the words and versions and nothing else of the report, and stays short enough to open', () => {
      const messages = [{ author: 'owner', text: 'private-message' }]
      const context = { ...base.context, recentErrors: ['private-error'], logs: 'private-log' }
      const ids = { threadId: 'private-thread', screen: 'private-screen', routes: ['private-route'] }
      const r = buildReport({ ...base, ...ids, expected: 'a reply', context, messages, includeMessages: true })
      const q = new URL(githubIssueUrl(r)).searchParams
      const all = `${q.get('title')} ${q.get('body')}`
      for (const s of ['Send did nothing', 'a reply', '1.0.0', '2.0.0', '3.0.0', '4.0.0']) expect(all).toContain(s)
      expect(all).not.toMatch(/private-|iphone/)
      expect(githubIssueUrl({ ...r, what_went_wrong: 'é '.repeat(2000) }).length).toBeLessThanOrEqual(2000)
    })
  })

  describe('previewText', () => {
    it('is the exact report as JSON, so what is shown is what is posted', () => {
      const r = buildReport(base)
      const text = previewText(r, { type: 'image/png', bytes: 2048 })
      expect(text.startsWith(JSON.stringify(r, null, 2))).toBe(true)
      expect(text).toContain('image/png, 2 KB')
      expect(previewText(r, null)).toContain('Screenshot: none')
    })
  })
})

// Settings > Bug reports says what the relay really does with a report: its own answer (GET /api/bug-reports/destination)
// wins over the synced config, which cannot know the relay's environment (the signing secret, a team inbox set at deploy).
describe('settings destination', () => {
  afterEach(() => cleanup())

  function show(dest: unknown, host?: string) {
    const client = setup()
    if (host)
      client.store.setState((s) => ({ ...s, config: { ...(s.config as object), bug_webhook_host: host } as never }))
    if (dest instanceof Error) vi.spyOn(client.bugs, 'destination').mockRejectedValue(dest)
    else if (dest instanceof Promise) vi.spyOn(client.bugs, 'destination').mockReturnValue(dest as never)
    else vi.spyOn(client.bugs, 'destination').mockResolvedValue(dest as never)
    renderWith(<BugReportsSection readOnly={false} />, client)
    return () => screen.getByTestId('bug-webhook-state').textContent
  }

  describe('Settings > Bug reports, the state line', () => {
    it('the Talos team, when the relay was deployed with the team inbox and no address of her own is set', async () => {
      const state = show({ to: 'team' })
      await waitFor(() => expect(state()).toMatch(/^New reports go to the Talos team, with the screenshot\./))
    })
    it('off, naming the saved address, when the relay does not send to it (no secret)', async () => {
      const state = show({ to: 'relay' }, 'hooks.example.com')
      await waitFor(() =>
        expect(state()).toMatch(
          /^Off: an address \(hooks\.example\.com\) is saved, but your Talos server does not send/,
        ),
      )
    })
    it('the host the relay sends to', async () => {
      const state = show({ to: 'webhook', host: 'hooks.example.com' }, 'hooks.example.com')
      await waitFor(() => expect(state()).toBe('New reports go to hooks.example.com.'))
    })
    it('does not claim reports go nowhere else when the destination lookup loses its connection', async () => {
      const state = show(new TypeError('Failed to fetch'))
      await waitFor(() => expect(state()).not.toBe('Checking where reports go…'))
      expect(state()).not.toContain('nowhere else')
      expect(state()).toMatch(/could not be verified/)
    })
  })

  it('keeps a newer webhook address typed while an earlier save is pending', async () => {
    const client = setup()
    const pending = Promise.withResolvers<void>()
    vi.spyOn(client, 'patchConfig').mockReturnValueOnce(pending.promise)
    renderWith(<BugReportsSection readOnly={false} />, client)
    const field = screen.getByRole('textbox') as HTMLInputElement
    fireEvent.change(field, { target: { value: 'https://hooks.example.com/one' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save address' }))
    expect(client.patchConfig).toHaveBeenCalledWith({ bug_webhook_url: 'https://hooks.example.com/one' })
    fireEvent.change(field, { target: { value: 'https://hooks.example.com/two' } })
    await act(async () => pending.resolve())
    expect(field.value).toBe('https://hooks.example.com/two')
  })
})

// The socket side of the bug reporter: the report is signed by the device key and posted with the CSRF header; the relay's
// answers map to the client's errors; the Mac's answer is read defensively.
describe('socket bugs', () => {
  const report = {
    what_went_wrong: 'x',
    versions: { app: '1', bridge: '1', relay: '1', claude_code: '1' },
    recent_errors: [],
    logs: '',
  }
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])

  async function make(status = 201, body = '{}') {
    const key = await createDeviceKey()
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(body, { status })
    }) as unknown as typeof fetch
    const ask = vi.fn(async () => ({ bridge_version: '9', claude_code: null, recent_errors: ['e'], logs: 'l' }))
    const bugs = createSocketBugs({
      ask,
      ensureKey: async () => key,
      signedTs: () => new Date().toISOString(),
      fetchImpl,
    })
    return { key, calls, bugs, ask }
  }

  describe('send', () => {
    it('posts one object signed by the device key, with the CSRF header', async () => {
      const { key, calls, bugs } = await make()
      const { id } = await bugs.send(report, { type: 'image/png', bytes: png })
      expect(calls).toHaveLength(1)
      expect(calls[0]?.url).toBe('/api/bug-reports')
      expect(((calls[0] as { init: RequestInit }).init.headers as Record<string, string>)['X-Talos-CSRF']).toBe('1')
      const sent = JSON.parse(String(calls[0]?.init.body))
      expect(sent.id).toBe(id)
      expect(sent.type).toBe('bug.report')
      expect(sent.image_b64).toBe(base64Of(png))
      expect(await verifyOwnerFrame(sent, key.publicJwk)).toBe(true)
      expect(await verifyOwnerFrame({ ...sent, report: { ...report, what_went_wrong: 'y' } }, key.publicJwk)).toBe(
        false,
      )
    })
    it('a 429 is rate_limited, any other refusal is internal, a dead network says offline', async () => {
      await expect((await make(429)).bugs.send(report, { type: 'image/png', bytes: png })).rejects.toMatchObject({
        code: 'rate_limited',
      })
      await expect((await make(507)).bugs.send(report, { type: 'image/png', bytes: png })).rejects.toBeInstanceOf(
        TalosClientError,
      )
      const key = await createDeviceKey()
      const bugs = createSocketBugs({
        ask: async () => ({}),
        ensureKey: async () => key,
        signedTs: () => new Date().toISOString(),
        fetchImpl: (async () => {
          throw new TypeError('Failed to fetch')
        }) as unknown as typeof fetch,
      })
      await expect(bugs.send(report, { type: 'image/png', bytes: png })).rejects.toMatchObject({ code: 'internal' })
    })
  })

  describe('a relay with no room for the report (507)', () => {
    const refused = async (body: string) =>
      (await make(507, body)).bugs.send(report, { type: 'image/png', bytes: png }).catch((e: unknown) => e as Error)
    it.each([
      RELAY_STORAGE_LOW,
      { error: 'storage_full', message: 'The relay has no room for more bug reports right now.' },
    ])('says the relay\u2019s own sentence: $error', async (body) => {
      const e = await refused(JSON.stringify(body))
      expect(e).toBeInstanceOf(TalosClientError)
      expect((e as Error).message).toBe(body.message)
    })
  })
})
