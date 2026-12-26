import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { newUlid, PROBLEM_LIMITS, Problem, type ProblemT } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { clearLocalData } from '../../src/features/auth/session.ts'
import {
  type CaptureEnv,
  CaptureThrottle,
  ownerReport,
  problemFromError,
  skipReason,
} from '../../src/features/problems/capture.ts'
import { installProblems, ProblemController, uninstallProblems } from '../../src/features/problems/controller.ts'
import { drainCrashes, problemFromCrash, readSummary } from '../../src/features/problems/crashDrain.ts'
import { type PostResult, ProblemQueue } from '../../src/features/problems/queue.ts'
import { previewLines, ReportProblem } from '../../src/features/problems/ReportProblem.tsx'
import { ClientProvider, type TalosClient, TalosClientError } from '../../src/lib/client.ts'
import { HttpError } from '../../src/lib/http.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { countUnsent, discardUnsent } from '../../src/lib/unsent.ts'
import { AppErrorBoundary, RowErrorBoundary } from '../../src/ui/ErrorBoundary.tsx'

const ORIGIN = 'https://app.example.com'

const OWN = `    at render (${ORIGIN}/assets/index-abc123.js:10:20)`

const boom = (message = 'x is not a function') => {
  const e = new Error(message)
  e.stack = `Error: ${message}\n${OWN}`
  return e
}

function Boom(): never {
  throw boom('render failed')
}

