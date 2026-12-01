// The page's input over the REAL socket client (lib/socketBrowser.ts) and the real queue (features/browser/input.ts): a refusal
// from the relay arrives long after the frame is on the socket, and must still reach the queue.
import { createDeviceKey } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserInput } from '../../src/features/browser/input.ts'
import type { BrowserEv } from '../../src/features/browser/types.ts'
import { TalosClientError } from '../../src/lib/client.ts'
import type { SocketCtx } from '../../src/lib/socket-ctx.ts'
import { createSocketBrowser } from '../../src/lib/socketBrowser.ts'

type Sent = { id: string; n: number; ev: BrowserEv }
let wire: Sent[]
let pending: SocketCtx['pending']
let broken: Array<string | undefined>
let input: BrowserInput
const click = (x: number): BrowserEv => ({ type: 'click', x, y: 0, button: 'left', count: 1 })
/** What the socket's dispatch does with an `error{ref}`. */
const refuse = (frame: Sent, code: ConstructorParameters<typeof TalosClientError>[0]) =>
  pending.get(frame.id)?.reject(new TalosClientError(code, 'no'))
const onWire = (count: number) => vi.waitFor(() => expect(wire).toHaveLength(count), { timeout: t(5000) })

beforeEach(async () => {
  wire = []
  pending = new Map()
  broken = []
  const k = await createDeviceKey()
  const client = createSocketBrowser({
    canSend: () => true,
    ensureKey: async () => k,
    store: { getState: () => ({ devicePinned: true }) },
    signedTs: () => new Date().toISOString(),
    pending,
    ws: { send: (text: string) => void wire.push(JSON.parse(text)) },
  } as unknown as SocketCtx)
  input = new BrowserInput({
    send: (n, ev, hooks) => client.input('bv_01J00000000000000000000000', n, ev, hooks),
    onState: () => {},
    onBroken: (code) => void broken.push(code),
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  })
})
afterEach(() => {
  input.stop()
  for (const p of pending.values()) clearTimeout(p.timer)
})

describe('a refusal that comes after the frame left', () => {
  it('ends the view', async () => {
    input.push(click(1))
    await onWire(1)
    refuse(wire[0] as Sent, 'bad_frame')
    expect(broken).toEqual(['bad_frame'])
  })
  it('rate_limited sends that n, and what followed it, again after a pause', async () => {
    for (const x of [1, 2, 3]) input.push(click(x))
    await onWire(3)
    // the relay forwarded the first and refused the other two
    refuse(wire[1] as Sent, 'rate_limited')
    refuse(wire[2] as Sent, 'rate_limited')
    await onWire(5)
    expect(wire.slice(3).map((f) => [f.n, (f.ev as { x: number }).x])).toEqual([
      [2, 2],
      [3, 3],
    ])
    expect(broken).toEqual([])
  })
})
