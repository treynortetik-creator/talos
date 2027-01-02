import {
  type FrameOf,
  HANDSFREE_CAPS_USD,
  HANDSFREE_FEATURE,
  HANDSFREE_PATH,
  type HandsfreeRequest,
} from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { IconMic } from '../../ui/icons.tsx'
import { Switch } from '../../ui/index.ts'
import type { MoreItem } from '../threads/MoreMenu.tsx'
import { handsfreeHere } from './phone.ts'

type Status = FrameOf<'handsfree.result'>
const changed = new EventTarget()
export function useHandsfreeStatus() {
  const { handsfree } = useTalosClient()
  const online = useTalos(
    (s) =>
      s.connection === 'online' &&
      s.devicePinned &&
      s.presence.bridge_online &&
      s.relayFeatures.includes(HANDSFREE_FEATURE),
  )
  const [status, set] = useState<Status>()
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState(false)
  useEffect(() => {
    if (!online || !handsfree) return
    let gone = false
    const refresh = () =>
      void handsfree({ action: 'status' })
        .then((r) => {
          if (!gone) set(r)
        })
        .catch(() => {})
    refresh()
    changed.addEventListener('save', refresh)
    return () => {
      gone = true
      changed.removeEventListener('save', refresh)
    }
  }, [handsfree, online])
  async function save(pick: Pick<HandsfreeRequest, 'cap_usd' | 'enabled'>) {
    if (!handsfree) return
    setBusy(true)
    fail(false)
    try {
      set(await handsfree({ action: 'set', ...pick }))
      changed.dispatchEvent(new Event('save'))
    } catch {
      fail(true)
    } finally {
      setBusy(false)
    }
  }
  return { status, save, online, busy, error }
}

export function useHandsfreeMenu(thread?: string): MoreItem[] {
  const { status } = useHandsfreeStatus()
  // A fresh document gets the microphone policy for this path. Always leave it by full navigation too.
  // An older iPhone app refuses every page the microphone.
  return status?.enabled && handsfreeHere()
    ? [
        {
          label: 'Hands-free',
          icon: <IconMic width={18} height={18} />,
          testid: 'menu-handsfree',
          onPick: () => location.assign(HANDSFREE_PATH + (thread ? `?chat=${encodeURIComponent(thread)}` : '')),
        },
      ]
    : []
}

export function HandsfreeSettings({ readOnly }: { readOnly: boolean }) {
  const { status, save, busy, error, online } = useHandsfreeStatus()
  if (!status || !handsfreeHere()) return null
  const disabled = readOnly || !online || busy
  return (
    <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
      <div className="flex min-h-11 items-center justify-between gap-3">
        <label htmlFor="handsfree">Hands-free (try-out)</label>
        <Switch
          id="handsfree"
          checked={status.enabled}
          disabled={disabled}
          onCheckedChange={(enabled) => void save({ enabled })}
        />
      </div>
      {status.enabled && (
        <>
          <p className="m-0 text-sm text-text-2">
            Open Hands-free from the More menu. OpenAI gets your voice, chat names, recent messages and your agent’s
            answers. While you talk, while your agent works on what you asked, and for 15 minutes after you last spoke
            or that work ended, emails, purchases and other actions you always allow need a tap. Commands and tools you
            always allow don’t.
          </p>
          <p className="m-0 text-sm">
            This month · {Math.round(status.minutes)} min · about ${status.usd.toFixed(2)}
          </p>
          <label className="flex min-h-11 items-center justify-between gap-3">
            Monthly limit
            <select
              className="min-h-11 rounded-button border border-line bg-surface px-3"
              disabled={disabled}
              value={status.cap_usd}
              onChange={(e) => void save({ cap_usd: Number(e.target.value) })}
            >
              {HANDSFREE_CAPS_USD.map((n) => (
                <option key={n} value={n}>
                  ${n}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {error && <p role="alert">Couldn’t save that. Try again.</p>}
    </fieldset>
  )
}
