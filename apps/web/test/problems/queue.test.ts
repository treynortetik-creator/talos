import { newUlid, type ProblemT } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { type PostResult, ProblemQueue } from '../../src/features/problems/queue.ts'
import { TalosClientError } from '../../src/lib/client.ts'
import { HttpError } from '../../src/lib/http.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { countUnsent, discardUnsent } from '../../src/lib/unsent.ts'

function problem(over: Partial<ProblemT> = {}): ProblemT {
  return {
    id: newUlid(),
    source: 'web',
    kind: 'auto',
    fingerprint: 'a'.repeat(32),
    at: '2026-11-02T10:00:00.000Z',
    name: 'TypeError',
    message: 'x is not a function',
    frames: [],
    versions: { app: '1.2.3' },
    device: 'browser',
    routes: [],
    truncated: false,
    ...over,
  }
}
const ref = {
  media_id: `md_${'0'.repeat(26)}`,
  kind: 'image',
  role: 'attachment',
  mime: 'image/png',
  name: 's.png',
  size: 3,
  sha256: 'a'.repeat(64),
} as const
const upload = async () => ({ ...ref })
const shot = { type: 'image/png', name: 's.png', bytes: new Uint8Array([1, 2, 3]).buffer }
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('ProblemQueue.flush', () => {
  it('offline: everything stays; back online: everything goes, in order, once', async () => {
    const q = new ProblemQueue(createMemoryStorage())
    const a = problem()
    const b = problem()
    await q.add(a, 1)
    await q.add(b, 2)
    let online = false
    const sent: string[] = []
    const post = async (p: ProblemT): Promise<PostResult> => {
      if (!online) return { ok: false, network: true }
      sent.push(p.id)
      return { ok: true }
    }
    const off = await q.flush({ post, upload })
    expect(off).toMatchObject({ sent: 0, kept: 2, stopped: 'offline' })
    expect(await q.size()).toBe(2)
    online = true
    const on = await q.flush({ post, upload })
    expect(on).toMatchObject({ sent: 2, kept: 0 })
    expect(sent).toEqual([a.id, b.id])
    expect(await q.size()).toBe(0)
  })

  it('names the reports a 400 removed, also when the flush that removed them was joined', async () => {
    const q = new ProblemQueue(createMemoryStorage())
    const bad = problem()
    const good = problem()
    await q.add(bad, 1)
    const started = deferred()
    const release = deferred()
    const post = async (p: ProblemT): Promise<PostResult> => {
      if (p.id === bad.id) {
        started.resolve()
        await release.promise
        return { ok: false, status: 400 }
      }
      return { ok: true }
    }
    const first = q.flush({ post, upload })
    await started.promise
    await q.add(good, 2)
    const joined = q.flush({ post, upload })
    release.resolve()
    const r = await joined
    await first
    expect(r.rejectedIds).toEqual([bad.id])
    expect(r.rejected).toBe(1)
    expect(r.sent).toBe(1)
  })

  it('a 400 removes that one report (it will never be accepted) and the rest still go', async () => {
    const q = new ProblemQueue(createMemoryStorage())
    const bad = problem()
    await q.add(bad, 1)
    await q.add(problem(), 2)
    const r = await q.flush({
      post: async (p) => (p.id === bad.id ? { ok: false, status: 400 } : { ok: true }),
      upload,
    })
    expect(r).toMatchObject({ sent: 1, rejected: 1, kept: 0 })
    expect(await q.size()).toBe(0)
  })

  it('401, 403 and 5xx keep everything and say why', async () => {
    for (const [status, why] of [
      [401, 'auth'],
      [403, 'auth'],
      [503, 'server'],
    ] as const) {
      const q = new ProblemQueue(createMemoryStorage())
      await q.add(problem(), 1)
      const r = await q.flush({ post: async () => ({ ok: false, status }), upload })
      expect(r).toMatchObject({ sent: 0, kept: 1, stopped: why })
      expect(await q.size()).toBe(1)
    }
  })

  it('a screenshot is uploaded first and its reference goes in the report; a failed upload keeps the whole row', async () => {
    const q = new ProblemQueue(createMemoryStorage())
    const p = problem({ kind: 'owner', steps: 'look' })
    await q.add(p, 1, { type: 'image/png', name: 's.png', bytes: new Uint8Array([1, 2, 3]).buffer })
    const seen: Array<ProblemT['screenshot']> = []
    const down = await q.flush({
      post: async () => ({ ok: true }),
      upload: async () => {
        throw new Error('offline')
      },
    })
    expect(down).toMatchObject({ sent: 0, kept: 1, stopped: 'offline' })
    expect(await q.size()).toBe(1)
    const up = await q.flush({
      post: async (x) => {
        seen.push(x.screenshot)
        return { ok: true }
      },
      upload,
    })
    expect(up.sent).toBe(1)
    expect(seen[0]?.media_id).toBe(ref.media_id)
  })

  it.each([
    ['no network', new TypeError('Failed to fetch'), 'offline'],
    ['signed out', new HttpError(401), 'auth'],
    ['forbidden', new HttpError(403), 'auth'],
    ['upload budget spent', new HttpError(429), 'rate'],
    ['server error', new HttpError(503), 'server'],
    ['the Mac is out of disk', new HttpError(507), 'server'],
  ] as const)('a picture that cannot be uploaded (%s) keeps the row and says why', async (_name, error, why) => {
    const q = new ProblemQueue(createMemoryStorage())
    await q.add(problem({ kind: 'owner' }), 1, shot)
    let posted = 0
    const r = await q.flush({
      post: async () => {
        posted++
        return { ok: true }
      },
      upload: async () => {
        throw error
      },
    })
    expect(r).toMatchObject({ sent: 0, kept: 1, rejected: 0, stopped: why })
    expect(posted).toBe(0)
    expect(await q.size()).toBe(1)
  })

  it.each([
    ['refused as bad', new HttpError(400)],
    ['too big', new HttpError(413)],
    ['not a supported type', new HttpError(415)],
    ['too big before it left', new TalosClientError('too_large', 'Too big to send (max 50 MB).')],
  ] as const)(
    'a picture that can never be uploaded (%s) is dropped and the words go without it, marked shortened',
    async (_name, error) => {
      const q = new ProblemQueue(createMemoryStorage())
      await q.add(problem({ kind: 'owner', steps: 'the words' }), 1, shot)
      await q.add(problem(), 2)
      const posted: ProblemT[] = []
      const r = await q.flush({
        post: async (p) => {
          posted.push(p)
          return { ok: true }
        },
        upload: async () => {
          throw error
        },
      })
      expect(r).toMatchObject({ sent: 2, kept: 0, rejected: 0 })
      expect(r.stopped).toBeUndefined()
      expect(posted[0]).toMatchObject({ steps: 'the words', truncated: true })
      expect(posted[0]?.screenshot).toBeUndefined()
      expect(posted[1]?.truncated).toBe(false) // a report with no picture is not marked
      expect(await q.size()).toBe(0)
    },
  )

  it('an upload answer that is not an image is not attached: the words go without it', async () => {
    // a text file named .png is stored as a file; the report schema accepts only an image as the screenshot
    const q = new ProblemQueue(createMemoryStorage())
    await q.add(problem({ kind: 'owner', steps: 'the words' }), 1, shot)
    const posted: ProblemT[] = []
    const r = await q.flush({
      post: async (p) => {
        posted.push(p)
        return { ok: true }
      },
      upload: async () => ({ ...ref, kind: 'file' as const }),
    })
    expect(r).toMatchObject({ sent: 1, rejected: 0 })
    expect(posted[0]?.screenshot).toBeUndefined()
    expect(posted[0]).toMatchObject({ steps: 'the words', truncated: true })
  })

  it('a wipe that lands while the picture uploads is not undone by the flush', async () => {
    const storage = createMemoryStorage()
    const q = new ProblemQueue(storage)
    await q.add(problem({ kind: 'owner' }), 1, shot)
    const started = deferred()
    const release = deferred()
    const run = q.flush({
      post: async () => ({ ok: false, network: true }),
      upload: async () => {
        started.resolve()
        await release.promise
        return { ...ref }
      },
    })
    await started.promise
    await clearLocalData(storage) // sign-out
    release.resolve()
    await run
    expect(await q.size()).toBe(0)
  })
})

describe('what sign-out and revoke do with queued reports', () => {
  it('queued reports do not change the unsent count, and discardUnsent and clearLocalData remove them', async () => {
    const storage = createMemoryStorage()
    const q = new ProblemQueue(storage)
    await q.add(problem(), 1)
    await q.add(problem({ kind: 'owner', steps: 'x' }), 2, {
      type: 'image/png',
      name: 's.png',
      bytes: new ArrayBuffer(4),
    })
    expect(await countUnsent(storage)).toEqual({ sendable: 0, other: 0 })
    await discardUnsent(storage)
    expect(await q.size()).toBe(0)
    await q.add(problem(), 3)
    await clearLocalData(storage, { keepUnsent: false })
    expect(await q.size()).toBe(0)
  })

  it('a session that only ran out of time keeps them, like the unsent messages', async () => {
    const storage = createMemoryStorage()
    const q = new ProblemQueue(storage)
    await q.add(problem(), 1)
    await clearLocalData(storage, { keepUnsent: true })
    expect(await q.size()).toBe(1)
  })
})
