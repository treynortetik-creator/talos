// The files of messages that still wait are never pruned (route-prune-waiting.test.ts), so they alone could fill a thread's inbox past
// its size limit (#2171). A new message whose files do not fit beside them is refused before anything is copied; the router then gives
// it to the main session with its files still in media/.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Notification } from '../../src/notify.ts'
import {
  type FileUse,
  INBOX_MARKER,
  InboxError,
  inboxPath,
  placeFilesInInbox,
  pruneInbox,
} from '../../src/worker/inbox.ts'

const DAY = 24 * 3600_000
const fileNote = (id: string, path: string): Notification => ({
  content: 'Book from this',
  meta: { message_id: id, thread_id: 'trip', kind: 'file', trust: 'owner', file_path: path } as Notification['meta'],
})

describe('the size limit and files that wait', () => {
  let base: string
  let media: string
  let root: string
  let dir: string
  const now = Date.now()
  const limits = { maxAgeMs: 7 * DAY, maxBytes: 100 }
  beforeEach(() => {
    base = mkdtempSync(join(realpathSync(tmpdir()), 'ib-wait-'))
    media = join(base, 'media')
    root = join(base, '.talos-inbox')
    dir = inboxPath(root, 'trip')
    mkdirSync(media)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, INBOX_MARKER), '')
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))
  const put = (name: string, size: number, ageMs: number) => {
    const p = join(dir, name)
    writeFileSync(p, Buffer.alloc(size))
    utimesSync(p, new Date(now - ageMs), new Date(now - ageMs))
    return p
  }
  const kept = () =>
    readdirSync(dir)
      .filter((n) => n !== INBOX_MARKER)
      .sort()
  const needed = (paths: string[]): ReadonlyMap<string, FileUse> => new Map(paths.map((p) => [p, 'needed'] as const))
  const place = (name: string, size: number, inUse: () => ReadonlyMap<string, FileUse>) => {
    writeFileSync(join(media, name), Buffer.alloc(size))
    const o = { root, mediaDir: media, thread: 'trip', now, inUse }
    return placeFilesInInbox(fileNote('m-new', join(media, name)), o, limits)
  }

  test('over the limit the read files go, oldest first, and the older waiting one stays', () => {
    const w = put('waits.bin', 60, 9000)
    put('a.bin', 30, 3000)
    put('b.bin', 30, 2000)
    pruneInbox(root, 'trip', now, limits, needed([w]))
    expect(kept()).toEqual(['b.bin', 'waits.bin'])
  })

  test('a message that does not fit beside the waiting files is refused, and nothing is copied or lost', () => {
    const w = [put('w1.bin', 50, 9000), put('w2.bin', 40, 8000)]
    put('read.bin', 5, 7000)
    expect(() => place('new.bin', 20, () => needed(w))).toThrow(InboxError)
    expect(kept()).toEqual(['read.bin', 'w1.bin', 'w2.bin'])
    expect(existsSync(join(media, 'new.bin'))).toBe(true)
  })

  test('a message that fits is placed: read files make room, and a file that already waits is counted once', () => {
    const w = put('w1.bin', 70, 9000)
    put('read.bin', 25, 7000)
    expect(place('new.bin', 30, () => needed([w])).meta.file_path).toBe(join(dir, 'new.bin'))
    expect(kept()).toEqual(['new.bin', 'w1.bin'])
    expect(place('w1.bin', 70, () => needed([w, join(dir, 'new.bin')])).meta.file_path).toBe(w)
    expect(kept()).toEqual(['new.bin', 'w1.bin'])
  })

  test('when what is in use cannot be read, the message is not refused', () => {
    const w = put('w1.bin', 90, 9000)
    const n = place('new.bin', 30, () => {
      throw new Error('locked')
    })
    expect(n.meta.file_path).toBe(join(dir, 'new.bin'))
    expect(kept()).toEqual(['new.bin', 'w1.bin']) // and nothing was removed
    expect(existsSync(w)).toBe(true)
  })
})
