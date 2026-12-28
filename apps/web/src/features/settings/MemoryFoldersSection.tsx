// Settings > Memory folders: which folders of the agent folder thread sessions may look up notes in (owner, 2026-11-15; before
// this only `talos-app memory init` in a terminal could set them, and a new user saw nothing). Ticked folders are what the
// lookup may open; Save sends the owner's signed choice and the Mac checks every name against its own listing. No confirm: it is the
// owner's own choice. A Mac that is offline means nothing was saved, and this says so.
import {
  MEMORY_FOLDER_NOTES_MAX,
  MEMORY_ROOTS_FEATURE,
  MEMORY_ROOTS_MAX,
  MEMORY_ROOTS_WORDING,
} from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { TalosClientError, useTalosClient } from '../../lib/client.ts'
import { type Failure, failure, type Said } from '../../lib/failure.ts'
import { macWords } from '../../lib/hostWords.ts'
import { isPlainReason } from '../../lib/plainReason.ts'
import type { MemoryFolders } from '../../lib/v2Client.ts'
import { useFeature } from '../../lib/v2Client.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Button, Switch } from '../../ui/index.ts'
import type { SectionProps } from './sections.tsx'

/** The Mac's reason when it is written for a person; its broken-file sentence names a command, so it gets its own here. */
const words = (why: string, fallback: string) => {
  if (why === MEMORY_ROOTS_WORDING.broken)
    return 'The folder settings on your Mac have a mistake in them. Tell the person who helps you with Talos.'
  return isPlainReason(why) ? why : fallback
}

export const MEMORY_FOLDERS_TEXT = {
  title: 'Memory folders',
  intro:
    'Pick the folders of your agent folder where thread sessions may look up notes. Nothing else in the agent folder is opened to that lookup.',
  loading: 'Asking your Mac…',
  get offline() {
    return macWords("Your Mac is offline, so the folders can't be listed or saved now.")
  },
  notSaved: "Your Mac didn't get this, so nothing was saved. Try again when it's online.",
  updateMac: 'Update Talos on your Mac to pick Memory folders here.',
  changedElsewhere: 'Your folder choice was changed on another device or tab. Review the ticks, then Save again.',
  save: 'Save',
  limit: `You can share up to ${MEMORY_ROOTS_MAX} folders. Untick one to pick another.`,
  saving: 'Saving…',
  none: 'Your agent folder has no folders to show.',
  indexEmpty: 'Talos found no notes it can use in the folders you picked. Pick a folder with notes in it.',
  indexMissing:
    "Your Mac couldn't make its list of your notes, so Talos can't bring them up. Restart Talos on your Mac.",
  // the Mac counts only up to MEMORY_FOLDER_NOTES_MAX, so a count at the cap is a floor, not a total
  notes: (n: number) => (n >= MEMORY_FOLDER_NOTES_MAX ? `${n}+ notes` : `${n} ${n === 1 ? 'note' : 'notes'}`),
} as const

