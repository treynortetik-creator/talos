// The new-thread sheet (docs/THREADS.md): name, icon, color, "what goes here" (the topic the agent routes by) and
// notifications, one owner-signed config.patch on Create. An existing thread is edited on its Overview page
// (../overview/ThreadOverview.tsx), which draws the same fields (ThreadFields.tsx).

import type { ThreadT } from '@talos-app/protocol'
import { useLayoutEffect, useRef } from 'react'
import { cn } from '../../../ui/cn.ts'
import { FailureNote } from '../../../ui/FailureNote.tsx'
import { Button, keepEscapeInBox, Sheet, SheetContent, SheetDescription, SheetTitle } from '../../../ui/index.ts'
import { ThreadIcon } from '../../../ui/ThreadIcon.tsx'
import { useMediaQuery } from '../../settings/useMedia.ts'
import { SIDE_CHAT_BLOCKED } from '../subThreads.ts'
import { ColorField, IconField, NameField, NotifyField, TopicField, UpdateMacNote } from './ThreadFields.tsx'
import { useThreadForm } from './useThreadForm.ts'

export function ThreadEditor({
  open,
  onOpenChange,
  onCreated,
  onCloseAutoFocus,
  defaultName,
  parent,
  canStart = true,
}: {
  parent?: ThreadT
  /** With `parent`: whether a side chat can still be started there (useCanStartSideChat). It can change while the sheet is open. */
  canStart?: boolean
  /** What the name field starts as (the caller knows what the thread is for). */
  defaultName?: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated?: (id: string) => void
  /** Where focus goes on close when the opener is gone. */
  onCloseAutoFocus?: (e: Event) => void
}) {
  const wide = useMediaQuery('(min-width: 768px)')
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={wide ? 'right' : 'bottom'}
        data-testid="thread-settings"
        onEscapeKeyDown={keepEscapeInBox}
        {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
        className={cn('flex flex-col gap-4 overflow-x-hidden', wide && 'w-[min(100vw,28rem)]')}
      >
        {open && (
          <EditorBody
            {...(parent ? { parent } : {})}
            canStart={canStart}
            close={() => onOpenChange(false)}
            {...(onCreated ? { onCreated } : {})}
            {...(defaultName ? { defaultName } : {})}
          />
        )}
      </SheetContent>
    </Sheet>
  )
}

function EditorBody({
  close,
  onCreated,
  defaultName,
  parent,
  canStart,
}: {
  canStart: boolean
  close: () => void
  onCreated?: (id: string) => void
  parent?: ThreadT
  defaultName?: string
}) {
  const form = useThreadForm(undefined, parent ? 'Side chat' : defaultName, parent?.id)
  const { macOnline, rich, err, busy, full, fullNote, nameOk, trimmed } = form

  // The write can finish after Cancel, even while a new editor is open.
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // the Mac away has its own sentence
  const blocked = !!parent && macOnline && !canStart
  const createDisabled = !macOnline || blocked || busy || full || !nameOk
  const create = async () => {
    if (createDisabled) return
    const id = await form.save()
    if (!id || !mounted.current) return
    onCreated?.(id)
    close()
  }

  return (
    <>
      <div className="flex items-center gap-3">
        <ThreadIcon id="general" icon={form.icon || undefined} color={form.color || undefined} size={48} framed />
        <div className="min-w-0 flex-1">
          <SheetTitle className="m-0 truncate font-display text-xl font-semibold">
            {parent ? 'New side chat' : 'New thread'}
          </SheetTitle>
          <SheetDescription data-mask className="m-0 truncate text-sm text-text-2" data-testid="thread-preview-name">
            {parent ? `Under ${parent.name}` : trimmed || 'Untitled'}
          </SheetDescription>
        </div>
      </div>
      {!parent && <p className="m-0 text-sm text-text-2">A thread is one conversation about one topic.</p>}

      <NameField form={form} autoFocus onEnter={() => void create()} />
      {parent ? (
        <p className="m-0 text-sm text-text-2">
          This starts a fresh conversation. Both chats can work on the same files and use your plan limits.
        </p>
      ) : rich ? (
        <>
          <ColorField form={form} />
          <IconField form={form} previewId="general" onClose={close} />
          <TopicField form={form} />
        </>
      ) : (
        <UpdateMacNote form={form} />
      )}
      {!parent && <NotifyField form={form} />}

      {!macOnline && <p className="m-0 text-xs text-text-2">Changes need your Mac online.</p>}
      {blocked && (
        <p role="status" className="m-0 text-xs text-text-2">
          {SIDE_CHAT_BLOCKED}
        </p>
      )}

      <div className="sticky -bottom-4 z-10 -mx-4 mt-auto -mb-4 flex flex-wrap items-center gap-2 border-t border-line bg-surface px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {/* both notes sit beside the button, so they are in view without scrolling the sheet */}
        {err && <FailureNote said={err} className="m-0 w-full text-sm text-danger [overflow-wrap:anywhere]" />}
        {full && (
          <p
            id="thread-limit-note"
            role="status"
            className="m-0 w-full text-sm text-text-2"
            data-testid="thread-limit-note"
          >
            {fullNote}
          </p>
        )}
        <span className="flex-1" />
        <Button variant="ghost" onClick={close}>
          Cancel
        </Button>
        <Button
          disabled={createDisabled}
          onClick={() => void create()}
          {...(full ? { 'aria-describedby': 'thread-limit-note' } : {})}
        >
          {parent ? 'Start side chat' : 'Create thread'}
        </Button>
      </div>
    </>
  )
}
