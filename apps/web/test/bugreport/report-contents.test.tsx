import { createDeviceKey, verifyOwnerFrame } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from '../../src/features/bugreport/ink.ts'
import { buildReport, githubIssueUrl } from '../../src/features/bugreport/payload.ts'
import { BugReportsSection } from '../../src/features/settings/BugReportsSection.tsx'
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

  describe('render', () => {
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
})

// Settings > Bug reports says what the relay really does with a report: its own answer (GET /api/bug-reports/destination)
// wins over the synced config, which cannot know the relay's environment (the signing secret, a team inbox set at deploy).
describe('settings destination', () => {
  afterEach(() => cleanup())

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
  })
})
