// The one-time download of the local voice (src/voice/local-voice.ts) with the network and the child processes stubbed: it
// refuses before the first byte when the disk is short, fails plainly offline, throws a checksum mismatch away, resumes after an
// interruption, shows Ready only after a real sample was made, and Remove stops the worker first and leaves the preference.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultDeps, LocalVoice, type VoiceDeps } from '../src/voice/local-voice.ts'
import type { VoiceManifest } from '../src/voice/manifest.ts'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'talos-voice-'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

const UVTAR = 'uv-tarball'
const MODEL = 'model-bytes'
const VOICES = 'voices-bytes'
const manifest: VoiceManifest = {
  needMb: 100,
  python: '3.12',
  uv: { version: '9.9.9', url: 'https://x.test/uv.tar.gz', sha256: sha(UVTAR), size: UVTAR.length },
  files: [
    { name: 'kokoro-v1.0.onnx', url: 'https://x.test/model', sha256: sha(MODEL), size: MODEL.length },
    { name: 'voices-v1.0.bin', url: 'https://x.test/voices', sha256: sha(VOICES), size: VOICES.length },
  ],
  lockFile: join(import.meta.dir, 'fixtures', 'voice-lock-empty.txt'),
}

type Log = { fetched: string[]; ran: string[][] }
const mkDeps = (o: Partial<VoiceDeps> & { bodies?: Record<string, string>; sampleOk?: boolean } = {}) => {
  const log: Log = { fetched: [], ran: [] }
  const bodies = {
    'https://x.test/uv.tar.gz': UVTAR,
    'https://x.test/model': MODEL,
    'https://x.test/voices': VOICES,
    ...o.bodies,
  }
  const deps: VoiceDeps = {
    async fetchFile(url, dest, p) {
      log.fetched.push(url)
      const body = (bodies as Record<string, string>)[url]
      if (body === undefined) throw new Error('offline')
      mkdirSync(join(dest, '..'), { recursive: true })
      writeFileSync(dest, body)
      p.onBytes(body.length, body.length)
    },
    async run(argv, p) {
      log.ran.push(argv)
      const [cmd, ...rest] = argv
      if (cmd?.endsWith('/uv') && rest[0] === 'venv') {
        mkdirSync(join(rest[1] as string, 'bin'), { recursive: true })
        writeFileSync(join(rest[1] as string, 'bin', 'python'), '')
      }
      if (rest[0] === '/kit/kokoro_tts.py') {
        if (o.sampleOk === false) return { ok: false, stderr: 'no model' }
        writeFileSync(rest[rest.length - 2] as string, 'RIFFsample')
      }
      return { ok: true }
    },
    unpack: async (tar, into) => {
      mkdirSync(into, { recursive: true })
      writeFileSync(join(into, 'uv'), '#!/bin/sh\n', { mode: 0o755 })
    },
    freeMb: () => 5000,
    ...o,
  }
  return { deps, log }
}
const mk = (o: Parameters<typeof mkDeps>[0] = {}) => {
  const d = mkDeps(o)
  let stopped = 0
  const v = new LocalVoice({
    home,
    manifest,
    deps: d.deps,
    onWarmStop: () => stopped++,
    renderer: '/kit/kokoro_tts.py',
  })
  return { v, ...d, stopped: () => stopped }
}

