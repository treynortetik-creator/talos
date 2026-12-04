// The thread settings sheet (docs/THREADS.md): create or edit one thread. Name, icon, color, "what goes here" (the
// topic the agent routes by), notifications, default thread, archive. One owner-signed config.patch per Save.

import { GREEK_THREAD_ICONS, THREAD_COLORS, THREAD_TOPIC_MAX, type ThreadT } from '@talos-app/protocol'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { cn } from '../../../ui/cn.ts'
import { GreekIcon } from '../../../ui/GreekIcon.tsx'
import { IconCheck, IconSearch } from '../../../ui/icons.tsx'
import {
  Button,
  ESCAPE_BOX,
  Input,
  keepEscapeInBox,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  searchBoxKeys,
  Textarea,
} from '../../../ui/index.ts'
import { ThreadIcon } from '../../../ui/ThreadIcon.tsx'
import { ART_ICONS, ART_LABEL, INK, searchIcons, THREAD_COLOR } from '../../../ui/threadIcons.ts'
import { newThread } from '../../agent-config/patch.ts'
import { useAwaitingOwner } from '../../cards/useAwaitingOwner.ts'
import { THREAD_FILES_TITLE, threadFilesPath, useThreadFilesOn } from '../../files/threadFilesLink.ts'
import { useMediaQuery } from '../../settings/useMedia.ts'
import { Instructions } from '../../thread-sessions/Instructions.tsx'
import { OwnSession } from '../../thread-sessions/OwnSession.tsx'
import { NOTIFY_LABEL, setDescription, useDescription } from '../threadMeta.ts'
import { useAgentName } from '../useThreads.ts'
import { UnderPicker } from './UnderPicker.tsx'
import { useThreadPatch } from './useThreadPatch.ts'

const MAX_THREADS = 40
const figureLabel = (n: string) => n.charAt(0).toUpperCase() + n.slice(1)
type Notify = ThreadT['notify']

