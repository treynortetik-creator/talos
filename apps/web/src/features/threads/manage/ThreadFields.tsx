// The fields of one thread, as separate components so the create sheet (ThreadEditor) and the Overview page's tabs draw the
// same ones: name, color, icon, "what goes here", notifications. They hold no save logic: that is useThreadForm's.
import { GREEK_THREAD_ICONS, THREAD_COLORS, THREAD_TOPIC_MAX } from '@talos-app/protocol'
import { useState } from 'react'
import { macSpellCheck } from '../../../lib/native/macSpellCheck.ts'
import { cn } from '../../../ui/cn.ts'
import { GreekIcon } from '../../../ui/GreekIcon.tsx'
import { IconCheck, IconSearch } from '../../../ui/icons.tsx'
import { ESCAPE_BOX, Input, isImeKey, searchBoxKeys, Textarea } from '../../../ui/index.ts'
import { ThreadIcon } from '../../../ui/ThreadIcon.tsx'
import { ART_ICONS, ART_LABEL, INK, searchIcons, THREAD_COLOR } from '../../../ui/threadIcons.ts'
import { NOTIFY_LABEL } from '../threadMeta.ts'
import { useAgentName } from '../useThreads.ts'
import type { Notify, ThreadForm } from './useThreadForm.ts'

const figureLabel = (n: string) => n.charAt(0).toUpperCase() + n.slice(1)

export function NameField({
  form,
  autoFocus,
  onEnter,
}: {
  form: ThreadForm
  autoFocus?: boolean
  onEnter: () => void
}) {
  if (form.system) return null
  return (
    <div>
      <label className="block text-sm font-medium" htmlFor="thread-name">
        Name
      </label>
      <Input
        data-mask
        id="thread-name"
        ref={form.nameEl}
        value={form.name}
        maxLength={40}
        autoFocus={autoFocus ?? false}
        placeholder="Short topic name"
        onChange={(e) => form.setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.repeat && !isImeKey(e.nativeEvent)) onEnter()
        }}
        aria-invalid={form.nameIssue ? true : undefined}
        aria-describedby={form.nameIssue ? 'thread-name-issue' : undefined}
        className="mt-1"
      />
      {form.nameIssue && (
        <p id="thread-name-issue" role="alert" data-testid="thread-name-issue" className="m-0 mt-1 text-sm text-danger">
          {form.nameIssue}
        </p>
      )}
    </div>
  )
}

export function ColorField({ form }: { form: ThreadForm }) {
  const { color, setColor } = form
  return (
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
  )
}

export function IconField({ form, previewId, onClose }: { form: ThreadForm; previewId: string; onClose?: () => void }) {
  const { icon, setIcon } = form
  const [q, setQ] = useState('')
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
          onKeyDown={searchBoxKeys({ value: q, onClear: () => setQ(''), ...(onClose ? { onClose } : {}) })}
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
  )
}

export function TopicField({ form }: { form: ThreadForm }) {
  const agent = useAgentName()
  if (form.system) return null
  return (
    <div>
      <label className="block text-sm font-medium" htmlFor="thread-topic">
        What goes here
      </label>
      <Textarea
        id="thread-topic"
        spellCheck={macSpellCheck()}
        value={form.topic}
        rows={2}
        maxLength={THREAD_TOPIC_MAX}
        placeholder="One line on this thread's topic"
        onChange={(e) => form.setTopic(e.target.value)}
        className="mt-1 min-h-0 resize-none text-sm"
      />
      <p className="m-0 pt-1 text-xs text-text-2">{agent} reads this to decide what to post here.</p>
    </div>
  )
}

/** Shown instead of the icon, color and topic fields on a Mac that predates `threads/2`. */
export function UpdateMacNote({ form }: { form: ThreadForm }) {
  return (
    <>
      <p className="m-0 rounded-button border border-line p-2 text-xs text-text-2" data-testid="threads-update-mac">
        Update Talos on your Mac to pick icons, colors and topics.
      </p>
      {/* a note from before topics lived in config: still readable here, since nothing else shows it any more */}
      {form.localNote && (
        <p className="m-0 text-sm" data-testid="thread-device-note">
          <span className="block text-xs text-text-2">Note kept on this device</span>
          {form.localNote}
        </p>
      )}
    </>
  )
}

/** `named`: something above it says Notifications already. */
export function NotifyField({ form, named = false }: { form: ThreadForm; named?: boolean }) {
  const { notify, pickNotify, notifyErr } = form
  return (
    <fieldset className="m-0 border-0 p-0">
      <legend className={named ? 'sr-only' : 'mb-1 text-sm font-medium'}>Notifications</legend>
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
        On all your devices. Events from your integrations count as replies, so Needs you only does not push for them.
      </p>
      {notifyErr && (
        <p role="alert" className="m-0 pt-1 text-xs text-danger" data-testid="notify-error">
          {notifyErr}
        </p>
      )}
    </fieldset>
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
