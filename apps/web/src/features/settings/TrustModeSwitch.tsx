// Settings -> Account: trust mode, called "Fewer questions" on screen (docs/SECURITY.md "Trust mode"). Off is the default and costs nothing to go back to. Either way
// it goes to the Mac as an owner-signed config.patch, nothing else to confirm (owner ruling 2026-11-14). The agent cannot change it; the Mac's `talos-app trust on|off` still works.
import { trustOn } from '@talos-app/protocol'
import { useId, useState } from 'react'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { failure, type Said } from '../../lib/failure.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Switch } from '../../ui/index.ts'
import { patchFailure } from '../threads/manage/useThreadPatch.ts'
import { NOT_CONNECTED_LINE, useWriteBlock } from './offline.ts'

const OLDER = 'Update Talos on your Mac and your server, then try again. If someone else runs the server, ask them.'

const HELP =
  'When this is on, your agent does most of what you ask without a card (a box with Allow and Deny). It still asks before it sends or posts in your name, spends money or deletes for good. If your Mac is set to "Ask me", those questions stay too. A change starts after your agent restarts.'

export function TrustModeSwitch() {
  const client = useTalosClient()
  const config = useTalos((s) => s.config)
  const block = useWriteBlock()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<Said | null>(null)
  const id = useId()
  const descId = useId()
  if (!config) return null
  const on = trustOn(config)
  const set = async (next: boolean) => {
    if (busy) return // never disabled while saving: a disabled control drops keyboard focus on some phones
    setErr(null)
    setBusy(true)
    try {
      await client.patchConfig({ trust_mode: next })
    } catch (e) {
      // the switch is driven by the saved config, so it is already back where it was
      setErr(e instanceof TalosClientError && e.code === 'config_field_forbidden' ? failure(e, OLDER) : patchFailure(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-1" data-testid="trust-mode-state">
      <div className="flex min-h-11 items-center justify-between gap-3">
        <label htmlFor={id} className="text-base font-medium">
          Fewer questions: {on ? 'On' : 'Off'}
        </label>
        <Switch
          id={id}
          checked={on}
          disabled={block !== null}
          aria-busy={busy}
          aria-describedby={descId}
          onCheckedChange={(v) => void set(v)}
        />
      </div>
      <p id={descId} className="m-0 text-text-2">
        {HELP}
      </p>
      {block === 'mac' && <p className="m-0 text-text-2">Your Mac has to be online to change this.</p>}
      {block === 'link' && <p className="m-0 text-text-2">{NOT_CONNECTED_LINE}</p>}
      {err && <FailureNote said={err} className="m-0 text-danger" />}
    </div>
  )
}