export function ThreadEditor({
  open,
  onOpenChange,
  thread,
  onCreated,
  onCloseAutoFocus,
  defaultName,
}: {
  /** What the name field starts as when creating (the caller knows what the thread is for). */
  defaultName?: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Absent = create a new thread. */
  thread?: ThreadT | undefined
  onCreated?: (id: string) => void
  /** Where focus goes on close when the opener is gone (the phone menu closes as this opens). */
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
        // editing: don't pop the phone keyboard by focusing the name; creating: the name field takes focus (autoFocus)
        onOpenAutoFocus={(e) => {
          if (thread) {
            e.preventDefault()
            ;(e.currentTarget as HTMLElement | null)?.focus()
          }
        }}
        className={cn('flex flex-col gap-4', wide && 'w-[min(100vw,28rem)]')}
      >
        {open && (
          <EditorBody
            key={thread?.id ?? 'new'}
            thread={thread}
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
  thread,
  close,
  onCreated,
  defaultName,
}: {
  thread?: ThreadT | undefined
  close: () => void
  onCreated?: (id: string) => void
  defaultName?: string
}) {
  const agent = useAgentName()
  const { threads, defaultThread, macOnline, rich, err, busy, apply } = useThreadPatch()
  const localNote = useDescription(thread?.id ?? '')
  const creating = !thread
  const system = thread?.kind === 'system'
  const [name, setName] = useState(thread?.name ?? defaultName ?? '')
  const [icon, setIcon] = useState(thread?.icon ?? '')
  const [color, setColor] = useState(thread?.color ?? '')
  const [topic, setTopic] = useState(thread?.topic ?? localNote)
  const [notify, setNotify] = useState<Notify>(thread?.notify ?? 'all')
  const [notifyErr, setNotifyErr] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const live = threads.find((t) => t.id === thread?.id) ?? thread
  const isDefault = !!thread && defaultThread === thread.id
  const trimmed = name.trim()
  const nameOk = trimmed.length >= 1 && trimmed.length <= 40
  const full = creating && threads.length >= MAX_THREADS
  const previewId = thread?.id ?? 'general'

  const fields = (t: ThreadT): ThreadT => {
    const out: ThreadT = { ...t, name: system ? t.name : trimmed, notify }
    if (rich) {
      delete out.icon
      delete out.color
      if (icon) out.icon = icon
      if (color) out.color = color
      if (!system) {
        delete out.topic
        if (topic.trim()) out.topic = topic.trim().slice(0, THREAD_TOPIC_MAX)
      }
    }
    return out
  }

  const save = async () => {
    if (!nameOk && !system) return
    let id = thread?.id
    const ok = await apply((latest) => {
      if (thread) return latest.map((t) => (t.id === thread.id ? fields(t) : t))
      const t = fields(newThread(trimmed, latest, new Date().toISOString()))
      id = t.id
      return [...latest, { ...t, order: latest.length }]
    })
    if (ok) {
      if (rich && id) setDescription(id, '') // the note now lives in config, where the agent can read it
      if (!thread && id) onCreated?.(id)
      close()
    }
  }

  // Notifications apply at once (no Save needed). If the Mac does not take the change, the pill goes back to the saved
  // value and the reason shows: it must never keep reading as the new value (audit U11).
  const pickNotify = async (n: Notify) => {
    if (!thread) return setNotify(n) // a thread being created sends it with Create
    const before = notify
    setNotify(n)
    setNotifyErr(null)
    const ok = await apply((latest) => latest.map((t) => (t.id === thread.id ? { ...t, notify: n } : t)))
    if (!ok) {
      setNotify(before)
      setNotifyErr('Not changed. Your Mac did not take it.')
    }
  }
  const toggleArchive = async () => {
    if (!live) return
    await apply((latest) => latest.map((t) => (t.id === live.id ? { ...t, archived: !t.archived } : t)))
  }
  const pendingCards = useAwaitingOwner(thread?.id ?? '').length
  const activeCount = threads.filter((t) => !t.archived && t.id !== 'inbox').length
  const archiveBlocked = !live?.archived && (isDefault || activeCount <= 1)

  const glyphs = searchIcons(q)
  const figures = GREEK_THREAD_ICONS.filter((n) => !q.trim() || n.includes(q.trim().toLowerCase()))
  const arts = ART_ICONS.filter((a) => !q.trim() || ART_LABEL[a].toLowerCase().includes(q.trim().toLowerCase()))
  const tile = (selected: boolean) =>
    cn(
      'grid size-11 place-items-center rounded-button border text-text transition-colors duration-[var(--dur-1)]',
      selected
        ? 'border-text bg-surface-2 shadow-[inset_0_0_0_1px_var(--text)]'
        : 'border-transparent hover:bg-surface-2',
    )

  return (
    <>
      <div className="flex items-center gap-3">
        <ThreadIcon id={previewId} icon={icon || undefined} color={color || undefined} size={48} framed />
        <div className="min-w-0 flex-1">
          <SheetTitle className="m-0 truncate font-display text-xl font-semibold">
            {creating ? 'New thread' : 'Thread settings'}
          </SheetTitle>
          <SheetDescription className="m-0 truncate text-sm text-text-2" data-testid="thread-preview-name">
            {trimmed || 'Untitled'}
          </SheetDescription>
        </div>
      </div>

      {thread && (
        <div className="flex flex-wrap gap-2">
          <SearchThisThread id={thread.id} close={close} />
          {!thread.archived && <ThreadFilesButton id={thread.id} close={close} />}
        </div>
      )}

      {!system && (
        <div>
          <label className="block text-sm font-medium" htmlFor="thread-name">
            Name
          </label>
          <Input
            id="thread-name"
            value={name}
            maxLength={40}
            autoFocus={creating}
            placeholder="Short topic name"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void save()
            }}
            className="mt-1"
          />
        </div>
      )}

      {rich ? (
        <>
          <fieldset className="m-0 border-0 p-0">
            <legend className="mb-1 text-sm font-medium">
              Color{' '}
              <span className="font-normal text-text-2">
                {color && Object.hasOwn(THREAD_COLOR, color)
                  ? THREAD_COLOR[color as keyof typeof THREAD_COLOR].label
                  : 'Default'}
              </span>
            </legend>
            <div className="flex flex-wrap gap-1.5" data-testid="color-swatches">
              <Swatch label="Default" selected={!color} onClick={() => setColor('')} />
              {THREAD_COLORS.map((c) => (
                <Swatch
                  key={c}
                  label={THREAD_COLOR[c].label}
                  hex={THREAD_COLOR[c].hex}
                  selected={color === c}
                  onClick={() => setColor(c)}
                />
              ))}
            </div>
          </fieldset>

          <fieldset className="m-0 border-0 p-0">
            <legend className="mb-1 text-sm font-medium">Icon</legend>
            <div className="relative">
              <IconSearch
                width={16}
                height={16}
                className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-text-2"
              />
              <Input
                aria-label="Search icons"
                placeholder="Search icons"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={searchBoxKeys({ value: q, onClear: () => setQ(''), onClose: close })}
                {...ESCAPE_BOX}
                className="pl-9"
              />
            </div>
            <div
              data-testid="icon-grid"
              className="mt-2 grid max-h-52 grid-cols-[repeat(auto-fill,minmax(2.75rem,1fr))] gap-1 overflow-y-auto rounded-button border border-line p-1"
            >
              {!q.trim() && (
                <button
                  type="button"
                  aria-label="Automatic icon"
                  title="Automatic"
                  aria-pressed={!icon}
                  onClick={() => setIcon('')}
                  className={tile(!icon)}
                >
                  <ThreadIcon id={previewId} size={32} framed />
                </button>
              )}
              {figures.map((n) => (
                <button
                  key={n}
                  type="button"
                  aria-label={`${figureLabel(n)} figure icon`}
                  title={figureLabel(n)}
                  aria-pressed={icon === n}
                  data-testid={`greek-pick-${n}`}
                  onClick={() => setIcon(n)}
                  className={tile(icon === n)}
                >
                  <GreekIcon name={n} size={32} />
                </button>
              ))}
              {glyphs.map((g) => (
                <button
                  key={g.key}
                  type="button"
                  aria-label={`${g.label} icon`}
                  title={g.label}
                  aria-pressed={icon === g.key}
                  onClick={() => setIcon(g.key)}
                  className={tile(icon === g.key)}
                >
                  <g.C width={22} height={22} strokeWidth={2} aria-hidden="true" />
                </button>
              ))}
              {arts.map((a) => (
                <button
                  key={a}
                  type="button"
                  aria-label={`${ART_LABEL[a]} icon`}
                  title={ART_LABEL[a]}
                  aria-pressed={icon === `art-${a}`}
                  onClick={() => setIcon(`art-${a}`)}
                  className={tile(icon === `art-${a}`)}
                >
                  <ThreadIcon id={a} icon={`art-${a}`} size={30} framed />
                </button>
              ))}
              {glyphs.length === 0 && arts.length === 0 && figures.length === 0 && (
                <p className="col-span-full m-0 p-2 text-sm text-text-2">No icon matches “{q.trim()}”.</p>
              )}
            </div>
          </fieldset>

          {!system && (
            <div>
              <label className="block text-sm font-medium" htmlFor="thread-topic">
                What goes here
              </label>
              <Textarea
                id="thread-topic"
                value={topic}
                rows={2}
                maxLength={THREAD_TOPIC_MAX}
                placeholder="One line on this thread's topic"
                onChange={(e) => setTopic(e.target.value)}
                className="mt-1 min-h-0 resize-none text-sm"
              />
              <p className="m-0 pt-1 text-xs text-text-2">{agent} reads this to decide what to post here.</p>
            </div>
          )}
        </>
      ) : (
        <>
          <p className="m-0 rounded-button border border-line p-2 text-xs text-text-2" data-testid="threads-update-mac">
            Update Talos on your Mac to pick icons, colors and topics.
          </p>
          {/* a note from before topics lived in config: still readable here, since nothing else shows it any more */}
          {localNote && (
            <p className="m-0 text-sm" data-testid="thread-device-note">
              <span className="block text-xs text-text-2">Note kept on this device</span>
              {localNote}
            </p>
          )}
        </>
      )}

      <fieldset className="m-0 border-0 p-0">
        <legend className="mb-1 text-sm font-medium">Notifications</legend>
        <div className="flex flex-wrap gap-1.5">
          {(Object.keys(NOTIFY_LABEL) as Notify[]).map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={notify === n}
              onClick={() => void pickNotify(n)}
              className={cn(
                'inline-flex min-h-11 items-center gap-1.5 rounded-pill border px-3 text-sm',
                notify === n ? 'border-text bg-surface-2 font-semibold' : 'border-line hover:bg-surface-2',
              )}
            >
              {notify === n && <IconCheck width={16} height={16} />}
              {NOTIFY_LABEL[n]}
            </button>
          ))}
        </div>
        <p className="m-0 pt-1 text-xs text-text-2">
          Events from your integrations count as replies, so Needs you only does not push for them.
        </p>
        {notifyErr && (
          <p role="alert" className="m-0 pt-1 text-xs text-danger" data-testid="notify-error">
            {notifyErr}
          </p>
        )}
      </fieldset>

      {/* Sub-threads: hidden unless this Mac takes them (subthreads/1); the Mac judges the rules again and its refusal shows */}
      {!creating && live && (
        <UnderPicker
          thread={live}
          threads={threads}
          locked={!macOnline || busy}
          save={
            (parent) =>
              parent
                ? apply((latest) => latest.map((t) => (t.id === live.id ? { ...t, parent_id: parent } : t)))
                : apply((latest) => latest, {}, { clearParent: new Set([live.id]) }) // sent as parent_id: null
          }
        />
      )}

      {/* Option C (docs/OPTION-C.md 9.2): hidden unless the owner allowed thread sessions and this thread may have one */}
      {!creating && live && <OwnSession thread={live} />}
      {!creating && live && <Instructions thread={live} />}

      {!macOnline && <p className="m-0 text-xs text-text-2">Changes need your Mac online.</p>}
      {full && <p className="m-0 text-xs text-text-2">You have the maximum of {MAX_THREADS} threads.</p>}
      {!creating && !live?.archived && pendingCards > 0 && (
        <p className="m-0 text-xs text-warn" data-testid="archive-cards-note">
          {pendingCards === 1 ? '1 card here still needs you.' : `${pendingCards} cards here still need you.`} They stay
          in Needs you if you archive this thread.
        </p>
      )}
      {!creating && isDefault && !live?.archived && (
        <p className="m-0 text-xs text-text-2">To archive the default thread, make another thread the default.</p>
      )}
      {err && (
        <p role="alert" className="m-0 text-sm text-danger">
          {err}
        </p>
      )}

      <div className="sticky -bottom-4 z-10 -mx-4 mt-auto -mb-4 flex flex-wrap items-center gap-2 border-t border-line bg-surface px-4 pt-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {!creating && !system && live && (
          <div className="flex flex-col items-start gap-0.5">
            <Button
              variant="danger"
              disabled={!macOnline || busy || archiveBlocked}
              onClick={() => void toggleArchive()}
              title={archiveBlocked && isDefault ? 'Pick another default thread first' : undefined}
            >
              {live.archived ? 'Restore thread' : 'Archive thread'}
            </Button>
            <span className="text-xs text-text-2" data-testid="archive-only-note">
              Archive only: a thread can't be deleted. Restore it any time.
            </span>
          </div>
        )}
        <span className="flex-1" />
        <Button variant="ghost" onClick={close}>
          Cancel
        </Button>
        <Button disabled={!macOnline || busy || full || (!system && !nameOk)} onClick={() => void save()}>
          {creating ? 'Create thread' : 'Save'}
        </Button>
      </div>
    </>
  )
}

