// "Reply as the bot" on a Slack bot connection's page (#1812): what the bridge says about the bot token it keeps on the owner's computer
// (`slack_reply`, written by the bridge only: no key, no row), where to set the token up, and the owner's switch "Let my agent reply in
// Slack without asking" (`slack_auto_reply`, an ordinary owner-signed config.patch; off by default). The token itself never comes here.
import { SHELL_FEATURE_SLACK_BOT_TOKEN } from '@talos-app/protocol'
import { useId, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import type { Said } from '../../lib/failure.ts'
import { useHost } from '../../lib/hostWords.ts'
import { macPlace, olderMacApp } from '../../lib/macPlace.ts'
import { getShell, shellFeatures } from '../../lib/native/shell.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Switch } from '../../ui/index.ts'
import { NOT_CONNECTED_LINE, useWriteBlock } from '../settings/offline.ts'
import { useMacAppHas } from '../thread-sessions/store.ts'
import { patchFailure } from '../threads/manage/useThreadPatch.ts'

export const AUTO_REPLY_LABEL = 'Let my agent reply in Slack without asking'
export const AUTO_REPLY_LINE =
  'Replies go out as the bot with no card. Everyone in that DM or thread sees them. Only replies to people who messaged the bot first; every reply is listed in this thread.'

const STATUS_WORDS = {
  none: 'No bot token is saved on this computer, so your agent cannot reply as this bot yet.',
  set: 'A bot token is saved on this computer. Your agent can reply as this bot, and you approve each reply on a card.',
  setAuto:
    'A bot token is saved on this computer. Your agent can reply as this bot, and replies go out without a card.',
  invalid: 'The saved bot token stopped working (or no longer fits this bot). Save a new one.',
} as const

export function SlackReplyRow({ connectionId }: { connectionId: string }) {
  const client = useTalosClient()
  const reply = useTalos((s) => s.config?.slack_reply)
  const auto = useTalos((s) => s.config?.slack_auto_reply?.[connectionId] === true)
  const host = useHost()
  const macAppHas = useMacAppHas(SHELL_FEATURE_SLACK_BOT_TOKEN)
  const block = useWriteBlock()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<Said | null>(null)
  const id = useId()
  // an older bridge never writes the key, so it gets no row (it would not know the switch either)
  if (reply === undefined) return null
  const status = reply[connectionId]?.status ?? 'none'
  const set = async (on: boolean) => {
    if (busy) return
    setErr(null)
    setBusy(true)
    try {
      // a connection is switched off with null (a merge patch deletes the key), never with false
      await client.patchConfig({ slack_auto_reply: { [connectionId]: on ? true : null } })
    } catch (e) {
      setErr(patchFailure(e)) // the switch follows the saved config, so it goes back
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-2 rounded-card border border-line p-3" data-testid="slack-reply-row">
      <h3 className="text-sm font-medium text-text">Reply as the bot</h3>
      <p className="m-0 text-sm text-text-2">{STATUS_WORDS[status === 'set' && auto ? 'setAuto' : status]}</p>
      {status === 'set' ? null : <p className="m-0 text-sm text-text-2">{setupWords(host, macAppHas)}</p>}
      <div className="flex min-h-11 items-center justify-between gap-3">
        <label htmlFor={id} className="text-sm font-medium">
          {AUTO_REPLY_LABEL}
        </label>
        <Switch
          id={id}
          checked={auto}
          disabled={block !== null}
          aria-busy={busy}
          onCheckedChange={(v) => void set(v)}
        />
      </div>
      <p className="m-0 text-sm text-text-2">{block === 'link' ? NOT_CONNECTED_LINE : AUTO_REPLY_LINE}</p>
      {err ? <FailureNote said={err} className="m-0 text-sm text-danger" /> : null}
    </div>
  )
}

/**
 * A Mac has the field in its own settings and never a command; any other or unknown computer is told no command (it could be a Mac). The Mac
 * app's own window says in its user agent whether it has the field; a phone or a browser hears it from the Mac (useMacAppHas), and until it
 * has (undefined) the words are true either way.
 */
function setupWords(host: ReturnType<typeof useHost>, macAppHas: boolean | undefined) {
  if (host !== 'mac') return 'Set it up on the computer your agent runs on.'
  const inMacApp = getShell()?.kind === 'desktop'
  if (inMacApp && shellFeatures().includes(SHELL_FEATURE_SLACK_BOT_TOKEN))
    return `Set it up in ${macPlace('setup', olderMacApp(shellFeatures()))} on this Mac.`
  if (macAppHas) return `Set it up in ${macPlace('setup')} on your Mac.`
  if (inMacApp) return 'Saving a bot token from this Mac comes with the next app update.'
  if (macAppHas === false) return 'Saving a bot token on your Mac comes with the next app update.'
  return `Set it up on your Mac, in ${macPlace('setup')}. If it is not there, update the Mac app.`
}
