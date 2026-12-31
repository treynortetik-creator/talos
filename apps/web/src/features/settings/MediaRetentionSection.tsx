// Settings > Storage: how long this Mac keeps chats (config `chat_keep_days`) and the attachments it downloaded
// (`media_keep_days`); keep forever is the default for both. Written through the signed config path like the rest.
// Shortening a time asks first (for attachments with what it would remove as the Mac counted it, the health beat's
// media_by_age), and the Mac waits an hour before it removes anything, so a mis-tap can be put back.
import { appMeetsMin, MEDIA_KEEP_CHOICES } from '@talos-app/protocol'
import { useRef, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import type { Said } from '../../lib/failure.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/index.ts'
import type { SettingsSectionProps } from '../contracts.ts'
import { useHealthStatus } from '../health/useHealthStatus.ts'
import { patchFailure } from '../threads/manage/useThreadPatch.ts'

const label = (d: number | null) => (d === null ? 'Keep forever' : d === 365 ? '1 year' : `${d} days`)
const size = (bytes: number) =>
  bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : bytes >= 1e6
      ? `${Math.round(bytes / 1e6)} MB`
      : `${Math.max(1, Math.round(bytes / 1e3))} KB`

/** The confirm's words for a new setting of `days`, from the Mac's own count when it has sent one. */
export function removalWarning(
  days: number,
  byAge: ReadonlyArray<{ days: number; files: number; bytes: number }> | undefined,
) {
  const s = byAge?.find((x) => x.days === days)
  const what = s
    ? s.files === 0
      ? 'Nothing on your Mac is old enough to be removed yet.'
      : `This removes about ${s.files} file${s.files === 1 ? '' : 's'} (${size(s.bytes)}) older than ${days} days from your Mac.`
    : `This removes attachments older than ${days} days from your Mac.`
  return `${what} They can't be downloaded again. Files still in use are always kept, and nothing is removed for an hour, so you can change it back.`
}

/** The confirm's words before chats are kept for only `days`. */
const chatWarning = (days: number) =>
  `After an hour, messages older than ${days} days are deleted from your Mac, and later ones once they get that old. They can't be brought back. Until the hour is over you can change it back. Claude keeps its own record of each chat, and this doesn't delete it.`

/** The first Talos whose Mac keeps chats for good; an older one deletes after 90 days, whatever this page would say. */
const KEEPS_CHATS = { min_app: '0.1.53' }
/** Whether the Mac says it is that new. Not known yet is no: the row must not promise what the Mac doesn't do. */
const keepsChats = (version = '') => appMeetsMin(/\d+\.\d+\.\d+/.exec(version)?.[0] ?? '', KEEPS_CHATS)

type RowProps = SettingsSectionProps & {
  id: string
  field: 'chat_keep_days' | 'media_keep_days'
  title: string
  hint: string
  /** The confirm's title before the time, its text and its button. */
  ask: string
  warning: (days: number) => string
  confirm: string
}

function KeepRow({ readOnly, id, field, title, hint, ask, warning, confirm }: RowProps) {
  const client = useTalosClient()
  const config = useTalos((s) => s.config)
  const current = config?.[field] ?? null
  const [asking, setAsking] = useState<number | null>(null)
  const selectRef = useRef<HTMLSelectElement>(null)
  const [note, setNote] = useState<Said | null>(null)
  // a save in flight: another choice is not accepted until it lands, or it would be silently dropped
  const [saving, setSaving] = useState(false)
  const apply = async (v: number | null) => {
    setNote(null)
    setSaving(true)
    try {
      await client.patchConfig({ [field]: v })
    } catch (e) {
      setNote(patchFailure(e))
    } finally {
      setSaving(false)
    }
  }
  // keeping longer (or forever) removes nothing more: no question. A shorter time asks first.
  const choose = (v: number | null) => {
    if (v === current || readOnly) return
    if (v !== null && (current === null || v < current)) setAsking(v)
    else void apply(v)
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor={id} className="block">
          {title}
        </label>
        <span className="block text-xs text-text-2">{hint}</span>
        <select
          id={id}
          ref={selectRef}
          className="min-h-11 max-w-xs rounded-button border border-line bg-surface px-3"
          value={current === null ? 'forever' : String(current)}
          disabled={readOnly || !config || saving}
          onChange={(e) => choose(e.target.value === 'forever' ? null : Number(e.target.value))}
        >
          <option value="forever">{label(null)}</option>
          {MEDIA_KEEP_CHOICES.map((d) => (
            <option key={d} value={String(d)}>
              {label(d)}
            </option>
          ))}
          {current !== null && !(MEDIA_KEEP_CHOICES as readonly number[]).includes(current) && (
            <option value={String(current)}>{label(current)}</option>
          )}
        </select>
      </div>
      {saving && (
        <p role="status" className="m-0 text-sm text-text-2">
          Saving…
        </p>
      )}
      {note && <FailureNote said={note} className="m-0 text-sm text-danger" />}
      <Dialog open={asking !== null && !readOnly} onOpenChange={(o) => !o && setAsking(null)}>
        <DialogContent
          onCloseAutoFocus={(e) => {
            // the select opens this dialog without being its trigger, so Radix has nowhere to return focus
            e.preventDefault()
            selectRef.current?.focus()
          }}
        >
          <DialogTitle>
            {ask} {asking === null ? '' : label(asking)}?
          </DialogTitle>
          <DialogDescription>{asking === null ? '' : warning(asking)}</DialogDescription>
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setAsking(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                const v = asking
                setAsking(null)
                // Storage may have turned read-only while this was open: check again before writing
                if (v !== null && !readOnly) void apply(v)
              }}
            >
              {confirm}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export function MediaRetentionSection({ readOnly }: SettingsSectionProps) {
  const { state } = useHealthStatus()
  const byAge = state.status?.beat?.media_by_age
  return (
    <section aria-labelledby="storage" className="flex flex-col gap-3">
      <h2 id="storage" className="m-0 font-display text-xl font-semibold">
        Chats and attachments
      </h2>
      {keepsChats(state.status?.bridge.version) && (
        <KeepRow
          readOnly={readOnly}
          id="chat-keep"
          field="chat_keep_days"
          title="Keep chats on your Mac"
          hint="Your messages and your agent's answers."
          ask="Keep chats for"
          warning={chatWarning}
          confirm="Delete older messages"
        />
      )}
      <KeepRow
        readOnly={readOnly}
        id="media-keep"
        field="media_keep_days"
        title="Keep message attachments on your Mac"
        hint="Files still in use are always kept."
        ask="Keep attachments for"
        warning={(days) => removalWarning(days, byAge)}
        confirm="Remove older files"
      />
    </section>
  )
}
