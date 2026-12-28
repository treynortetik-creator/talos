// Only text crosses the window boundary. The list of messages to retire stays on the page that owns them.
import { ownValue, ThreadId } from '@talos-app/protocol'
import type { TalosClient } from '../../lib/client.ts'
import type { Shell } from '../../lib/native/shell.ts'
import type { OutboxEntry, SocketClient } from '../../lib/socketClient.ts'
import type { Storage } from '../../lib/storage.ts'
import { signedFor } from '../../lib/unsent.ts'
import { composerResets, keepCarried, useComposerStore } from '../composer/composerStore.ts'
import { loadKept } from '../composer/fileWords.ts'
import { NEW_THREAD_BOX } from '../threads/newThread.ts'

type Row = { id: string; name: string; text: string }
type FileName = { name: string; kind?: string; mime?: string }
const join = (parts: string[]) => parts.filter(Boolean).join('\n\n')
const valid = (id: string) => id === NEW_THREAD_BOX || ThreadId.safeParse(id).success

export function serverDrafts(
  client: TalosClient,
  storage: Storage,
  signedIn: () => boolean,
): NonNullable<Shell['drafts']> {
  let retire: ((id: string) => Promise<boolean>) | undefined
  return {
    async read(request) {
      const { deviceId, threads } = client.store.getState()
      const reset = composerResets()
      const same = () => signedIn() && composerResets() === reset && deviceId === client.store.getState().deviceId
      if (!deviceId || !same()) throw new Error('No session')
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('talos:save-drafts'))
      const waiting = (await storage.all<OutboxEntry>('outbox'))
        .filter((e) => e.kind === 'message' && signedFor(e.bytes) === deviceId)
        .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      const keys = new Set(await storage.draftKeys?.())
      const copied: string[] = []
      const messages: string[] = []
      const ids = new Set([...waiting.map((e) => e.threadId), ...Object.keys(useComposerStore.getState().chips)])
      if (!storage.draftKeys) for (const thread of threads) ids.add(thread.id)
      for (const key of keys) ids.add(key.slice(key.lastIndexOf(':') + 1))
      const rows: Row[] = []
      const drafts = new Map<string, string>()
      let photos = 0
      let files = 0
      function file(f: FileName) {
        if (f.kind === 'image' || f.mime?.startsWith('image/') || /\.(jpe?g|png|gif|webp|heic|avif)$/i.test(f.name))
          photos++
        else files++
        return `[${f.name}]`
      }
      for (const id of ids) {
        if (!valid(id)) continue
        const parts: string[] = []
        for (const e of waiting) {
          if (e.threadId !== id) continue
          const frame = JSON.parse(e.bytes) as { text: string; attachments?: FileName[] }
          for (const attachment of frame.attachments ?? []) file(attachment)
          if (!frame.text) continue
          copied.push(e.clientMsgId)
          if (!frame.attachments?.length && !e.files) messages.push(e.clientMsgId)
          parts.push(frame.text)
        }
        const read = <T>(key: string) => storage.get<T>('drafts', key)
        const draft = await read<string>(id)
        if (draft) drafts.set(id, draft)
        if (keys.has(`file:${id}`)) parts.push(...(await loadKept(storage, id)).map((v) => v.text))
        if (draft) parts.push(draft)
        if (keys.has(`unread:${id}`)) {
          const edit = await read<{ text: string; merged?: string }>(`unread:${id}`)
          if (edit && (!edit.merged || edit.merged !== draft)) parts.push(edit.text)
        }
        const chips = ownValue(useComposerStore.getState().chips, id)
        if (chips) {
          for (const c of chips) {
            if (!c.told && c.fromText === undefined) parts.push(file(c.ref ?? c.local?.ref ?? c))
          }
        } else {
          for (const prefix of ['refs', 'lost', 'notes']) {
            const key = `${prefix}:${id}`
            if (keys.has(key)) parts.push(...((await read<FileName[]>(key)) ?? []).map(file))
          }
        }
        const text = join(parts)
        const name = threads.find((t) => t.id === id)?.name || 'A thread'
        if (text) rows.push({ id, name, text })
      }
      if (!same()) throw new Error('Session ended')
      if (request) {
        // The window may leave before moved() arrives. A preview never changes the queue.
        await Promise.all(copied.map((id) => (client as SocketClient).holdMessage(id)))
        if (!same()) throw new Error('Session ended')
        retire = async (token) => {
          if (token !== request || !same()) return false
          await Promise.all(messages.map((id) => (client as SocketClient).discardMessage(id)))
          for (const [id, text] of drafts) {
            if ((await storage.get('drafts', id)) === text && same()) await storage.del('drafts', id)
          }
          retire = undefined
          return true
        }
      }
      return JSON.stringify({ rows, photos, files })
    },
    async moved(token) {
      return (await retire?.(token)) ?? false
    },
    async restore(raw) {
      const { threads, config, connection, readySeq, catchingUp } = client.store.getState()
      if (!signedIn() || connection !== 'online' || !readySeq || catchingUp || !config) return false
      const { rows, id } = JSON.parse(raw) as { rows: Row[]; id: string }
      if (!Array.isArray(rows) || typeof id !== 'string') return false
      const active = new Set(threads.filter((t) => !t.archived && t.kind !== 'system').map((t) => t.id))
      const main = config.default_thread ?? 'general'
      const boxes = new Map<string, string[]>()
      for (const row of rows) {
        if (!valid(row.id) || typeof row.name !== 'string' || typeof row.text !== 'string') return false
        const target = active.has(row.id) ? row.id : main
        if (!active.has(target)) return false
        const parts = boxes.get(target) ?? []
        parts.push(target === row.id ? row.text : `${row.name}\n${row.text}`)
        boxes.set(target, parts)
      }
      const reset = composerResets()
      for (const [thread, parts] of boxes) {
        const marker = `moved:${thread}`
        if ((await storage.get('drafts', marker)) === id) continue
        if (composerResets() !== reset || !signedIn()) return false
        await keepCarried(storage, thread, join(parts))
        if (composerResets() !== reset || !signedIn()) return false
        await storage.put('drafts', marker, id)
        if (composerResets() !== reset || !signedIn()) return false
        useComposerStore.getState().setNotice(thread, { kind: 'ok', text: 'Your unsent text is back in the box.' })
      }
      return true
    },
  }
}
