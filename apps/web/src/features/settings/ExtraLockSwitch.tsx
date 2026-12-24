// "Extra lock on protected files (experimental)", in Settings > Account with Trust mode and the settings lock (the owner asked
// 2026-12-02 to see it in settings, not under Developer). Off by default. It is the top-level `os_sandbox` setting, one
// owner-signed config.patch with no card; the switch follows the saved config, so a refused change leaves it where it was.
import {
  OS_SANDBOX_CONNECTORS,
  OS_SANDBOX_KEYCHAIN,
  OS_SANDBOX_LEAD,
  OS_SANDBOX_LIMITS,
  OS_SANDBOX_MCP_LEAD,
  OS_SANDBOX_MCP_LIMITS,
  OS_SANDBOX_TITLE,
} from '@talos-app/protocol'
import { useId, useRef, useState } from 'react'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { failure, type Said } from '../../lib/failure.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Switch } from '../../ui/index.ts'
import { patchFailure } from '../threads/manage/useThreadPatch.ts'
import { DEVELOPER_TEXT } from './DeveloperSection.tsx'
import { NOT_CONNECTED_LINE, useWriteBlock } from './offline.ts'

/** "Extra lock on protected files (experimental)": off by default; what it does not stop is said right under it, in short plain lines. */
export function ExtraLockSwitch() {
  const id = useId()
  const descId = useId()
  const client = useTalosClient()
  const config = useTalos((s) => s.config)
  const block = useWriteBlock()
  const host = useHost()
  const [err, setErr] = useState<Said | null>(null)
  const [busy, setBusy] = useState(false)
  const saving = useRef(false) // state lags a same-tick second tap
  if (!config) return null
  const on = config.os_sandbox === true
  const set = async (v: boolean) => {
    if (busy || saving.current) return // never disabled while saving: a disabled control drops keyboard focus on some phones
    setErr(null)
    saving.current = true
    setBusy(true)
    try {
      await client.patchConfig({ os_sandbox: v })
    } catch (e) {
      setErr(
        e instanceof TalosClientError && e.code === 'config_field_forbidden'
          ? failure(e, placeWords(DEVELOPER_TEXT.update, host))
          : patchFailure(e),
      )
    } finally {
      saving.current = false
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-1" data-testid="dev-row-os_sandbox">
      <div className="flex min-h-11 items-center justify-between gap-3">
        <label htmlFor={id} className="text-base font-medium">
          {OS_SANDBOX_TITLE}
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
      <div id={descId} className="flex flex-col gap-1 text-text-2">
        <p className="m-0">
          {on
            ? "On: your agent and its threads start inside an OS sandbox that tries to keep them from changing Talos's own settings files."
            : 'Off: a start has no OS sandbox.'}{' '}
          Takes effect at the next start of your agent and of each thread.
        </p>
        <p className="m-0">{OS_SANDBOX_LEAD}</p>
        <ul className="m-0 list-disc pl-5">
          {OS_SANDBOX_LIMITS.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
        <p className="m-0">{OS_SANDBOX_CONNECTORS}</p>
        <p className="m-0">{OS_SANDBOX_KEYCHAIN}</p>
        <p className="m-0">{OS_SANDBOX_MCP_LEAD}</p>
        <ul className="m-0 list-disc pl-5">
          {OS_SANDBOX_MCP_LIMITS.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </div>
      {block === 'mac' && (
        <p className="m-0 text-text-2">{placeWords('Your Mac has to be online to change this.', host)}</p>
      )}
      {block === 'link' && <p className="m-0 text-text-2">{NOT_CONNECTED_LINE}</p>}
      {err && <FailureNote said={err} className="m-0 text-danger" />}
    </div>
  )
}
