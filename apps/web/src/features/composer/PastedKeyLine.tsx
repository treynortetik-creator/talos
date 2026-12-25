// The line above the message box when what was pasted holds a well-known key (#2500). Nothing pasted has gone into the box yet: "Paste
// anyway" puts it there; "Save privately" asks for a short name, seals the key for the Mac as the private card does, and leaves a note for
// the agent. The key lives in this component's state and in Composer's, never in the store, a draft, browser storage, the page's markup or a
// log line, and goes after five quiet minutes, when the page is hidden or closed, and when the chat is left.
import {
  findPastedKey,
  SECRET_FIELD_IDLE_MS,
  SECRET_PLAIN_NAME_MAX,
  SECRET_WORDING,
  secretLine,
} from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { AnswerButton } from '../../ui/AnswerButton.tsx'
import { Button } from '../../ui/index.ts'
import { useComposerStore } from './composerStore.ts'

const OFFLINE = "Your Mac isn't reachable right now, so the key wasn't kept. Paste it again when it is."
const UNKNOWN = "Your Mac didn't answer. Look under Saved keys in Settings to see if the key was saved."
const NOT_A_NAME = 'That is a key, not a name. Give it a short name.'

export function PastedKeyLine({
  threadId,
  text,
  canSave,
  unmade,
  onPaste,
  onDone,
}: {
  threadId: string
  /** What was pasted, with a key in it. */
  text: string
  /** The Mac and the relay take a pasted key (useSaveKey). */
  canSave: boolean
  /** The thread is not made yet: the Mac can keep a key only for a thread it has, so saving is not offered. */
  unmade: boolean
  onPaste: () => void
  /** The key is dealt with: `next` is pasted text that still holds another key, `said` a line to show in this one's place. */
  onDone: (o: { next?: string; said?: string }) => void
}) {
  const client = useTalosClient()
  const [found] = useState(() => findPastedKey(text))
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState(found?.label ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const here = useRef(true)
  const done = useRef(onDone)
  done.current = onDone
  // five quiet minutes, or the page leaving the screen: the key is dropped, as the private card's field is emptied
  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed name or step starts the five minutes over
  useEffect(() => {
    const t = setTimeout(() => done.current({ said: SECRET_WORDING.emptied }), SECRET_FIELD_IDLE_MS)
    return () => clearTimeout(t)
  }, [name, naming])
  useEffect(() => {
    here.current = true
    const drop = () => done.current({ said: SECRET_WORDING.emptied })
    const away = () => {
      if (document.visibilityState === 'hidden') drop()
    }
    window.addEventListener('pagehide', drop)
    document.addEventListener('visibilitychange', away)
    return () => {
      here.current = false
      window.removeEventListener('pagehide', drop)
      document.removeEventListener('visibilitychange', away)
    }
  }, [])
  if (!found) return null
  const save = async () => {
    const secret = client.secret
    if (busy) return
    const label = secretLine(name, SECRET_PLAIN_NAME_MAX + 1)
    if (!label) return setError('Give the key a short name.')
    if (findPastedKey(name)) return setError(NOT_A_NAME)
    if (label.length > SECRET_PLAIN_NAME_MAX) return setError(`Use at most ${SECRET_PLAIN_NAME_MAX} characters.`)
    if (!secret?.available()) return onDone({ said: OFFLINE })
    setBusy(true)
    setError(null)
    let sent = false
    try {
      const target = await secret.prepareNew(threadId, label)
      if (!here.current) return // dropped meanwhile: nothing is sent
      sent = true
      const a = await secret.give(target, found.value)
      if (a.state !== 'saved') {
        setError(a.text)
        return
      }
      const more = findPastedKey(found.rest) !== null
      // through the store, so the note reaches this chat's box even if another chat is open by now
      const note = `I saved a key called "${label}" privately.`
      const words = more ? '' : found.rest.trim()
      useComposerStore.getState().prefillComposer(threadId, words ? `${words}\n\n${note}` : note, 'append')
      if (here.current) done.current(more ? { next: found.rest } : {})
    } catch (e) {
      if (!here.current) return
      // the Mac's own refusal ("choose another name") leaves the key here to try again; a lost connection keeps nothing
      if (e instanceof TalosClientError && e.code !== 'mac_offline' && e.message) setError(e.message)
      else done.current({ said: sent ? UNKNOWN : OFFLINE })
    } finally {
      if (here.current) setBusy(false)
    }
  }
  return (
    <div data-testid="pasted-key" data-no-capture="" className="mb-2 flex flex-col gap-2 text-sm">
      {naming ? (
        <>
          <label className="flex flex-col gap-1 text-text-2">
            Name for this key
            <input
              // biome-ignore lint/a11y/noAutofocus: the owner just pressed the button that asks for it
              autoFocus
              value={name}
              onChange={(e) => {
                setError(null)
                setName(e.target.value)
              }}
              onPaste={(e) => {
                if (!findPastedKey(e.clipboardData.getData('text'))) return
                e.preventDefault()
                setError(NOT_A_NAME)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void save()
              }}
              autoComplete="off"
              data-1p-ignore=""
              data-lpignore="true"
              className="min-h-11 min-w-0 rounded-button border border-line bg-surface-2 px-3 text-base text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            />
          </label>
          {error && (
            <p role="alert" className="m-0 text-danger">
              {error}
            </p>
          )}
        </>
      ) : (
        <p role="status" className="m-0 text-text">
          This looks like a key.
          {canSave && unmade && ' To save it privately, send your first message, then paste the key again.'}
        </p>
      )}
      <div className="flex gap-2">
        <Button variant="outline" className="flex-1" disabled={busy} onClick={naming ? () => onDone({}) : onPaste}>
          {naming ? 'Cancel' : 'Paste anyway'}
        </Button>
        {naming ? (
          <AnswerButton className="flex-1" aria-busy={busy} onClick={() => void save()}>
            {SECRET_WORDING.save}
          </AnswerButton>
        ) : canSave && !unmade ? (
          <Button
            className="flex-1"
            onClick={() => (client.secret?.available() ? setNaming(true) : onDone({ said: OFFLINE }))}
          >
            Save privately
          </Button>
        ) : null}
      </div>
    </div>
  )
}