function BoomReport(): never {
  throw new Error('render failed')
}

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

    it('drops frames from another origin and keeps ours', () => {
      const stack = `    at inject (chrome-extension://abcdef/content.js:1:1)\n${OWN}`
      const p = problemFromError(errorWithStack('Error', 'boom', stack), env())
      expect(JSON.stringify(p.frames)).not.toContain('chrome-extension')
      expect(p.frames).toHaveLength(2)
    })

    it('a thrown string is reported by its type only (it can hold anything)', () => {
      const p = problemFromError(`secret note ${CANARY}`, env())
      expect(p.name).toBe('non-error string')
      expect(p.message).toBe('')
      expect(JSON.stringify(p)).not.toContain(CANARY)
    })
  })

  describe('skipReason', () => {
    it('skips chunk errors, aborts, foreign-origin stacks and known browser noise', () => {
      expect(skipReason(new Error('Failed to fetch dynamically imported module: /assets/x.js'), ORIGIN)).toBe('chunk')
      expect(skipReason(new Error('Importing a module script failed.'), ORIGIN)).toBe('chunk')
      const abort = new Error('The user aborted a request.')
      abort.name = 'AbortError'
      expect(skipReason(abort, ORIGIN)).toBe('abort')
      expect(skipReason(errorWithStack('Error', 'boom', '    at x (chrome-extension://abc/c.js:1:1)'), ORIGIN)).toBe(
        'foreign',
      )
      expect(skipReason(errorWithStack('Error', 'boom', '    at x (https://cdn.example.net/lib.js:1:1)'), ORIGIN)).toBe(
        'foreign',
      )
      expect(skipReason(new Error('ResizeObserver loop completed with undelivered notifications.'), ORIGIN)).toBe(
        'noise',
      )
      expect(skipReason(new Error('Script error.'), ORIGIN)).toBe('noise')
      for (const m of ['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.']) {
        const net = new TypeError(m)
        net.stack = `TypeError: ${m}\n${OWN}`
        expect(skipReason(net, ORIGIN)).toBe('network')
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

  describe('CaptureThrottle', () => {
    it('lets one per fingerprint through per 10 minutes, then again after; holds the rest and counts them', () => {
      let t = 0
      const th = new CaptureThrottle(() => t)
      expect(th.allow('aaaa')).toBe(true)
      for (let i = 0; i < 99; i++) expect(th.allow('aaaa')).toBe(false)
      expect(th.held).toBe(99)
      t += PROBLEM_LIMITS.samePerWindowMs - 1
      expect(th.allow('aaaa')).toBe(false)
      t += 2
      expect(th.allow('aaaa')).toBe(true)
    })
  })
})

describe('controller', () => {
  const env = (): CaptureEnv => ({
    origin: ORIGIN,
    versions: { app: '1.2.3' },
    device: 'browser',
    routes: ['home'],
    now: () => Date.parse('2026-11-02T10:00:00.000Z'),
  })

  function setup(over: { post?: (p: ProblemT) => Promise<PostResult> } = {}) {
    const posted: ProblemT[] = []
    const storage = createMemoryStorage()
    const store = createStore(() => ({ connection: 'offline' as string }))
    const target = new EventTarget()
    const ctl = new ProblemController({
      storage,
      client: { store, uploadMedia: async () => Promise.reject(new Error('no media')) } as never,
      env,
      target: target as never,
      post:
        over.post ??
        (async (p) => {
          posted.push(p)
          return { ok: true }
        }),
    })
    ctl.start()
    return { ctl, posted, storage, store, target }
  }
  const tick = () => new Promise((r) => setTimeout(r, 10))
  const fire = (t: EventTarget, type: string, init: Record<string, unknown>) => {
    const ev = new Event(type)
    Object.assign(ev, init)
    t.dispatchEvent(ev)
  }

  afterEach(() => uninstallProblems())

  describe('global handlers', () => {
    it('an uncaught error becomes one report; the same error 100 times is still one', async () => {
      const { ctl, posted, target } = setup()
      for (let i = 0; i < 100; i++) fire(target, 'error', { error: boom(), message: 'x' })
      await tick()
      expect(posted).toHaveLength(1)
      expect((await ctl.status()).held).toBe(99)
      ctl.stop()
    })

    it('offline: kept in the queue; the connection coming up sends it; the browser saying "online" does too', async () => {
      let up = false
      const posted: ProblemT[] = []
      const { ctl, store, target } = setup({
        post: async (p) => {
          if (!up) return { ok: false, network: true }
          posted.push(p)
          return { ok: true }
        },
      })
      fire(target, 'error', { error: boom('first'), message: 'x' })
      await tick()
      expect(await ctl.queue.size()).toBe(1)
      up = true
      store.setState({ connection: 'online' })
      await tick()
      expect(posted).toHaveLength(1)
      expect(await ctl.queue.size()).toBe(0)
      up = false
      fire(target, 'error', { error: boom('second one'), message: 'x' })
      await tick()
      expect(await ctl.queue.size()).toBe(1)
      up = true
      target.dispatchEvent(new Event('online'))
      await tick()
      expect(posted).toHaveLength(2)
      ctl.stop()
    })

    it('does not report while it is already reporting (a handler that triggers an error cannot loop)', () => {
      const { ctl } = setup()
      const submit = vi.spyOn(ctl, 'submit')
      ;(ctl as unknown as { reporting: boolean }).reporting = true
      ctl.report(boom())
      expect(submit).not.toHaveBeenCalled()
      ctl.stop()
    })
  })

  describe('error boundaries', () => {
    it('a crashed screen and a broken row are each reported once, with the render error', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const posted: ProblemT[] = []
      installProblems({
        storage: createMemoryStorage(),
        client: {
          store: createStore(() => ({ connection: 'offline' })),
          uploadMedia: async () => Promise.reject(new Error('x')),
        } as never,
        env,
        target: new EventTarget() as never,
        post: async (p) => {
          posted.push(p)
          return { ok: true }
        },
      })
      render(
        <RowErrorBoundary>
          <Boom />
        </RowErrorBoundary>,
      )
      await tick()
      expect(posted).toHaveLength(1)
      expect(posted[0]).toMatchObject({ name: 'Error', message: 'render failed', kind: 'auto' })
    })
  })
})

// The iPhone shell's crash reports reach the page's queue. The sample is the one the Swift package parses
// (apps/mobile/ios/TalosCrashCore): its expected output is what the plugin hands to the page.
describe('crash drain', () => {
  const fixture = (name: string) =>
    JSON.parse(
      readFileSync(
        join(
          import.meta.dirname,
          '../../../mobile/ios/TalosCrashCore/Tests/TalosCrashCoreTests/Fixtures',
          `${name}.json`,
        ),
        'utf8',
      ),
    ) as unknown[]

  const env: CaptureEnv = {
    origin: 'https://app.example.com',
    versions: { app: '1.2.3', protocol: '1' },
    device: 'iphone_app',
    routes: ['home'],
    now: () => Date.parse('2026-11-02T10:00:00.000Z'),
  }

  function shell(summaries: unknown[], platform = 'ios') {
    let drained = 0
    const scope = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => platform,
        Plugins: {
          TalosCrash: {
            drain: async () => {
              drained++
              return { summaries: drained === 1 ? summaries : [] }
            },
          },
        },
      },
    }
    return { scope, drained: () => drained }
  }

  function controller() {
    const posted: ProblemT[] = []
    const ctl = new ProblemController({
      storage: createMemoryStorage(),
      client: {
        store: createStore(() => ({ connection: 'offline' })),
        uploadMedia: async () => Promise.reject(new Error('x')),
      } as never,
      env: () => env,
      target: new EventTarget() as never,
      post: async (p) => {
        posted.push(p)
        return { ok: true }
      },
    })
    return { ctl, posted }
  }

  describe('crash summaries from the iPhone shell', () => {
    it('every summary the Swift side produces from the sample payload becomes a valid ios report', () => {
      const summaries = fixture('expected-summaries')
      expect(summaries).toHaveLength(3)
      for (const raw of summaries) {
        const s = readSummary(raw)
        expect(s).not.toBeNull()
        const p = problemFromCrash(s as NonNullable<typeof s>, env)
        expect(Problem.safeParse(p).success).toBe(true)
        expect(p).toMatchObject({ source: 'ios', kind: 'auto', device: 'iphone_app' })
      }
      const first = problemFromCrash(readSummary(summaries[0]) as never, env)
      expect(first.name).toBe('crash: EXC_BAD_ACCESS (SIGSEGV)')
      expect(first.frames).toEqual([
        { fn: '+0x1000', file: 'Talos' },
        { fn: '+0x200', file: 'libsystem_kernel.dylib' },
      ])
      expect(first.versions.shell).toBe('1.0 (build 12)')
    })

    it('drains once, queues each, and an unreadable summary costs only itself', async () => {
      const { scope, drained } = shell([
        ...fixture('expected-summaries'),
        { kind: 'a future kind', name: 'x' },
        'junk',
        null,
      ])
      const { ctl, posted } = controller()
      expect(await drainCrashes(ctl, scope)).toBe(3)
      expect(posted).toHaveLength(3)
      expect(await drainCrashes(ctl, scope)).toBe(0) // the shell forgot what it handed over
      expect(drained()).toBe(2)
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
        expect(r).toMatchObject({ sent: 2, kept: 0, rejected: 0, pictureLeftOffIds: [posted[0]?.id] })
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

  const lines = () => Array.from(screen.getByTestId('report-preview').querySelectorAll('li')).map((l) => l.textContent)

  describe('Report a problem', () => {
    it('what is previewed is exactly what is posted', async () => {
      const posted: ProblemT[] = []
      const { ui } = world(async (p) => {
        posted.push(p)
        return { ok: true }
      })
      render(ui(<ReportProblem startOpen />))
      await userEvent.type(screen.getByLabelText(/What were you doing/), 'it froze')
      const shown = lines()
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }))
      await waitFor(() => expect(posted).toHaveLength(1))
      expect(previewLines(posted[0] as ProblemT, null)).toEqual(shown)
      expect(posted[0]).toMatchObject({ kind: 'owner', source: 'web', steps: 'it froze' })
      await waitFor(() => expect(screen.getByTestId('report-sent')).toBeTruthy())
      expect(document.activeElement).toBe(screen.getByTestId('report-sent')) // focus lands on the result
    })

    it('offline: saved on the device, says so, and sends by itself later', async () => {
      let up = false
      const posted: ProblemT[] = []
      const { ui, ctl } = world(async (p) => {
        if (!up) return { ok: false, network: true }
        posted.push(p)
        return { ok: true }
      })
      render(ui(<ReportProblem startOpen />))
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }))
      await waitFor(() =>
        expect(screen.getByTestId('report-saved').textContent).toMatch(/Saved on this device.*back online/),
      )
      expect(await ctl.queue.size()).toBe(1)
      up = true
      await ctl.flush()
      expect(posted).toHaveLength(1)
      expect(await ctl.queue.size()).toBe(0)
    })

    it('this report refused reads as refused, even when an older one went in the same run', async () => {
      const { ui, ctl } = world(async () => ({ ok: true }))
      vi.spyOn(ctl, 'submit').mockImplementation(async (p) => ({
        sent: 1,
        kept: 0,
        rejected: 1,
        rejectedIds: [p.id],
        pictureLeftOffIds: [],
      }))
      render(ui(<ReportProblem startOpen />))
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }))
      await waitFor(() => expect(screen.getByTestId('report-failed').textContent).toMatch(/refused/))
      expect(screen.queryByTestId('report-sent')).toBeNull()
    })

    it('refuses a screenshot that is not a picture or is over 5 MB, and the send button waits', async () => {
      const { ui } = world(async () => ({ ok: true }))
      render(ui(<ReportProblem startOpen />))
      const input = screen.getByLabelText(/Screenshot/) as HTMLInputElement
      fireEvent.change(input, { target: { files: [new File(['x'], 'a.txt', { type: 'text/plain' })] } })
      await waitFor(() => expect(screen.getByTestId('report-shot-error').textContent).toMatch(/not a picture/))
      expect((screen.getByRole('button', { name: 'Send report' }) as HTMLButtonElement).disabled).toBe(true)
      const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' })
      fireEvent.change(input, { target: { files: [big] } })
      await waitFor(() => expect(screen.getByTestId('report-shot-error').textContent).toMatch(/over 5 MB/))
    })

    it('a screenshot is previewed by name and size, with a reminder that it can show messages, and is sent', async () => {
      const posted: ProblemT[] = []
      const { ui } = world(async (p) => {
        posted.push(p)
        return { ok: true }
      })
      render(ui(<ReportProblem startOpen />))
      const input = screen.getByLabelText(/Screenshot/) as HTMLInputElement
      fireEvent.change(input, {
        target: { files: [new File([new Uint8Array(2048)], 'shot.png', { type: 'image/png' })] },
      })
      await waitFor(() => expect(lines().join('\n')).toMatch(/Screenshot: shot\.png \(2 KB\)/))
      expect(screen.getByText(/can show your messages/)).toBeTruthy()
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }))
      await waitFor(() => expect(posted).toHaveLength(1))
      expect(posted[0]?.screenshot?.kind).toBe('image')
    })
  })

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
    it('after "saved" the form is empty and the next report is a new one: both arrive, none dropped as a replay', async () => {
      const relay = replayingRelay()
      const { ui, ctl } = world(relay.post)
      render(ui(<ReportProblem startOpen />))
      const note = screen.getByLabelText(/What were you doing/) as HTMLTextAreaElement
      await userEvent.type(note, 'first')
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }))
      await waitFor(() => expect(screen.getByTestId('report-saved')).toBeTruthy())
      expect(note.value).toBe('')
      await userEvent.type(note, 'second')
      await userEvent.click(screen.getByRole('button', { name: 'Send report' }))
      await waitFor(() => expect(screen.getByTestId('report-saved')).toBeTruthy())
      expect(await ctl.queue.size()).toBe(2) // the second did not overwrite the first
      relay.state.up = true
      await ctl.flush()
      expect(relay.state.drops).toBe(0)
      expect([...relay.held.values()].map((p) => p.steps).sort()).toEqual(['first', 'second'])
    })

    it('a send that failed and was NOT saved keeps its id, note and time, so the retry cannot file twice', async () => {
      const relay = replayingRelay()
      relay.state.up = true
      let t = Date.parse('2026-11-02T09:00:00Z')
      const { ui, ctl } = world(relay.post, () => t)
      render(ui(<ReportProblem startOpen />))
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

  describe('the crash screen', () => {
    it('offers Reload and Report a problem; the crash is attached (its type shows in the preview), not a message', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const { ui } = world(async () => ({ ok: true }))
      render(
        ui(
          <AppErrorBoundary>
            <BoomReport />
          </AppErrorBoundary>,
        ),
      )
      expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy()
      await userEvent.click(screen.getByTestId('report-problem-open'))
      expect(lines().join('\n')).toMatch(/Error: Error: render failed/)
    })

    it('without the app providers the crash screen still shows Reload (the report block fails alone)', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      render(
        <AppErrorBoundary>
          <BoomReport />
        </AppErrorBoundary>,
      )
      expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy()
    })
  })
})