describe('install', () => {
  test('a good run ends Ready, only after a sample was made', async () => {
    const { v, log } = mk()
    expect(v.status().phase).toBe('not_installed')
    await v.install()
    expect(v.status()).toMatchObject({ phase: 'ready', percent: 100 })
    expect(log.ran.some((a) => a[1] === '/kit/kokoro_tts.py')).toBe(true)
    expect(v.ready()).toBe(true)
    expect(v.rendererCmd()?.[1]).toBe('/kit/kokoro_tts.py')
  })
  test('a failed sample means not Ready, with the reason', async () => {
    const { v } = mk({ sampleOk: false })
    await v.install()
    expect(v.status().phase).toBe('failed')
    expect(v.ready()).toBe(false)
  })
  test('disk short: refuses before any download', async () => {
    const { v, log } = mk({ freeMb: () => 50 })
    await v.install()
    expect(v.status()).toMatchObject({ phase: 'failed' })
    expect(v.status().message).toMatch(/free/i)
    expect(log.fetched).toEqual([])
  })
  test('offline: fails fast with a plain message, nothing marked ready', async () => {
    const { v } = mk({ bodies: { 'https://x.test/uv.tar.gz': undefined as unknown as string } })
    await v.install()
    expect(v.status().phase).toBe('failed')
    expect(v.status().message).toMatch(/internet/i)
    expect(v.ready()).toBe(false)
  })
  test('checksum mismatch: the file is deleted and the install fails', async () => {
    const { v } = mk({ bodies: { 'https://x.test/model': 'tampered' } })
    await v.install()
    expect(v.status().phase).toBe('failed')
    expect(v.status().message).toMatch(/checksum|damaged/i)
    expect(existsSync(join(home, 'voice', 'models', 'kokoro-v1.0.onnx'))).toBe(false)
    expect(existsSync(join(home, 'voice', 'models', 'kokoro-v1.0.onnx.part'))).toBe(false)
  })
  test('interrupted, then run again: files already verified are not fetched again', async () => {
    const first = mk({ bodies: { 'https://x.test/voices': undefined as unknown as string } }) // dies on the second model file
    await first.v.install()
    expect(first.v.status().phase).toBe('failed')
    const second = mk()
    await second.v.install()
    expect(second.v.status().phase).toBe('ready')
    expect(second.log.fetched).not.toContain('https://x.test/model')
    expect(second.log.fetched).not.toContain('https://x.test/uv.tar.gz')
  })
  test('two clicks at once start one install', async () => {
    const { v, log } = mk()
    await Promise.all([v.install(), v.install()])
    expect(log.fetched.filter((u) => u === 'https://x.test/model')).toHaveLength(1)
  })
})

describe('Try again re-checks what is already there', () => {
  test('a damaged uv is fetched and unpacked again, not trusted because it exists', async () => {
    const first = mk()
    await first.v.install()
    await first.v.remove() // a clean slate for the model files, then break only uv
    const a = mk()
    await a.v.install()
    writeFileSync(join(home, 'voice', 'uv', 'uv'), 'damaged') // truncated, as after a crash
    rmSync(join(home, 'voice', 'ready.json')) // so install runs again
    const b = mk()
    await b.v.install()
    expect(b.v.status().phase).toBe('ready')
    expect(b.log.fetched).toContain('https://x.test/uv.tar.gz')
    expect(readFileSync(join(home, 'voice', 'uv', 'uv'), 'utf8')).not.toBe('damaged')
  })
  test('after a restart, a half-finished download is "partial" (so the app can offer Remove), not "not installed"', async () => {
    const first = mk({ bodies: { 'https://x.test/voices': undefined as unknown as string } })
    await first.v.install()
    const after = mk() // a new process: no memory of the failure
    expect(after.v.status().phase).toBe('partial')
    await after.v.remove()
    expect(after.v.status().phase).toBe('not_installed')
  })
})

describe('plain reasons', () => {
  const enospc = () => Object.assign(new Error('write failed'), { code: 'ENOSPC' })
  test('a full disk mid-download says there is not enough free space and deletes the .part', async () => {
    const part = join(home, 'voice', 'models', 'kokoro-v1.0.onnx.part')
    const { v } = mk({
      async fetchFile(url, dest) {
        if (!url.endsWith('/model')) {
          mkdirSync(join(dest, '..'), { recursive: true })
          writeFileSync(dest, url.endsWith('uv.tar.gz') ? UVTAR : VOICES)
          return
        }
        mkdirSync(join(dest, '..'), { recursive: true })
        writeFileSync(`${dest}.part`, 'half')
        throw enospc()
      },
    })
    await v.install()
    expect(v.status().phase).toBe('failed')
    expect(v.status().message).toMatch(/free space/i)
    expect(v.status().message).not.toMatch(/connection|internet/i)
    expect(existsSync(part)).toBe(false)
  })
  test('a refusal by the server is not blamed on the internet connection', async () => {
    const { v } = mk({
      async fetchFile() {
        throw new Error('http 503')
      },
    })
    await v.install()
    expect(v.status().message).toMatch(/503/)
    expect(v.status().message).not.toMatch(/connection/i)
  })
})

