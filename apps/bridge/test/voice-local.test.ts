// The one-time download of the local voice (src/voice/local-voice.ts) with the network and the child processes stubbed: it
// refuses before the first byte when the disk is short, fails plainly offline, throws a checksum mismatch away, resumes after an
// interruption, shows Ready only after a real sample was made, and Remove stops the worker first and leaves the preference.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalVoice, type VoiceDeps } from '../src/voice/local-voice.ts'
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
      const [cmd, ...rest] = argv[1]?.endsWith('/uv.sh') ? argv.slice(2) : argv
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
