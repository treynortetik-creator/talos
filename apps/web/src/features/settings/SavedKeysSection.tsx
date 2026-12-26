// Settings -> Approvals: "Saved keys" (#2464). The passwords and keys the owner gave an agent on a private card: the plain name, which
// agent has it and the day. "Where exactly?" shows the real name and the file; Replace opens the same hidden field; Delete removes the
// file and the row. Never the value. Offered only where the relay carries the private card's frames (SECRET_CARD_FEATURE).
import { SECRET_CARD_FEATURE, SECRET_WORDING, type SecretKeyRowT } from '@talos-app/protocol'
import { useCallback, useEffect, useState } from 'react'
import { TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { macWords } from '../../lib/hostWords.ts'
import type { SecretPrepared } from '../../lib/secretClient.ts'
import { Button } from '../../ui/index.ts'
import { dayWords } from '../cards/SecretCard.tsx'
import { SecretField } from '../cards/SecretField.tsx'
import { revealHidden } from '../cards/util.ts'

export const SAVED_KEYS_TITLE = 'Saved keys'
export const SAVED_KEYS_EMPTY = 'Passwords and keys you give your agents on a private card are listed here.'

/** A refusal that leaves the field open on the Mac, to try again; any other refusal means the Mac dropped this field. */
const KEEPS_FIELD = [
  "Your entry couldn't be read. Try again.",
  'Nothing was entered.',
  'This card is already being answered.',
]

const rowId = (r: Pick<SecretKeyRowT, 'agent_key' | 'name'>) => `${r.agent_key}/${r.name}`

export function SavedKeysSection() {
  const client = useTalosClient()
  const offered = useTalos((s) => s.relayFeatures.includes(SECRET_CARD_FEATURE))
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const [rows, setRows] = useState<SecretKeyRowT[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [where, setWhere] = useState<string | null>(null)
  const [replacing, setReplacing] = useState<{ id: string; target: SecretPrepared } | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const secret = client.secret
  const load = useCallback(async () => {
    if (!secret) return
    try {
      setRows(await secret.list())
      setErr(null)
    } catch (e) {
      setErr(macWords(e instanceof TalosClientError && e.message ? e.message : 'Your Mac did not answer.'))
    }
  }, [secret])
  useEffect(() => {
    if (offered && macOnline) void load()
  }, [offered, macOnline, load])
  if (!offered || !secret) return null
  const replace = async (r: SecretKeyRowT) => {
    setErr(null)
    setNote(null)
    try {
      setReplacing({ id: rowId(r), target: await secret.prepare(r) })
    } catch (e) {
      setErr(macWords(e instanceof Error && e.message ? e.message : 'Your Mac did not answer.'))
    }
  }
  const remove = async (r: SecretKeyRowT) => {
    setErr(null)
    try {
      setNote(await secret.remove(r))
      setReplacing(null)
      await load()
    } catch (e) {
      setErr(macWords(e instanceof Error && e.message ? e.message : 'Your Mac did not answer.'))
    }
  }
  return (
    <div className="flex flex-col gap-1" id="saved-keys" data-testid="saved-keys">
      <h3 className="m-0 mb-1 text-base font-medium">{SAVED_KEYS_TITLE}</h3>
      {rows === null ? (
        <p className="m-0 text-text-2">
          {macOnline ? 'Loading…' : macWords('Your Mac is offline. Saved keys show when it is back.')}
        </p>
      ) : rows.length === 0 ? (
        <p className="m-0 text-text-2">{SAVED_KEYS_EMPTY}</p>
      ) : (
        <ul className="m-0 list-none p-0">
          {rows.map((r) => {
            const id = rowId(r)
            const day = dayWords(r.saved_at)
            return (
              <li key={id} data-key-name={r.name} className="flex flex-col gap-2 border-b border-line py-3">
                <span className="flex min-w-0 flex-col">
                  <span className="text-base [overflow-wrap:anywhere]">{revealHidden(r.label)}</span>
                  <span className="text-xs text-text-2">
                    {revealHidden(r.agent)}
                    {day ? ` · Saved ${day}` : ''}
                  </span>
                  <button
                    type="button"
                    aria-expanded={where === id}
                    className="block min-h-11 w-fit text-left text-xs text-accent underline underline-offset-2"
                    onClick={() => setWhere(where === id ? null : id)}
                  >
                    {SECRET_WORDING.where}
                  </button>
                </span>
                {where === id ? (
                  <dl className="m-0 rounded-button bg-surface-2 p-2 text-sm" data-testid="saved-key-where">
                    <dt className="text-text-2">Name</dt>
                    <dd className="m-0 font-mono [overflow-wrap:anywhere]">{revealHidden(r.name)}</dd>
                    <dt className="mt-1 text-text-2">File</dt>
                    <dd className="m-0 font-mono [overflow-wrap:anywhere]">{revealHidden(r.path)}</dd>
                  </dl>
                ) : null}
                {replacing?.id === id ? (
                  <SecretField
                    target={replacing.target}
                    secondLabel="Cancel"
                    onSecond={() => setReplacing(null)}
                    onAnswer={(a) => {
                      if (a.state === 'saved') {
                        setReplacing(null)
                        setNote(a.text)
                        void load()
                        return
                      }
                      if (KEEPS_FIELD.includes(a.text)) return
                      // the Mac dropped this field: say so, say whether the old value is still there (look, never assume), and offer Replace again
                      setReplacing(null)
                      void (async () => {
                        const now = await secret.list().catch(() => null)
                        if (now) setRows(now)
                        const kept = now?.some((x) => rowId(x) === id) === true
                        setNote(
                          [
                            a.text,
                            kept && !a.text.includes(SECRET_WORDING.failedUnchanged)
                              ? SECRET_WORDING.failedUnchanged
                              : '',
                            SECRET_WORDING.replaceAgain,
                          ]
                            .filter(Boolean)
                            .join(' '),
                        )
                      })()
                    }}
                  />
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" aria-label={`Replace ${r.label}`} onClick={() => void replace(r)}>
                      Replace
                    </Button>
                    <Button variant="danger" aria-label={`Delete ${r.label}`} onClick={() => void remove(r)}>
                      Delete
                    </Button>
                  </div>
                )}
                <p className="m-0 w-full text-xs text-text-2">{SECRET_WORDING.deleteNote}</p>
              </li>
            )
          })}
        </ul>
      )}
      {note ? (
        <p role="status" data-testid="saved-keys-note" className="m-0 text-sm text-text-2">
          {note}
        </p>
      ) : null}
      {err ? (
        <p role="alert" className="m-0 text-sm text-danger">
          {err}
        </p>
      ) : null}
    </div>
  )
}