export function MemoryFoldersSection({ readOnly }: SectionProps) {
  const client = useTalosClient()
  const feature = useFeature(MEMORY_ROOTS_FEATURE)
  const [data, setData] = useState<MemoryFolders | null>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [note, setNote] = useState<({ bad: boolean } & Failure) | null>(null)
  const [listError, setListError] = useState<Said | null>(null)
  const [busy, setBusy] = useState(false)
  const mf = client.memoryFolders
  // the latest listing and ticks, readable from the refresh effect: a refresh keeps the owner's unsaved edits on top of it
  const live = useRef<{ data: MemoryFolders | null; picked: Set<string> }>({ data: null, picked: new Set() })
  live.current = { data, picked }

  // a tick only for a folder that is listed: one the Mac keeps but cannot show is never sent back
  const take = (d: MemoryFolders) => {
    setData(d)
    setPicked(new Set(d.chosen.filter((n) => d.folders.some((f) => f.name === n))))
  }

  useEffect(() => {
    if (feature !== 'on' || !mf) return
    let alive = true
    mf.list().then(
      (d) => {
        if (!alive) return
        setListError(null)
        const { data: old, picked: mine } = live.current
        const next = new Set(d.chosen.filter((n) => d.folders.some((f) => f.name === n)))
        if (old) {
          // pending edits = ticks that differ from the previous listing's choice; reapply them for folders still present
          const was = new Set(old.chosen.filter((n) => old.folders.some((f) => f.name === n)))
          for (const n of was) if (!mine.has(n)) next.delete(n)
          // the owner's new ticks go on top of the newer choice only up to the limit the relay and the Mac enforce
          for (const n of mine)
            if (!was.has(n) && next.size < MEMORY_ROOTS_MAX && d.folders.some((f) => f.name === n)) next.add(n)
        }
        setData(d)
        setPicked(next)
      },
      (e) =>
        alive &&
        setListError(
          e instanceof TalosClientError && e.code === 'mac_offline'
            ? MEMORY_FOLDERS_TEXT.offline
            : failure(e, words(String(e.message), "Talos couldn't load your folders.")),
        ),
    )
    return () => {
      alive = false
    }
  }, [feature, mf])

  const tidy = async (enabled: boolean) => {
    if (!mf?.setOvernight || !data?.overnight || busy) return
    setBusy(true)
    setNote(null)
    try {
      const overnight = await mf.setOvernight(enabled, data.overnight.etag)
      setData((old) => old && { ...old, overnight })
    } catch (e) {
      setNote({ ...failure(e, "Couldn't confirm the change. Check Schedules and try again."), bad: true })
    } finally {
      setBusy(false)
    }
  }

  const shown = data ? [...new Set(data.chosen)].filter((n) => data.folders.some((f) => f.name === n)) : []
  const changed = data !== null && (picked.size !== shown.length || shown.some((n) => !picked.has(n)))
  const save = async () => {
    if (!mf || !data) return
    setBusy(true)
    setNote(null)
    try {
      // a tab that was open before another one saved must not silently undo that save: re-read, and if the Mac's choice moved
      // since this tab loaded it, keep the owner's own changes on top of the newer choice and ask for a second Save
      const fresh = await mf.list()
      const listed = (x: MemoryFolders) => x.chosen.filter((n) => x.folders.some((f) => f.name === n))
      const was = new Set(shown)
      const now = new Set(listed(fresh))
      if (!fresh.error && (was.size !== now.size || [...was].some((n) => !now.has(n)))) {
        const next = new Set(now)
        for (const n of was) if (!picked.has(n)) next.delete(n)
        let dropped = false
        for (const n of picked)
          if (!was.has(n) && fresh.folders.some((f) => f.name === n)) {
            if (next.size < MEMORY_ROOTS_MAX) next.add(n)
            else dropped = true
          }
        setData(fresh)
        setPicked(new Set([...next].filter((n) => fresh.folders.some((f) => f.name === n))))
        setNote({
          text: dropped
            ? `${MEMORY_FOLDERS_TEXT.changedElsewhere} ${MEMORY_FOLDERS_TEXT.limit}`
            : MEMORY_FOLDERS_TEXT.changedElsewhere,
          bad: true,
        })
        return
      }
      const d = await mf.set([...picked])
      if (d.error) {
        // a refused save keeps the ticks that are still listed, so the owner reviews and retries instead of rebuilding them
        const gone = [...picked].filter((n) => !d.folders.some((f) => f.name === n))
        setData(d)
        setPicked(new Set([...picked].filter((n) => !gone.includes(n))))
        setNote({ text: gone.length ? `${d.error} Not found now: ${gone.join(', ')}.` : d.error, bad: true })
        return
      }
      take(d)
      setNote({
        text: d.chosen.length
          ? MEMORY_ROOTS_WORDING.saved
          : d.enabled
            ? MEMORY_ROOTS_WORDING.nestedKept
            : MEMORY_ROOTS_WORDING.off,
        bad: false,
      })
    } catch (e) {
      setNote({
        ...failure(
          e,
          e instanceof TalosClientError && e.code === 'mac_offline'
            ? MEMORY_FOLDERS_TEXT.notSaved
            : words(
                String((e as Error).message),
                "Talos can't tell whether your Mac saved that. Close Settings and open it again to check.",
              ),
        ),
        bad: true,
      })
    } finally {
      setBusy(false)
    }
  }

  const linksOnly = data?.overnight?.job_enabled && !data.overnight.enabled
  const tidyDisabled = readOnly || busy || feature !== 'on'
  return (
    <section aria-labelledby="memory-folders" className="flex flex-col gap-3" data-testid="memory-folders">
      <h2 id="memory-folders" className="m-0 text-base font-semibold">
        {MEMORY_FOLDERS_TEXT.title}
      </h2>
      <p className="m-0 text-sm text-text-2">{MEMORY_FOLDERS_TEXT.intro}</p>
      {feature === 'off' || !mf ? (
        <p className="m-0 text-sm text-text-2">{MEMORY_FOLDERS_TEXT.updateMac}</p>
      ) : feature === 'needs_mac' && data === null ? (
        <p role="status" className="m-0 text-sm text-text-2">
          {MEMORY_FOLDERS_TEXT.offline}
        </p>
      ) : data === null ? (
        !listError &&
        !note && (
          <p role="status" className="m-0 text-sm text-text-2">
            {MEMORY_FOLDERS_TEXT.loading}
          </p>
        )
      ) : data.folders.length === 0 ? (
        <p className="m-0 text-sm text-text-2">{data.error ?? MEMORY_FOLDERS_TEXT.none}</p>
      ) : (
        <>
          <fieldset className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0" disabled={readOnly || busy}>
            <legend className="sr-only">{MEMORY_FOLDERS_TEXT.title}</legend>
            {data.folders.map((f) => (
              <label key={f.name} className="flex min-h-11 items-center gap-3 rounded-button px-2 hover:bg-surface-2">
                <input
                  type="checkbox"
                  className="size-5 accent-accent"
                  checked={picked.has(f.name)}
                  disabled={!picked.has(f.name) && picked.size >= MEMORY_ROOTS_MAX}
                  onChange={(e) => {
                    setNote(null)
                    setPicked((p) => {
                      const next = new Set(p)
                      if (e.target.checked) next.add(f.name)
                      else next.delete(f.name)
                      return next
                    })
                  }}
                />
                <span className="min-w-0 flex-1 truncate">{f.name}</span>
                <span className="shrink-0 text-sm text-text-2">{MEMORY_FOLDERS_TEXT.notes(f.notes)}</span>
              </label>
            ))}
          </fieldset>
          {picked.size >= MEMORY_ROOTS_MAX && (
            <p role="status" className="m-0 text-sm text-text-2">
              {MEMORY_FOLDERS_TEXT.limit}
            </p>
          )}
          <div>
            <Button onClick={() => void save()} disabled={readOnly || busy || !changed} className="min-h-11">
              {busy ? MEMORY_FOLDERS_TEXT.saving : MEMORY_FOLDERS_TEXT.save}
            </Button>
          </div>
        </>
      )}
      {data?.index && data.index.state !== 'ok' && (
        <FailureNote
          said={data.index.state === 'empty' ? MEMORY_FOLDERS_TEXT.indexEmpty : MEMORY_FOLDERS_TEXT.indexMissing}
          role="status"
          className="m-0 text-sm text-warn"
        />
      )}
      {data?.overnight && mf?.setOvernight && (
        <div>
          <div className="flex min-h-11 items-center justify-between gap-3">
            <label htmlFor="overnight-notes" className="text-base font-medium">
              Tidy up notes overnight
            </label>
            <Switch
              id="overnight-notes"
              checked={data.overnight.enabled}
              disabled={tidyDisabled}
              aria-describedby="overnight-help"
              onCheckedChange={(v) => void tidy(v)}
            />
          </div>
          <div className="flex items-start gap-2">
            <p id="overnight-help" className="m-0 text-sm text-text-2">
              {linksOnly
                ? 'Links related notes each night. Turn this on to fix outdated ones as well.'
                : 'Links related notes and fixes outdated ones.'}{' '}
              {data.overnight.brief_enabled
                ? 'Your morning brief says what changed and how to undo it.'
                : 'Ask your agent what changed.'}{' '}
              Uses a little of your plan each night.
              {!data.overnight.awake && ' Your Mac needs to be awake when this runs.'}
            </p>
            {linksOnly && (
              <Button
                variant="ghost"
                className="shrink-0 px-2"
                disabled={tidyDisabled}
                onClick={() => void tidy(false)}
              >
                Turn off
              </Button>
            )}
          </div>
        </div>
      )}
      {listError && <FailureNote said={listError} className="m-0 text-sm text-danger" />}
      {note && (
        <FailureNote
          said={note}
          role={note.bad ? 'alert' : 'status'}
          className={note.bad ? 'm-0 text-sm text-danger' : 'm-0 text-sm text-ok'}
        />
      )}
    </section>
  )
}
