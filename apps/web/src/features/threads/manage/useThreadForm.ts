// The draft of one thread's own fields (name, icon, color, topic, notifications) and its save, shared by the create sheet
// (ThreadEditor) and the Overview page's tabs. One owner-signed config.patch per Save; notifications apply at once.
import {
  THREAD_NAME_EMPTY,
  THREAD_TOPIC_MAX,
  type ThreadT,
  threadNameTaken,
  threadNameTakenMessage,
} from '@talos-app/protocol'
import { useRef, useState } from 'react'
import { useTalosClient } from '../../../lib/client.ts'
import { newThread } from '../../agent-config/patch.ts'
import { removeDescription, useDescription } from '../threadMeta.ts'
import { useThreadLimit } from './threadLimit.ts'
import { useThreadPatch } from './useThreadPatch.ts'

export type Notify = ThreadT['notify']

export function useThreadForm(thread: ThreadT | undefined, defaultName?: string, parentId?: string) {
  const client = useTalosClient()
  const patch = useThreadPatch()
  const { threads, rich, apply } = patch
  const localNote = useDescription(thread?.id ?? '')
  const system = thread?.kind === 'system'
  const [name, setNameState] = useState(thread?.name ?? defaultName ?? '')
  // an empty field is only scolded once the owner has touched it (a new thread opens with an empty one)
  const [touched, setTouched] = useState(false)
  const setName = (v: string) => {
    setTouched(true)
    setNameState(v)
  }
  const [icon, setIcon] = useState(thread?.icon ?? '')
  const [color, setColor] = useState(thread?.color ?? '')
  const [topic, setTopic] = useState(thread?.topic ?? localNote)
  const [notify, setNotify] = useState<Notify>(thread?.notify ?? 'all')
  const [notifyErr, setNotifyErr] = useState<string | null>(null)
  // what the draft started from: a Save sends only the fields changed from it, so a name, color or topic changed elsewhere
  // meanwhile (the phone, the agent) is not overwritten with this draft's old copy
  const seed = useRef({ name, icon, color, topic, notify })
  // the newest notification pick: an older request settling later must not roll back or overwrite a newer selection
  const notifyPick = useRef(0)
  // The name field itself: a Create or Save tapped right after the last key must send what the field holds, not the state
  // of the render before it (#1625).
  const nameEl = useRef<HTMLInputElement>(null)
  const [, redraw] = useState(0) // the seed is a ref: a save redraws so `dirty` is read again
  const trimmed = name.trim()
  // A name another thread has (archived ones too) is refused here as the Mac refuses it. A thread that keeps the name it
  // started with is not judged, so a config that already holds a pair can still save its other fields.
  const takenNow =
    !system && (!thread || trimmed !== seed.current.name) && threadNameTaken(threads, trimmed, thread?.id)
  const nameIssue = system
    ? null
    : takenNow
      ? threadNameTakenMessage(trimmed)
      : touched && trimmed.length < 1
        ? THREAD_NAME_EMPTY
        : null
  const nameOk = trimmed.length >= 1 && trimmed.length <= 40 && !takenNow
  // A rename (or any field) typed but not saved yet: the page says so instead of looking saved (#1625).
  const dirty =
    !!thread &&
    (trimmed !== seed.current.name ||
      icon !== seed.current.icon ||
      color !== seed.current.color ||
      topic.trim() !== seed.current.topic.trim())
  const limit = useThreadLimit()
  const full = !thread && limit.full

  const fields = (t: ThreadT, typed: string): ThreadT => {
    // a thread being created has no seed to compare with: everything goes
    const was = thread ? seed.current : undefined
    const changed = (k: keyof typeof seed.current, v: string) => !was || was[k] !== v
    const out: ThreadT = { ...t }
    if (!system && changed('name', typed)) out.name = typed
    if (!was || was.notify !== notify) out.notify = notify
    if (rich) {
      if (changed('icon', icon)) {
        delete out.icon
        if (icon) out.icon = icon
      }
      if (changed('color', color)) {
        delete out.color
        if (color) out.color = color
      }
      // a device-only note from before topics is moved into config on the first Save, changed or not
      const moveNote = !!thread && !thread.topic && !!localNote
      if (!system && (moveNote || changed('topic', topic))) {
        delete out.topic
        if (topic.trim()) out.topic = topic.trim().slice(0, THREAD_TOPIC_MAX)
      }
    }
    return out
  }

  /** Saves the draft; resolves the saved thread's id, or null when nothing was saved (invalid, or the Mac refused). */
  const save = async (): Promise<string | null> => {
    const typed = (nameEl.current?.value ?? name).trim()
    if (!system) {
      const taken = (!thread || typed !== seed.current.name) && threadNameTaken(threads, typed, thread?.id)
      if (!(typed.length >= 1 && typed.length <= 40) || taken) {
        setNameState(nameEl.current?.value ?? name) // what the field holds, so the sentence under it is about the same text
        setTouched(true)
        return null
      }
    }
    let created: ThreadT | undefined
    const ok = await apply((latest) => {
      if (thread) return latest.map((t) => (t.id === thread.id ? fields(t, typed) : t))
      created = fields(
        newThread(typed, latest, new Date().toISOString(), client.store.getState().config?.deleted_threads ?? []),
        typed,
      )
      if (parentId) created = { ...created, parent_id: parentId, session: 'dedicated' }
      return [...latest, created]
    })
    const id = thread?.id ?? created?.id
    if (!ok || !id) return null
    // An untagged sync can settle the patch with another tab's creation, even if both tabs picked the same name.
    if (created) {
      const saved = client.store.getState().threads.find((t) => t.id === id)
      if (
        !saved ||
        saved.created_at !== created.created_at ||
        saved.name !== created.name ||
        saved.notify !== created.notify ||
        (parentId && (saved.parent_id !== parentId || saved.session !== 'dedicated')) ||
        (rich && (saved.icon !== created.icon || saved.color !== created.color || saved.topic !== created.topic))
      ) {
        patch.setErr('Another change reached your Mac first. Try again to create this thread.')
        return null
      }
    }
    // saved: what was sent is the new starting point, so a later Save on the same page does not send it again
    seed.current = { name: typed, icon, color, topic: topic.trim(), notify }
    redraw((n) => n + 1)
    if (rich) removeDescription(id) // the note now lives in config, where the agent can read it
    return id
  }

  // Notifications apply at once (no Save needed). If the Mac does not take the change, the pill goes back to the saved
  // value and the reason shows: it must never keep reading as the new value (audit U11).
  const pickNotify = async (n: Notify) => {
    if (!thread) return setNotify(n) // a thread being created sends it with Create
    const before = notify
    const pick = ++notifyPick.current
    setNotify(n)
    setNotifyErr(null)
    const ok = await apply((latest) => latest.map((t) => (t.id === thread.id ? { ...t, notify: n } : t)))
    if (pick !== notifyPick.current) return // a newer pick owns the pill and the error now
    if (ok) seed.current.notify = n // saved: no longer a change for Save to send
    if (!ok) {
      setNotify(before)
      setNotifyErr(patch.failed.current || 'Not changed. Your Mac did not take it.')
    }
  }

  return {
    ...patch,
    localNote,
    system,
    name,
    setName,
    icon,
    setIcon,
    color,
    setColor,
    topic,
    setTopic,
    notify,
    pickNotify,
    notifyErr,
    nameEl,
    dirty,
    trimmed,
    nameOk,
    nameIssue,
    full,
    fullNote: limit.note,
    save,
  }
}
export type ThreadForm = ReturnType<typeof useThreadForm>
