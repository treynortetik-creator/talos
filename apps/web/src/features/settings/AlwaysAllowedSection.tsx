// Settings -> Account: "Always allowed" (always-allow.ts). The kinds of action the owner lets go ahead without a card, added by the
// "Always allow" button on a card (or by the agent when he asks). Each has Remove, and Remove all empties the list. Every
// change writes the WHOLE list as an ordinary owner-signed config.patch (an RFC 7386 patch replaces an array).
// Offered only to a bridge that says it reads the list (ALWAYS_ALLOW_FEATURE): an older one would take the patch and ignore it.
// The same list shows the Claude Code tool rules kept from a permission card's "Always allow" (always-allow-tools.ts), in the same
// plain words as the card's button with their scope, each with Remove; a bridge that says ALWAYS_ALLOW_TOOLS_FEATURE reads them.
import {
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  type AlwaysAllowEntryT,
  type AlwaysKind,
  type AlwaysToolEntryT,
  alwaysToolRuleWarning,
  alwaysToolRuleWords,
  alwaysToolScopeWords,
} from '@talos-app/protocol'
import { useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { Button } from '../../ui/index.ts'
import { friendlyPatchError } from '../threads/manage/useThreadPatch.ts'
import { NOT_CONNECTED_LINE, useWriteBlock } from './offline.ts'

export const ALWAYS_ALLOWED_TITLE = 'Always allowed'
/** What each kind's row says (the card button's words, without "Always allow"). */
export const ALWAYS_ALLOWED_KIND: Record<AlwaysKind, string> = {
  email: 'Emails',
  message: 'Messages',
  deploy: 'Deploys',
  publish: 'Publishing',
  purchase: 'Purchases',
  push: 'Pushing code',
  generic: 'Approvals',
  schedule: 'Schedule changes',
  undo: 'Undos',
  config: 'Settings changes',
}
export const ALWAYS_ALLOWED_EMPTY = 'Action cards ask every time. Tap “Always allow” on a card to add its kind here.'
export const ALWAYS_ALLOWED_HELP =
  'These go out without a card. You still get a quiet line in the thread (no notification); passes within 10 minutes fold into one line.'

export const ALWAYS_ALLOWED_TOOLS_HELP =
  'Rules for tools apply from the next start of the session they belong to, and a rule you remove stops from that start too. A session that is running keeps what it has until it ends.'

const sameTool = (a: AlwaysToolEntryT, b: AlwaysToolEntryT) =>
  a.tool === b.tool && a.content === b.content && a.scope === b.scope
/** "Run `git status`" and where it holds: the main agent, or the thread's name (its id when the thread is gone). */
const toolRowWords = (e: AlwaysToolEntryT, threadName: string | undefined) => {
  const what = alwaysToolRuleWords(e)
  return {
    what: `${what.charAt(0).toUpperCase()}${what.slice(1)}`,
    where: `In ${alwaysToolScopeWords(e.scope, threadName)}`,
  }
}

function addedOn(at: string | undefined, timeZone: string | undefined): string | null {
  if (!at) return null
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return null
  try {
    return d.toLocaleDateString(undefined, { dateStyle: 'medium', ...(timeZone ? { timeZone } : {}) })
  } catch {
    return d.toLocaleDateString(undefined, { dateStyle: 'medium' })
  }
}

export function AlwaysAllowedSection() {
  const client = useTalosClient()
  const offered = useTalos((s) => s.presence.features?.includes(ALWAYS_ALLOW_FEATURE) ?? false)
  const toolsOffered = useTalos((s) => s.presence.features?.includes(ALWAYS_ALLOW_TOOLS_FEATURE) ?? false)
  const config = useTalos((s) => s.config)
  const block = useWriteBlock()
  const host = useHost()
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  if (!offered || !config) return null
  // a config without the key (an older one) reads as empty, like the schema's default
  const list: AlwaysAllowEntryT[] = config.always_allow ?? []
  const tools: AlwaysToolEntryT[] = toolsOffered ? (config.always_allow_tools ?? []) : []
  // `drop`: the kind to remove, or null for all. The list is read from the store when the patch is built, so it always goes
  // with the same config the patch's base_rev is read from (a sync landing after this render can never pair with an old list)
  // `drop`: a kind, a tool rule, or null for everything (the tool rules too)
  const save = async (drop: string | AlwaysToolEntryT | null) => {
    const saved = client.store.getState().config?.always_allow ?? []
    const savedTools = client.store.getState().config?.always_allow_tools ?? []
    const patch: Record<string, unknown> =
      drop === null
        ? { always_allow: [], ...(toolsOffered ? { always_allow_tools: [] } : {}) }
        : typeof drop === 'string'
          ? { always_allow: saved.filter((x) => x.kind !== drop) }
          : { always_allow_tools: savedTools.filter((x) => !sameTool(x, drop)) }
    if (busy || block !== null) return // never disabled while saving: a disabled control drops keyboard focus on some phones
    setErr(null)
    setBusy(true)
    try {
      await client.patchConfig(patch)
    } catch (e) {
      // the list follows the saved config, so it is already back where it was
      setErr(friendlyPatchError(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-1" data-testid="always-allowed">
      <h3 className="m-0 mb-1 text-base font-medium">{ALWAYS_ALLOWED_TITLE}</h3>
      {list.length === 0 && tools.length === 0 ? (
        <p className="m-0 text-text-2">{ALWAYS_ALLOWED_EMPTY}</p>
      ) : (
        <>
          {list.length > 0 ? <p className="m-0 text-text-2">{ALWAYS_ALLOWED_HELP}</p> : null}
          {tools.length > 0 ? <p className="m-0 text-text-2">{ALWAYS_ALLOWED_TOOLS_HELP}</p> : null}
          <ul className="m-0 list-none p-0">
            {list.map((e) => {
              const name = Object.hasOwn(ALWAYS_ALLOWED_KIND, e.kind) ? ALWAYS_ALLOWED_KIND[e.kind] : e.kind
              const on = addedOn(e.added_at, config.timezone)
              return (
                <li
                  key={e.kind}
                  data-kind={e.kind}
                  className="flex min-h-11 items-center justify-between gap-3 border-b border-line py-2"
                >
                  <span className="flex flex-col">
                    <span className="text-base">{name}</span>
                    {on && <span className="text-xs text-text-2">Added {on}</span>}
                  </span>
                  <Button
                    variant="outline"
                    disabled={block !== null}
                    aria-busy={busy}
                    aria-label={`Remove ${name.toLowerCase()}`}
                    onClick={() => void save(e.kind)}
                  >
                    Remove
                  </Button>
                </li>
              )
            })}
            {tools.map((e) => {
              const { what, where } = toolRowWords(e, config.threads.find((t) => t.id === e.scope)?.name)
              const on = addedOn(e.added_at, config.timezone)
              return (
                <li
                  key={`${e.scope}\u0000${e.tool}\u0000${e.content}`}
                  data-tool-rule={e.tool}
                  data-tool-rule-broad={alwaysToolRuleWarning(e) ? '' : undefined}
                  className="flex min-h-11 items-center justify-between gap-3 border-b border-line py-2"
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="text-base [overflow-wrap:anywhere]">{what}</span>
                    <span className="text-xs text-text-2">
                      {where}
                      {on ? ` · Added ${on}` : ''}
                    </span>
                    {alwaysToolRuleWarning(e) ? (
                      <span className="text-xs font-semibold text-warn" data-testid="always-warning">
                        {alwaysToolRuleWarning(e)}
                      </span>
                    ) : null}
                  </span>
                  <Button
                    variant="outline"
                    disabled={block !== null}
                    aria-busy={busy}
                    aria-label={`Remove: ${what} ${where}`}
                    onClick={() => void save(e)}
                  >
                    Remove
                  </Button>
                </li>
              )
            })}
          </ul>
          <div className="mt-1">
            <Button variant="outline" disabled={block !== null} aria-busy={busy} onClick={() => void save(null)}>
              Remove all
            </Button>
          </div>
        </>
      )}
      {block === 'mac' && (
        <p className="m-0 text-text-2">{placeWords('Your Mac has to be online to change this.', host)}</p>
      )}
      {block === 'link' && <p className="m-0 text-text-2">{NOT_CONNECTED_LINE}</p>}
      {err && (
        <p role="alert" className="m-0 text-danger">
          {err}
        </p>
      )}
    </div>
  )
}
