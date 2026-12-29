// Delete for an ARCHIVED thread (never the inbox, Main, the default thread or a live one): a confirm card that names the
// thread and says what goes, then one owner-signed config.patch whose thread list leaves it out. The Mac judges it again at the
// moment of deletion and says no in words. Shown only when the Mac sends `deleted_threads` in its config (an older one would only drop it from
// the list and keep its history).

import type { ThreadT } from '@talos-app/protocol'
import { useId, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '../../../ui/index.ts'
import { useThreadDeletes } from '../manage/threadLimit.ts'
import type { ThreadForm } from '../manage/useThreadForm.ts'
import { DELETE_WAITING_CARDS } from '../manage/useThreadPatch.ts'

/** Whether Delete is offered for this thread at all (the Mac still decides). */
export const canOfferDelete = (t: ThreadT, defaultThread: string): boolean =>
  t.archived && t.kind !== 'system' && t.id !== defaultThread && t.id !== 'general' && t.id !== 'main'

/** Said beside Delete and on its confirm card while the thread has a card waiting: the Mac refuses it too. */
export { DELETE_WAITING_CARDS }

export function DeleteThread({
  thread,
  form,
  waitingCards = 0,
}: {
  thread: ThreadT
  form: ThreadForm
  waitingCards?: number
}) {
  const id = useId()
  const nav = useNavigate()
  const deletes = useThreadDeletes()
  const [asked, setAsked] = useState(false)
  const cancel = useRef<HTMLButtonElement>(null)
  if (!deletes || !canOfferDelete(thread, form.defaultThread)) return null
  const { macOnline, busy, apply } = form

  const remove = async () => {
    const ok = await apply((latest) => latest.filter((t) => t.id !== thread.id))
    if (ok) nav('/threads', { replace: true })
    else setAsked(false)
  }

  const blocked = waitingCards > 0
  if (!asked)
    return (
      <>
        <Button
          variant="danger"
          className="self-start"
          disabled={!macOnline || busy || blocked}
          data-testid="delete-thread"
          onClick={() => {
            setAsked(true)
            queueMicrotask(() => cancel.current?.focus())
          }}
        >
          Delete thread
        </Button>
        {blocked && (
          <span className="text-xs text-text-2" data-testid="delete-waiting-cards">
            {DELETE_WAITING_CARDS}
          </span>
        )}
      </>
    )
  return (
    <fieldset
      aria-labelledby={`${id}-q`}
      data-testid="delete-thread-confirm"
      className="m-0 flex min-w-0 flex-col gap-2 rounded-card border border-danger p-3"
      onKeyDown={(e) => e.key === 'Escape' && setAsked(false)}
    >
      <legend id={`${id}-q`} className="break-words px-1 text-sm font-semibold">
        Delete “{thread.name}”?
      </legend>
      <p className="m-0 text-sm">
        This deletes the thread and its messages from Talos on your Mac. You can't bring it back, only start a new
        thread. The copy on your Talos server goes later, normally within 7 days. Web pages your agent published stay on
        your server; the app can't delete them yet. Files you sent in it and Claude's own record of the chat stay on
        your Mac, and your folders are not touched.
      </p>
      {/* Cancel first: a second quick tap on the place of the Delete button lands on Cancel */}
      {blocked && <p className="m-0 text-sm text-danger">{DELETE_WAITING_CARDS}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button ref={cancel} variant="outline" onClick={() => setAsked(false)}>
          Cancel
        </Button>
        {/* px-2: with the largest text on a phone the two still share a row */}
        <Button
          variant="danger"
          className="px-2"
          disabled={!macOnline || busy || blocked}
          onClick={() => void remove()}
        >
          Delete for good
        </Button>
      </div>
    </fieldset>
  )
}
