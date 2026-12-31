// "Your Mac" on the About page: which version the Mac runs, and Update Mac when a newer one is ready there (#1672). The Mac checks the
// owner's signature and decides; this only asks, and says what the Mac's health report says.
import { MAC_UPDATE_TEXT, type MacUpdateActionT, type MacUpdateBeatT, newUlid } from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { Button } from '../../ui/index.ts'

/** Longer than an update takes, its health check and the way back included. */
export const AWAY_MS = 15 * 60_000
/** After a tap the Mac's report needs a moment; until then its old "ready" is not the answer. */
const SETTLE_MS = 20_000

export type View =
  | 'plain'
  | 'offline'
  | 'closed'
  | 'ready'
  | 'asking'
  | 'waiting'
  | 'away'
  | 'held'
  | 'updating'
  | 'gone'
  | 'failed'
  | 'back'

/**
 * All of it from the Mac's last report, which the relay keeps while the Mac is away: so every device, and a page opened later, says the same.
 * `downSince`: since when the Mac is not connected. `askedAt`: when this page last pressed Update Mac.
 */
export function macUpdateView(p: {
  mac: MacUpdateBeatT
  online: boolean
  downSince: number | null
  askedAt: number | null
  now: number
}): View {
  const { mac, online, downSince, askedAt, now } = p
  if (mac.state === 'went_back') return 'back'
  // written before the Mac begins, so an update that runs is known by it alone; an away Mac that was only waiting is not updating
  if (mac.state === 'updating') return !online && downSince !== null && now - downSince >= AWAY_MS ? 'gone' : 'updating'
  if (!online) return mac.state === 'waiting' ? 'away' : 'offline'
  if (mac.closed) return 'closed'
  if (mac.state === 'ready' && askedAt !== null && now - askedAt < SETTLE_MS) return 'asking'
  return mac.state === 'none' ? 'plain' : mac.state
}

export function MacUpdate({
  mac,
  online,
  downSince,
  refresh,
  onBusy,
}: {
  mac: MacUpdateBeatT
  online: boolean
  downSince: number | null
  refresh: () => void
  /** While something is under way the page asks for the status more often. */
  onBusy: (busy: boolean) => void
}) {
  const client = useTalosClient()
  const [askedAt, setAskedAt] = useState<number | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const sent = useRef<string | null>(null)
  const [now, setNow] = useState(Date.now)
  const view = macUpdateView({ mac, online, downSince, askedAt, now })
  const version = mac.version ?? 'the new version'
  const busy = ['asking', 'waiting', 'away', 'updating'].includes(view)

  useEffect(() => {
    onBusy(busy)
    if (!busy) return
    const t = setInterval(() => setNow(Date.now()), 5_000)
    return () => clearInterval(t)
  }, [busy, onBusy])

  useEffect(
    () =>
      client.onFrame('agent.recover.result', (f) => {
        if (f.control_id !== sent.current) return
        if (!f.ok) {
          setProblem(f.text)
          setAskedAt(null)
        }
        refresh()
      }),
    [client, refresh],
  )

  const send = async (action: MacUpdateActionT) => {
    if (sending || !mac.version || !client.sendOwnerFrame) return
    setProblem(null)
    setSending(true)
    const control_id = newUlid()
    sent.current = control_id
    try {
      await client.sendOwnerFrame({ type: 'agent.recover', control_id, action, update_version: mac.version })
      const at = Date.now()
      setNow(at)
      setAskedAt(action === 'update_mac' ? at : null)
      refresh()
    } catch (e) {
      setProblem(
        e instanceof TalosClientError && e.code !== 'mac_offline' && e.message ? e.message : MAC_UPDATE_TEXT.no_answer,
      )
    } finally {
      setSending(false)
    }
  }

  const lines: Record<View, string | null> = {
    plain: null,
    offline: 'Your Mac isn’t connected right now.',
    closed: 'Talos isn’t open on your Mac, so it can’t update. Open it there.',
    ready: `${version} is ready.`,
    asking: 'Asking your Mac…',
    waiting: 'Your Mac updates when your agent has finished.',
    away: 'Your Mac isn’t connected right now. It updates once it’s back and your agent has finished.',
    held: `${version} is ready, but it couldn’t go in yet. Your Mac tries again by itself, and your agent restarts then.`,
    updating:
      online && mac.agent_ready
        ? 'Your agent is ready. Finishing the last checks.'
        : `Updating your Mac. Your agent is away for a few minutes. If ${version} doesn’t start, your Mac goes back to the version before it by itself.`,
    gone: 'Your Mac hasn’t come back. Someone needs to open Talos there.',
    failed: 'The update didn’t work. To see why, open Talos on your Mac.',
    back: `${version} didn’t start properly, so your Mac went back to ${mac.installed}.`,
  }
  const showsInstalled = !['waiting', 'away', 'updating', 'gone', 'back'].includes(view)
  return (
    <section aria-label="Your Mac" className="flex flex-col gap-2 border-line border-b pb-4" data-testid="mac-update">
      <h3 className="m-0 text-base font-medium">Your Mac</h3>
      {showsInstalled && <p className="m-0 text-sm text-text-2">Your Mac has {mac.installed}.</p>}
      {lines[view] && (
        <p role="status" className="m-0 text-sm">
          {lines[view]}
        </p>
      )}
      {view === 'ready' && (
        <div>
          <Button onClick={() => void send('update_mac')}>Update Mac</Button>
        </div>
      )}
      {view === 'waiting' && (
        <div>
          <Button variant="outline" onClick={() => void send('cancel_mac_update')}>
            Cancel
          </Button>
        </div>
      )}
      {problem && (
        <p role="alert" className="m-0 text-sm text-danger">
          {problem}
        </p>
      )}
    </section>
  )
}