describe('the real downloader (a local server)', () => {
  test('a 416 on resume of a part that is already the whole file is complete, not an error', async () => {
    const body = 'whole-file-bytes'
    const srv = Bun.serve({
      port: 0,
      fetch: (req) => (req.headers.get('range') ? new Response('', { status: 416 }) : new Response(body)),
    })
    try {
      const dest = join(home, 'dl', 'f.bin')
      mkdirSync(join(home, 'dl'), { recursive: true })
      writeFileSync(`${dest}.part`, body) // a whole file that never got renamed
      await defaultDeps.fetchFile(`http://localhost:${srv.port}/f`, dest, { onBytes() {} })
      expect(readFileSync(dest, 'utf8')).toBe(body)
      expect(existsSync(`${dest}.part`)).toBe(false)
    } finally {
      srv.stop(true)
    }
  })
})

describe('remove and preferences', () => {
  test('remove stops the worker first, deletes the download, keeps the preference', async () => {
    const { v, stopped } = mk()
    await v.install()
    v.setPrefs({ engine: 'local', voice: 'am_adam' })
    const before = stopped()
    await v.remove()
    expect(stopped()).toBeGreaterThan(before)
    expect(v.ready()).toBe(false)
    expect(existsSync(join(home, 'voice', 'models'))).toBe(false)
    expect(existsSync(join(home, 'voice', 'venv'))).toBe(false)
    expect(v.prefs()).toEqual({ engine: 'local', voice: 'am_adam' })
    expect(v.status().phase).toBe('not_installed')
  })
  test('preferences default to auto and Heart; a bad file or an unknown voice reads as the default', () => {
    const { v } = mk()
    expect(v.prefs()).toEqual({ engine: 'auto', voice: 'af_heart' })
    mkdirSync(join(home, 'voice'), { recursive: true })
    writeFileSync(join(home, 'voice', 'prefs.json'), '{"engine":"warp","voice":"nobody","future":1}')
    expect(v.prefs()).toEqual({ engine: 'auto', voice: 'af_heart' })
  })
  test('a change of preference stops the warm worker and is written atomically', () => {
    const { v, stopped } = mk()
    v.setPrefs({ engine: 'local', voice: 'bm_george' })
    expect(stopped()).toBe(1)
    expect(JSON.parse(readFileSync(join(home, 'voice', 'prefs.json'), 'utf8'))).toEqual({
      engine: 'local',
      voice: 'bm_george',
    })
  })
})
test('Install after restart repairs a missing model', async () => {
  const first = mk()
  await first.v.install()
  const file = join(home, 'voice', 'models', manifest.files[0]!.name)
  expect(existsSync(file)).toBe(true)
  rmSync(file)
  const after = mk()
  await after.v.install()
  expect({ phase: after.v.status().phase, present: existsSync(file) }).toEqual({ phase: 'ready', present: true })
})
test('a download without Content-Length fits the voice result frame', async () => {
  const { readAnswerFrame } = await import('../src/frames-out.ts')
  const { newUlid, parseFrame } = await import('@talos-app/protocol')
  const original = mkDeps().deps.fetchFile
  let peak = 0
  const { v } = mk({
    fetchFile: async (url, dest, p) =>
      original(url, dest, {
        ...p,
        onBytes(done) {
          p.onBytes(done, 0) // defaultDeps reports zero when the total is unknown
          peak = Math.max(peak, v.status().percent ?? 0)
        },
      }),
  })
  await v.install()
  expect(v.ready()).toBe(true)
  const frame = readAnswerFrame(Date.now(), 'voice.local_result', newUlid(), {
    phase: 'installing',
    percent: peak,
    engine: 'auto',
    voice: 'af_heart',
    using: 'say',
    has_command: false,
    free_mb: 5000,
    need_mb: 100,
  })
  expect({ peak, accepted: parseFrame(frame).ok }).toMatchObject({ accepted: true })
})
// skip: read-only directory permissions require a non-root POSIX account.
test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
  'a failed Remove leaves a retryable status',
  async () => {
    const { chmodSync } = await import('node:fs')
    const { v } = mk()
    await v.install()
    const uvDir = join(home, 'voice', 'uv')
    chmodSync(uvDir, 0o555)
    try {
      await v.remove().catch(() => {})
      expect(existsSync(join(uvDir, 'uv'))).toBe(true)
      expect(v.status().phase).not.toBe('removing')
    } finally {
      chmodSync(uvDir, 0o755)
    }
    expect(v.status()).toMatchObject({ phase: 'failed', message: expect.any(String) })
    await v.remove()
    expect(v.status().phase).toBe('not_installed')
  },
)

