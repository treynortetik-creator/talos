// The list that opens over the box when the owner types `@`: the other threads, by name. Choosing one writes `@Name`, which is
// the link itself (protocol thread-mentions.ts). It opens for typing only, never for words put in the box or a moved caret.

import { type ThreadT, threadNameKey } from '@talos-app/protocol'
import {
  type Dispatch,
  type KeyboardEvent,
  type RefObject,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from 'react'
import { cn } from '../../ui/cn.ts'
import { IconThreads } from '../../ui/icons.tsx'
import { useLinkableThreads } from '../threads/ThreadMentionText.tsx'
import { ThreadName } from '../threads/ThreadName.tsx'
import { detectMention, replaceMention } from './mentionTrigger.ts'

export const MENTION_LIST = 'mention-list'
export const mentionOptionId = (t: ThreadT) => `mention-opt-${t.id}`

/** Names that start with the query first, then those with a word that does, then those that hold it anywhere. */
function matching(threads: ThreadT[], typed: string): ThreadT[] {
  const query = threadNameKey(typed)
  const rank = (t: ThreadT) => {
    const name = threadNameKey(t.name)
    return name.startsWith(query) ? 0 : name.includes(` ${query}`) ? 1 : name.includes(query) ? 2 : 3
  }
  return threads
    .map((t) => ({ t, r: rank(t) }))
    .filter((x) => x.r < 3)
    .sort((a, b) => a.r - b.r)
    .map((x) => x.t)
}

export function useThreadMentionPicker(o: {
  threadId: string
  text: string
  setText: Dispatch<SetStateAction<string>>
  taRef: RefObject<HTMLTextAreaElement | null>
}) {
  const { threadId, text, setText, taRef } = o
  const threads = useLinkableThreads(threadId)
  // What was last typed and where the caret was left: any other text or caret closes the list
  const [typed, setTyped] = useState<{ text: string; caret: number } | null>(null)
  const [activeId, setActiveId] = useState<string | null>(null)
  const pickedByEnter = useRef(false)
  const trigger = typed && typed.text === text ? detectMention(text, typed.caret) : null
  const items = trigger ? matching(threads, trigger.query) : []
  const open = trigger !== null && items.length > 0
  const active = Math.max(
    0,
    items.findIndex((t) => t.id === activeId),
  )

  const choose = (t: ThreadT) => {
    const ta = taRef.current
    if (!trigger || !ta) return
    const next = replaceMention(text, trigger, `@${t.name.trim()} `)
    setTyped(null)
    ta.value = next.text
    setText(next.text)
    ta.focus({ preventScroll: true })
    ta.setSelectionRange(next.cursor, next.cursor)
  }

  return {
    open,
    items,
    active,
    choose,
    setActive: (t: ThreadT) => setActiveId(t.id),
    onTyped: (ta: HTMLTextAreaElement) => {
      setTyped({ text: ta.value, caret: ta.selectionStart })
      setActiveId(null)
    },
    onCaret: (ta: HTMLTextAreaElement) =>
      setTyped((cur) => (cur && (cur.caret !== ta.selectionStart || ta.selectionEnd !== cur.caret) ? null : cur)),
    /** Takes a key while the list is open; true = taken. */
    onKey: (e: KeyboardEvent): boolean => {
      // An Enter still held down after it chose a thread must not send the message
      if (e.key === 'Enter' && e.repeat && (pickedByEnter.current || open)) return true
      pickedByEnter.current = false
      if (!open || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return false
      const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
      if (step) setActiveId(items[(active + step + items.length) % items.length]?.id ?? null)
      else if (e.key === 'Escape') setTyped(null)
      else if (e.key === 'Enter' || e.key === 'Tab') {
        pickedByEnter.current = e.key === 'Enter'
        choose(items[active] as ThreadT)
      } else return false
      return true
    },
  }
}

export type ThreadMentionPickerState = ReturnType<typeof useThreadMentionPicker>

export function ThreadMentionPicker({ picker, threadId }: { picker: ThreadMentionPickerState; threadId: string }) {
  const threads = useLinkableThreads(threadId)
  const current = picker.items[picker.active]
  const activeId = picker.open && current ? mentionOptionId(current) : ''
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId])
  if (!picker.open) return null
  return (
    <div
      role="listbox"
      id={MENTION_LIST}
      aria-label="Threads"
      className="incised absolute inset-x-2 bottom-full z-10 mb-1 max-h-[45dvh] overflow-y-auto rounded-card border border-line bg-surface p-1"
    >
      {picker.items.map((t, i) => {
        const parent = t.parent_id ? threads.find((p) => p.id === t.parent_id) : undefined
        return (
          // biome-ignore lint/a11y/useKeyWithClickEvents: the textarea owns the keys (combobox pattern)
          <div
            key={t.id}
            role="option"
            id={mentionOptionId(t)}
            tabIndex={-1}
            aria-selected={i === picker.active}
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onMouseMove={() => picker.setActive(t)}
            onClick={() => picker.choose(t)}
            className={cn(
              'flex min-h-11 cursor-pointer items-center gap-3 rounded-button px-3 py-1.5',
              i === picker.active && 'bg-surface-2',
            )}
          >
            <IconThreads width={16} height={16} className="shrink-0 text-text-2" />
            <ThreadName thread={t} className="min-w-0 truncate text-sm" />
            {parent && (
              <span data-mask className="ml-auto max-w-[45%] shrink-0 truncate text-xs text-text-2">
                In {parent.name}
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}
