import { newUlid, Problem, type ProblemT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { type CaptureEnv, ownerReport, problemFromError } from '../../src/features/problems/capture.ts'
import { installProblems, uninstallProblems } from '../../src/features/problems/controller.ts'
import { type PostResult, ProblemQueue } from '../../src/features/problems/queue.ts'
import { ReportProblem } from '../../src/features/problems/ReportProblem.tsx'
import { ClientProvider, type TalosClient, TalosClientError } from '../../src/lib/client.ts'
import { HttpError } from '../../src/lib/http.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

describe('capture', () => {
  const CANARY = 'CANARY-thread-words-9921'
  const ORIGIN = 'https://app.example.com'
  const env = (over: Partial<CaptureEnv> = {}): CaptureEnv => ({
    origin: ORIGIN,
    versions: { app: '1.2.3', protocol: '1' },
    device: 'browser',
    routes: ['home', 'thread'],
    now: () => Date.parse('2026-11-02T10:00:00.000Z'),
    ...over,
  })

  function errorWithStack(name: string, message: string, stack: string): Error {
    const e = new Error(message)
    e.name = name
    e.stack = `${name}: ${message}\n${stack}`
    return e
  }

  const OWN = `    at render (${ORIGIN}/assets/index-abc123.js:10:20)\n    at flush (${ORIGIN}/assets/vendor-def456.js:5:6)`

  describe('problemFromError', () => {
    it('builds a valid report from a real thrown error, own frames only, no user folders', () => {
      let caught: unknown
      try {
        JSON.parse(`{"text": "${CANARY}"`)
      } catch (e) {
        caught = e
      }
      const p = problemFromError(caught, env())
      expect(Problem.safeParse(p).success).toBe(true)
      expect(p).toMatchObject({ source: 'web', kind: 'auto', name: 'SyntaxError', device: 'browser' })
      expect(p.routes).toEqual(['home', 'thread'])
      expect(JSON.stringify(p)).not.toContain(CANARY)
      expect(JSON.stringify(p)).not.toMatch(/\/Users\/|\/home\//)
    })

    it('canary corpus: no engine-quoted input survives, whichever way the message quotes it', () => {
      const messages = [
        `Unexpected token 'h', "${CANARY}"... is not valid JSON`,
        `"${CANARY}" is not valid JSON`,
        `Cannot read properties of undefined (reading '${CANARY}')`,
        `${CANARY} is not a function`.replace(CANARY, `obj["${CANARY}"]`),
        `Failed to execute 'postMessage': ${CANARY}@example.com`,
        `bad \`${CANARY}\``,
      ]
      for (const m of messages) {
        const p = problemFromError(errorWithStack('Error', m, OWN), env())
        expect(JSON.stringify(p), m).not.toContain(CANARY)
      }
    })
  })

  describe('ownerReport', () => {
    it('keeps the owner words, never merges two, and previews what the crash screen attaches', () => {
      const a = ownerReport('I tapped Send', env())
      const b = ownerReport('I tapped Send', env())
      expect(a.kind).toBe('owner')
      expect(a.steps).toBe('I tapped Send')
      expect(a.fingerprint).not.toBe(b.fingerprint)
      const crash = ownerReport('it crashed', env(), errorWithStack('TypeError', `bad "${CANARY}"`, OWN))
      expect(crash.name).toBe('TypeError')
      expect(JSON.stringify(crash)).not.toContain(CANARY)
      expect(crash.steps).toBe('it crashed')
    })
  })
})

describe('queue', () => {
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
      ['too big', new HttpError(413)],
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
        expect(r).toMatchObject({ sent: 2, kept: 0, rejected: 0, pictureLeftOffIds: [posted[0]?.id] })
        expect(r.stopped).toBeUndefined()
        expect(posted[0]).toMatchObject({ steps: 'the words', truncated: true })
        expect(posted[0]?.screenshot).toBeUndefined()
        expect(posted[1]?.truncated).toBe(false) // a report with no picture is not marked
        expect(await q.size()).toBe(0)
      },
    )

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
    it('a session that only ran out of time keeps them, like the unsent messages', async () => {
      const storage = createMemoryStorage()
      const q = new ProblemQueue(storage)
      await q.add(problem(), 1)
      await clearLocalData(storage, { keepUnsent: true })
      expect(await q.size()).toBe(1)
    })
  })
})

describe('report', () => {
  afterEach(() => {
    cleanup()
    uninstallProblems()
  })

  function world(post: (p: ProblemT) => Promise<PostResult>, now?: () => number) {
    const storage = createMemoryStorage()
    const client = {
      store: createStore(() => ({ connection: 'offline' })),
      uploadMedia: async () => ({
        media_id: `md_${'0'.repeat(26)}`,
        kind: 'image',
        role: 'attachment',
        mime: 'image/png',
        name: 's.png',
        size: 3,
        sha256: 'a'.repeat(64),
      }),
    } as unknown as TalosClient
    const ctl = installProblems({ storage, client, post, target: new EventTarget() as never, ...(now ? { now } : {}) })
    const ui = (node: React.ReactNode) => (
      <StorageProvider storage={storage}>
        <ClientProvider client={client}>{node}</ClientProvider>
      </StorageProvider>
    )
    return { storage, client, ctl, ui }
  }

  /** A relay stand-in that keeps the replay rule of apps/relay/src/core/problems.ts: an id already held is answered 202 and the new body is thrown away. */
  function replayingRelay() {
    const held = new Map<string, ProblemT>()
    const state = { up: false, drops: 0 }
    const post = async (p: ProblemT): Promise<PostResult> => {
      if (!state.up) return { ok: false, network: true }
      if (held.has(p.id)) state.drops++
      else held.set(p.id, p)
      return { ok: true }
    }
    return { held, state, post }
  }

  describe("Report a problem: a saved report is the queue's, not the form's", () => {
    it('a send that failed and was NOT saved keeps its id, note and time, so the retry cannot file twice', async () => {
      const relay = replayingRelay()
      relay.state.up = true
      let t = Date.parse('2026-11-02T09:00:00Z')
      const { ui, ctl } = world(relay.post, () => t)
      render(ui(<ReportProblem />))
      await userEvent.click(screen.getByTestId('report-problem-open'))
      const note = screen.getByLabelText(/What were you doing/) as HTMLTextAreaElement
      await userEvent.type(note, 'kept')
      const real = ctl.submit.bind(ctl)
      const sent: ProblemT[] = []
      vi.spyOn(ctl, 'submit').mockImplementationOnce(async (p) => {
        sent.push(p)
        return null // the queue write failed: nothing was saved
      })
      vi.spyOn(ctl, 'submit').mockImplementationOnce(async (p, s) => {
        sent.push(p)
        return real(p, s)
      })
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }))
      await waitFor(() => expect(screen.getByTestId('report-failed')).toBeTruthy())
      expect(note.value).toBe('kept')
      t = Date.parse('2026-11-02T17:00:00Z')
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }))
      await waitFor(() => expect(sent).toHaveLength(2))
      expect(sent[1]?.id).toBe(sent[0]?.id)
      expect(sent[1]?.at).toBe(sent[0]?.at)
    })
  })
})