/** The thread's own search lives here now that its header has no search icon. */
function SearchThisThread({ id, close }: { id: string; close: () => void }) {
  const nav = useNavigate()
  return (
    <Button
      variant="outline"
      className="self-start"
      onClick={() => {
        close()
        nav(`/search?thread=${encodeURIComponent(id)}`)
      }}
    >
      <IconSearch width={18} height={18} aria-hidden="true" />
      Search this thread
    </Button>
  )
}

function Swatch({
  label,
  hex,
  selected,
  onClick,
}: {
  label: string
  hex?: string
  selected: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-label={`${label} color`}
      title={label}
      aria-pressed={selected}
      onClick={onClick}
      data-swatch={hex ? label : 'default'}
      className={cn(
        'grid size-11 place-items-center rounded-pill',
        selected ? 'shadow-[0_0_0_2px_var(--surface),0_0_0_4px_var(--text)]' : '',
      )}
    >
      <span
        className="grid size-9 place-items-center rounded-pill shadow-[inset_0_0_0_1.5px_var(--talos-black)]"
        style={{ background: hex ?? 'var(--talos-cream)' }}
      >
        {selected ? (
          <IconCheck width={18} height={18} color={INK} strokeWidth={2.6} />
        ) : hex ? null : (
          <span className="block h-0.5 w-5 rotate-[-45deg] bg-[var(--talos-black)]" />
        )}
      </span>
    </button>
  )
}

/** The thread's folder on the Mac (Thread files), when the Mac shares thread folders. */
function ThreadFilesButton({ id, close }: { id: string; close: () => void }) {
  const nav = useNavigate()
  if (!useThreadFilesOn()) return null
  return (
    <Button
      variant="outline"
      onClick={() => {
        close()
        nav(threadFilesPath(id))
      }}
      data-testid="thread-files-open"
    >
      {THREAD_FILES_TITLE}
    </Button>
  )
}
