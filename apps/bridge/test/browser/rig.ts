// The browser service over a stand-in Chrome (fake-cdp.ts), on a fake clock: what the tests of the stream and of input share.
import { type BrowserEventT, type Frame, newUlid } from '@talos-app/protocol'
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { connectCdp } from '../../src/browser/cdp.ts'
import { type BrowserDeps, BrowserService } from '../../src/browser/view.ts'
import { createLogger } from '../../src/log.ts'
import { FakeCdp, fakeJpeg } from './fake-cdp.ts'

export type Raw = Record<string, unknown>
export const DEVICE = 'd_aaaaaaaaaaaaaaaaaaaa'
export const OTHER = 'd_bbbbbbbbbbbbbbbbbbbb'
export const vid = () => `bv_${newUlid()}`
export const until = (cond: () => boolean, what: string) => waitFor(cond, t(3000), what)

export function rig(
  tabs?: ConstructorParameters<typeof FakeCdp>[0],
  o: { installer?: (clock: ReturnType<typeof fakeClock>) => BrowserDeps['installer'] } = {},
) {
  const cdp = new FakeCdp(tabs)
  const clock = fakeClock()
  const sent: Raw[] = []
  const logs: string[] = []
  const chrome = {
    reachable: true,
    wsUrl: cdp.url as string | null,
    reason: null as string | null,
    notInstalled: false,
    rechecks: 0,
    recheck() {
      chrome.rechecks++
    },
  }
  const link = { up: true }
  const revoked = new Set<string>()
  const service = new BrowserService({
    clock,
    log: createLogger(null, 'debug', (line) => void logs.push(line)),
    send: (f: Frame) => {
      if (link.up) sent.push(f as unknown as Raw)
      return link.up
    },
    chrome,
    connect: (url) => connectCdp(url),
    deviceOk: (id) => !revoked.has(id),
    ...(o.installer ? { installer: o.installer(clock) } : {}),
  })
  const of = (type: string, id?: string) => sent.filter((f) => f.type === type && (!id || f.view_id === id))
  const frames = (id?: string) => of('browser.frame', id)
  const closed = (id?: string) => of('browser.closed', id).map((f) => f.why)
  const open = async (
    id = vid(),
    device = DEVICE,
    size: { max_w: number; max_h: number; install?: true } = { max_w: 800, max_h: 600 },
  ) => {
    await service.open({ view_id: id, ...size }, device)
    return id
  }
  /** Opens a view and shows it one picture of 640x400 (half the page's 1280x800 CSS pixels), which the page says it drew. */
  const shown = async () => {
    const id = await open()
    cdp.paint(fakeJpeg(640, 400))
    await until(() => frames(id).length === 1, 'the first picture')
    service.ack(id, 1)
    return id
  }
  let n = 0
  const input = (id: string, ev: BrowserEventT, at?: number, device = DEVICE) => {
    n = at ?? n + 1
    service.input({ view_id: id, n, ev }, device)
  }
  const stop = async () => {
    await service.dispose()
    cdp.stop()
  }
  return { cdp, clock, sent, logs, chrome, link, revoked, service, of, frames, closed, open, shown, input, stop }
}
