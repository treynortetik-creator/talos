// Settings > Bug reports: the bug reporter itself, and where the relay sends a new report (`bug_webhook_url`, a Standard
// Webhooks call signed with the relay's BUG_WEBHOOK_SECRET). The address is the owner's: set here or at the Mac, never by the
// agent. The app never sees the address back, which may carry
// a token: it is told only the host it sends to (`bug_webhook_host`), so the field is write-only.

import { BUG_WEBHOOK_URL_RULE, type BugReportDestinationT, bugWebhookUrlOk } from '@talos-app/protocol'
import { useEffect, useId, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import type { Failure } from '../../lib/failure.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Button } from '../../ui/index.ts'
import { reportFromChat } from '../bugreport/fromChat.ts'
import { openBugReport } from '../bugreport/store.ts'
import type { SettingsSectionProps } from '../contracts.ts'
import { patchFailure } from '../threads/manage/useThreadPatch.ts'
import { useMediaQuery } from './useMedia.ts'

export const BUG_SETTINGS_TEXT = {
  title: 'Report destination',
  report: 'Report a bug',
  reportHint: 'Talos tries to take a screenshot of this screen.',
  phoneReportHint: 'Talos opens your last chat and tries to take a screenshot. Check it before sending.',
  webhook: 'Send new reports to another service',
  webhookHint:
    'Paste the web address that service gave you. It gets each new report with the logs, errors and messages in it, and which of your devices sent it, but not the screenshot. Your Talos server keeps the address; only the site’s name shows here.',
  on: (host: string) => `New reports go to ${host}.`,
  off: 'Off: reports go to your Mac (through your Talos server) and nowhere else.',
  team: 'New reports go to the Talos team, with the screenshot. This was set when your Talos server was set up; an address of your own here takes its place.',
  unused: (host: string) =>
    `Off: an address (${host}) is saved, but your Talos server does not send to it; the person who runs your server can say why. Reports go to your Mac (through your Talos server) and nowhere else.`,
  badAddress:
    "That address won't work. Use the full public web address, starting with https, with no user name or password in it.",
  save: 'Save address',
  replace: 'Replace address',
  turnOff: 'Turn off',
  saved: 'Saved. Your Mac and Talos server will use it once they sync.',
  turnedOff: 'Address removed.',
  checking: 'Checking where reports go…',
  unverified: 'Where reports go could not be verified (your Talos server could not be reached). Try again in a moment.',
  placeholder: 'https://hooks.example.com/…',
} as const

/**
 * The state line: the relay's own answer when it gave one; nothing claimed while it is being asked; and only when it could not
 * answer (an older relay has no such call) what the synced config says.
 */
function stateText(
  dest: BugReportDestinationT | 'asking' | 'unknown' | 'unverified',
  host: string | undefined,
): string {
  if (dest === 'asking') return BUG_SETTINGS_TEXT.checking
  if (dest === 'unverified') return BUG_SETTINGS_TEXT.unverified
  if (dest === 'unknown') return host ? BUG_SETTINGS_TEXT.on(host) : BUG_SETTINGS_TEXT.off
  if (dest.to === 'webhook') return BUG_SETTINGS_TEXT.on(dest.host)
  if (dest.to === 'team') return BUG_SETTINGS_TEXT.team
  return host ? BUG_SETTINGS_TEXT.unused(host) : BUG_SETTINGS_TEXT.off
}

export function ReportProblem() {
  const phone = !useMediaQuery('(min-width: 768px)')
  const nav = useNavigate()
  return (
    <div className="flex flex-col items-start gap-1">
      <h2 className="m-0 mb-2 font-display text-xl font-semibold">Report a problem</h2>
      <Button
        variant="outline"
        onClick={() => void (phone ? reportFromChat(nav) : openBugReport())}
        data-testid="settings-report-bug"
        id="settings-row-report-bug"
      >
        {BUG_SETTINGS_TEXT.report}
      </Button>
      <span className="text-xs text-text-2">
        {phone ? BUG_SETTINGS_TEXT.phoneReportHint : BUG_SETTINGS_TEXT.reportHint}
      </span>
    </div>
  )
}

export function BugReportsSection({ readOnly }: SettingsSectionProps) {
  const client = useTalosClient()
  const host = useTalos((s) => s.config?.bug_webhook_host)
  // What the relay really does (its environment decides too: the signing secret, a team inbox); asked again when the address changes
  const [dest, setDest] = useState<BugReportDestinationT | 'asking' | 'unknown' | 'unverified'>('asking')
  useEffect(() => {
    let alive = true
    setDest('asking')
    void host
    ;(client.bugs ? client.bugs.destination() : Promise.reject(new Error('none'))).then(
      (d) => alive && setDest(d),
      // a lost connection says nothing about the endpoint; only a real answer without it (an older relay) is 'unknown'
      (e) => alive && setDest(e instanceof TypeError ? 'unverified' : 'unknown'),
    )
    return () => {
      alive = false
    }
  }, [client, host])
  const [url, setUrl] = useState('')
  const [note, setNote] = useState<({ ok: boolean } & Failure) | null>(null)
  const [busy, setBusy] = useState(false)
  const hint = useId()
  const save = async (value: string | null) => {
    if (busy) return
    setNote(null)
    if (value !== null && !bugWebhookUrlOk(value.trim()))
      return setNote({ ok: false, text: BUG_SETTINGS_TEXT.badAddress, why: BUG_WEBHOOK_URL_RULE })
    setBusy(true)
    try {
      await client.patchConfig({ bug_webhook_url: value === null ? null : value.trim() })
      // only the draft that was sent; a newer address typed while the save was pending stays
      if (value !== null) setUrl((cur) => (cur.trim() === value.trim() ? '' : cur))
      else setUrl('')
      setNote({ ok: true, text: value === null ? BUG_SETTINGS_TEXT.turnedOff : BUG_SETTINGS_TEXT.saved })
    } catch (e) {
      setNote({ ok: false, ...patchFailure(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-labelledby="bug-reports" className="flex flex-col gap-4">
      <h2 id="bug-reports" className="m-0 font-display text-xl font-semibold">
        {BUG_SETTINGS_TEXT.title}
      </h2>
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void save(url)
        }}
      >
        <label htmlFor="bug-webhook" className="block">
          {BUG_SETTINGS_TEXT.webhook}
        </label>
        <span id={hint} className="block text-xs text-text-2">
          {BUG_SETTINGS_TEXT.webhookHint}
        </span>
        <p
          className="m-0 text-sm"
          data-mask={!!host || (typeof dest === 'object' && dest.to === 'webhook')}
          data-testid="bug-webhook-state"
        >
          {stateText(dest, host)}
        </p>
        <input
          data-mask
          id="bug-webhook"
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          aria-describedby={hint}
          placeholder={BUG_SETTINGS_TEXT.placeholder}
          value={url}
          disabled={readOnly}
          onChange={(e) => setUrl(e.target.value)}
          className="min-h-11 w-full max-w-md rounded-button border border-line bg-surface px-3 text-sm"
        />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={readOnly || url.trim() === ''} aria-busy={busy}>
            {host ? BUG_SETTINGS_TEXT.replace : BUG_SETTINGS_TEXT.save}
          </Button>
          {host && (
            <Button type="button" variant="outline" disabled={readOnly} onClick={() => void save(null)}>
              {BUG_SETTINGS_TEXT.turnOff}
            </Button>
          )}
        </div>
        {note && (
          <FailureNote
            said={note}
            role={note.ok ? 'status' : 'alert'}
            className={note.ok ? 'm-0 text-sm text-text-2' : 'm-0 text-sm text-danger'}
          />
        )}
      </form>
    </section>
  )
}