// skip: chmod 0555 does not block root, and Windows has no POSIX modes
test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
  'a long filesystem path still produces a valid failed status answer',
  async () => {
    const { chmodSync } = await import('node:fs')
    const { newUlid, parseFrame } = await import('@talos-app/protocol')
    const { readAnswerFrame } = await import('../src/frames-out.ts')
    const { VoiceRoute } = await import('../src/voice/route.ts')
    const { VoiceLocalService } = await import('../src/voice/service.ts')
    const longHome = join(home, 'a'.repeat(150), 'b'.repeat(150))
    const local = new LocalVoice({ home: longHome, manifest, renderer: '/kit/kokoro_tts.py', deps: mkDeps().deps })
    const uvDir = join(local.dir, 'uv')
    mkdirSync(uvDir, { recursive: true })
    writeFileSync(join(uvDir, 'old'), 'previous partial install')
    chmodSync(uvDir, 0o555)
    try {
      await local.install()
      expect(local.status().phase).toBe('failed')
      const env = {} as import('../src/config.ts').BridgeEnv
      const route = new VoiceRoute({ env, local, mac: true, say: async () => ({ ok: true }) })
      const service = new VoiceLocalService({
        env,
        local,
        route,
        paths: {} as never,
        media: {} as never,
        log: {} as never,
      })
      const status = await service.request({ action: 'status' })
      const frame = readAnswerFrame(Date.now(), 'voice.local_result', newUlid(), status)
      expect(parseFrame({ ...frame, message: 'Filesystem error' }).ok).toBe(true)
      expect(parseFrame(frame).ok).toBe(true)
    } finally {
      chmodSync(uvDir, 0o755)
    }
  },
)

// skip: root and Windows ignore directory permission bits, so a read-only folder cannot be simulated
test.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
  'a read-only voice folder reports a local write failure',
  async () => {
    const { chmodSync } = await import('node:fs')
    const { v } = mk({ fetchFile: defaultDeps.fetchFile })
    mkdirSync(v.dir)
    chmodSync(v.dir, 0o555)
    try {
      await v.install()
      expect(v.status().phase).toBe('failed')
      expect(v.status().message).not.toMatch(/internet|connection/i)
    } finally {
      chmodSync(v.dir, 0o755)
    }
  },
)

test('Remove during Python setup starts no further install commands', async () => {
  const original = mkDeps().deps.run
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const stages: string[] = []
  const { v } = mk({
    async fetchFile(url, dest, options) {
      options.signal?.throwIfAborted()
      return mkDeps().deps.fetchFile(url, dest, options)
    },
    async run(argv, options) {
      stages.push(argv[1]!)
      if (argv[1] === 'python') {
        entered.resolve()
        await release.promise
      }
      return original(argv, options)
    },
  })
  const installing = v.install()
  await entered.promise
  const removing = v.remove()
  release.resolve()
  await Promise.all([installing, removing])
  expect(v.status().phase).toBe('not_installed')
  expect(stages).toEqual(['python'])
})
