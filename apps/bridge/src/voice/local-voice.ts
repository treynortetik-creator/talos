// "Voice on this Mac (free, private)": a one-time download of the Kokoro-82M voice into <data>/voice/ and the owner's choice of
// engine and voice. Everything lives in that one folder (the uv program, its Python, its cache, the venv, the model), so Remove
// is one delete. Nothing is installed system-wide and no system Python is used. The install is a plain sequence that can be run
// again after any interruption: a step whose result is already on disk and checked is skipped. Ready is shown only after the
// voice made a real sample. Status is a snapshot the app polls (phase, step, percent).
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { VOICE_LOCAL_DEFAULT_VOICE, VOICE_LOCAL_VOICES, type VoiceLocalEngineT, voiceSize } from '@talos-app/protocol'
import { runArgv } from '../exec.ts'
import { networkFetch } from '../mac-network.ts'
import { MANIFEST, type VoiceManifest } from './manifest.ts'

export type Prefs = { engine: VoiceLocalEngineT; voice: string }
export type VoiceStatus = {
  phase: 'not_installed' | 'partial' | 'installing' | 'ready' | 'removing' | 'failed'
  step?: string
  percent?: number
  message?: string
}

export type VoiceDeps = {
  /** Downloads `url` to `dest` (resuming a `.part` when it can); throws on any network failure. */
  fetchFile(
    url: string,
    dest: string,
    p: { onBytes(done: number, total: number): void; signal?: AbortSignal },
  ): Promise<void>
  /** Runs a program; never a shell. */
  run(argv: string[], p: { env?: Record<string, string>; timeoutMs: number }): Promise<{ ok: boolean; stderr?: string }>
  /** Unpacks the uv tarball into a folder, its files directly inside. */
  unpack(tarball: string, into: string): Promise<void>
  freeMb(dir: string): number
}

const ENGINES = new Set(['auto', 'local', 'openai'])
/** How long one synthesis with the local voice may take before read aloud uses the macOS voice instead (a cold start loads the model). */
export const LOCAL_TIMEOUT_S = 45

export const defaultDeps: VoiceDeps = {
  async fetchFile(url, dest, p) {
    mkdirSync(join(dest, '..'), { recursive: true })
    const part = `${dest}.part`
    const have = existsSync(part) ? statSync(part).size : 0
    const res = await networkFetch(url, {
      redirect: 'follow',
      headers: have > 0 ? { Range: `bytes=${have}-` } : {},
      ...(p.signal ? { signal: p.signal } : {}),
    })
    if (res.status === 416 && have > 0) {
      // the server says the range starts past the end: the .part is already the whole file (it was never renamed); the caller checks its hash
      renameSync(part, dest)
      return
    }
    if (!res.ok) throw new Error(`http ${res.status}`)
    const resumed = res.status === 206 // a server that ignores Range sends 200 and the whole file: start over
    const length = Number(res.headers.get('content-length'))
    const total = length > 0 ? length + (resumed ? have : 0) : 0
    const reader = res.body?.getReader()
    if (!reader) throw new Error('no body')
    const fd = openSync(part, resumed ? 'a' : 'w')
    let done = resumed ? have : 0
    try {
      for (;;) {
        const { done: end, value } = await reader.read()
        if (end) break
        writeSync(fd, value)
        done += value.length
        p.onBytes(done, total)
      }
    } finally {
      closeSync(fd)
    }
    renameSync(part, dest)
  },
  async run(argv, p) {
    const r = await runArgv(argv, p.timeoutMs, p.env, true)
    return r.ok ? { ok: true } : { ok: false, stderr: 'stderr' in r ? r.stderr : r.reason }
  },
  async unpack(tarball, into) {
    mkdirSync(into, { recursive: true })
    const r = await runArgv(['/usr/bin/tar', '-xzf', tarball, '-C', into, '--strip-components', '1'], 120_000)
    if (!r.ok) throw new Error('unpack failed')
  },
  freeMb(dir) {
    try {
      const s = statfsSync(dir)
      return Math.floor((s.bavail * s.bsize) / 1_048_576)
    } catch {
      return Number.MAX_SAFE_INTEGER // cannot tell: the install tries, and a full disk fails it plainly
    }
  },
}

async function sha256Of(file: string): Promise<string> {
  const h = createHash('sha256')
  for await (const c of createReadStream(file)) h.update(c as Buffer)
  return h.digest('hex')
}

export type LocalVoiceOptions = {
  home: string
  manifest?: VoiceManifest
  deps?: VoiceDeps
  /** The renderer script (kit/scripts/voice/kokoro_tts.py), run from where it is. */
  renderer: string
  /** Stops the warm voice workers: on a change of engine or voice, and before Remove deletes anything. */
  onWarmStop?: () => void
  log?: { info(m: string, d?: Record<string, unknown>): void; warn(m: string, d?: Record<string, unknown>): void }
}

export class LocalVoice {
  readonly timeoutS = LOCAL_TIMEOUT_S
  private readonly manifest: VoiceManifest
  private readonly deps: VoiceDeps
  readonly dir: string
  private job: Promise<void> | null = null
  private state: VoiceStatus = { phase: 'not_installed' }
  private abort: AbortController | null = null

  constructor(private o: LocalVoiceOptions) {
    this.manifest = o.manifest ?? (MANIFEST as VoiceManifest)
    this.deps = o.deps ?? defaultDeps
    this.dir = join(o.home, 'voice')
  }

  private p = (...a: string[]) => join(this.dir, ...a)
  get needMb(): number {
    return this.manifest.needMb
  }
  freeMb(): number {
    mkdirSync(this.dir, { recursive: true })
    return this.deps.freeMb(this.dir)
  }

  // ---- preferences: one small file the bridge reads live; an unknown value reads as the default --------------------------
  prefs(): Prefs {
    const def: Prefs = { engine: 'auto', voice: VOICE_LOCAL_DEFAULT_VOICE }
    try {
      const j = JSON.parse(readFileSync(this.p('prefs.json'), 'utf8')) as Record<string, unknown>
      return {
        engine: typeof j.engine === 'string' && ENGINES.has(j.engine) ? (j.engine as VoiceLocalEngineT) : def.engine,
        voice: VOICE_LOCAL_VOICES.some((v) => v.id === j.voice) ? (j.voice as string) : def.voice,
      }
    } catch {
      return def
    }
  }
  setPrefs(next: Partial<Prefs>): Prefs {
    const merged = { ...this.prefs(), ...next }
    mkdirSync(this.dir, { recursive: true })
    const tmp = this.p(`prefs.json.${randomUUID().slice(0, 8)}.tmp`)
    writeFileSync(tmp, JSON.stringify(merged), { mode: 0o600 })
    renameSync(tmp, this.p('prefs.json'))
    this.o.onWarmStop?.()
    return merged
  }

  // ---- state -------------------------------------------------------------------------------------------------------
  ready(): boolean {
    return (
      existsSync(this.p('ready.json')) &&
      existsSync(this.p('venv', 'bin', 'python')) &&
      this.manifest.files.every((f) => existsSync(this.p('models', f.name)))
    )
  }
  /** The argv that renders with the downloaded voice; the route adds the voice and the `{out}` `{text}` arguments. */
  rendererCmd(): string[] | undefined {
    return this.ready() ? [this.p('venv', 'bin', 'python'), this.o.renderer, '--models', this.p('models')] : undefined
  }
  status(): VoiceStatus {
    if (this.state.phase === 'installing' || this.state.phase === 'removing' || this.state.phase === 'failed')
      return this.state
    if (this.ready()) return { phase: 'ready', percent: 100 }
    return this.leftovers() ? { phase: 'partial' } : { phase: 'not_installed' }
  }

  /** Something of a download is on disk (a stopped install): the app offers Remove for it. */
  private leftovers(): boolean {
    return ['uv', 'python', 'venv', 'models', 'cache', 'tmp', 'home', 'ready.json'].some((n) => existsSync(this.p(n)))
  }

  // ---- install -----------------------------------------------------------------------------------------------------
  /** Starts the install and returns when it is done (the caller does not wait for it: status() is polled). One at a time. */
  install(): Promise<void> {
    if (this.job) return this.job
    if (this.ready()) return Promise.resolve()
    this.abort = new AbortController()
    this.state = { phase: 'installing', step: 'check', percent: 0 }
    this.job = this.runInstall()
      .catch((e: unknown) => {
        const msg = e instanceof InstallError ? e.message : `The download stopped: ${(e as Error).message}`
        this.o.log?.warn('local voice install failed', { error: (e as Error).message })
        this.state = { phase: 'failed', message: msg }
      })
      .finally(() => {
        this.job = null
        this.abort = null
      })
    return this.job
  }

  private step(step: string, percent: number) {
    this.state = { phase: 'installing', step, percent }
  }

  private async runInstall(): Promise<void> {
    const m = this.manifest
    mkdirSync(this.dir, { recursive: true })
    rmSync(this.p('ready.json'), { force: true })
    const free = this.deps.freeMb(this.dir)
    if (free < m.needMb)
      throw new InstallError(
        `There is not enough free space: the voice needs about ${voiceSize(m.needMb, 'up')} and ${voiceSize(free)} is free.`,
      )
    const signal = this.abort?.signal
    const net = async (
      url: string,
      dest: string,
      lo: number,
      hi: number,
      step: string,
      want: { sha256: string; size: number },
    ) => {
      if (existsSync(dest) && (await sha256Of(dest)) === want.sha256) return // already here and checked
      rmSync(dest, { force: true })
      try {
        await this.deps.fetchFile(url, dest, {
          onBytes: (done, total) => {
            const fraction = Math.min(1, done / (total > 0 ? total : want.size))
            this.step(step, lo + Math.floor((hi - lo) * fraction))
          },
          ...(signal ? { signal } : {}),
        })
      } catch (e) {
        const err = e as NodeJS.ErrnoException
        if (err.code === 'ENOSPC') {
          rmSync(`${dest}.part`, { force: true })
          rmSync(dest, { force: true })
          throw new InstallError(
            'There is not enough free space on your Mac to finish the download. Free some up and try again.',
          )
        }
        if (err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'EROFS')
          throw new InstallError(
            'Talos cannot write to its voice folder (it is read-only or not allowed). Fix the folder permissions and try again.',
          )
        if (/^http \d+/.test(err.message))
          throw new InstallError(`The download server refused the request (${err.message}). Try again later.`)
        throw new InstallError('The download needs the internet once. Check your connection and try again.')
      }
      if ((await sha256Of(dest)) !== want.sha256) {
        rmSync(dest, { force: true })
        rmSync(`${dest}.part`, { force: true })
        throw new InstallError(
          'The download was damaged (its checksum did not match), so it was thrown away. Try again.',
        )
      }
    }

    // 1. uv (a pinned, signed build): a program in our own folder, not the system's
    this.step('runtime', 2)
    const uv = this.p('uv', 'uv')
    // the unpacked program is only trusted while it is the one we unpacked from the verified download: its hash is kept beside it
    const pin = this.p('uv', '.sha256')
    const uvOk = existsSync(uv) && existsSync(pin) && (await sha256Of(uv)) === readFileSync(pin, 'utf8').trim()
    if (!uvOk) {
      const tar = this.p('tmp', 'uv.tar.gz')
      await net(m.uv.url, tar, 2, 6, 'runtime', m.uv)
      rmSync(this.p('uv'), { recursive: true, force: true })
      await this.deps.unpack(tar, this.p('uv'))
      writeFileSync(pin, await sha256Of(uv))
      rmSync(this.p('tmp'), { recursive: true, force: true })
    }
    const env: Record<string, string> = {
      PATH: '/usr/bin:/bin',
      HOME: this.p('home'),
      UV_NO_CONFIG: '1',
      UV_CACHE_DIR: this.p('cache'),
      UV_PYTHON_INSTALL_DIR: this.p('python'),
      UV_PYTHON_BIN_DIR: this.p('bin'),
      UV_MANAGED_PYTHON: '1',
      UV_LINK_MODE: 'copy',
      UV_NO_PROGRESS: '1',
    }
    mkdirSync(this.p('home'), { recursive: true })
    const run = async (argv: string[], timeoutMs: number, what: string) => {
      signal?.throwIfAborted() // a Remove while an earlier step ran: start nothing more
      const r = await this.deps.run(argv, { env, timeoutMs })
      if (!r.ok)
        throw new InstallError(`${what} did not finish${r.stderr ? ` (${r.stderr.slice(0, 120)})` : ''}. Try again.`)
    }
    // 2. a private Python (uv checks its own download), 3. the venv at its final place, 4. the hashed wheels, binary only
    this.step('python', 8)
    // each through the kit's uv.sh: on a Mac without the developer tools uv would open Apple's install window
    const viaKit = ['/bin/bash', join(this.o.renderer, '..', '..', 'uv.sh'), uv]
    await run([...viaKit, 'python', 'install', m.python], 600_000, 'Setting up Python')
    this.step('packages', 22)
    const venv = this.p('venv')
    if (!existsSync(join(venv, 'bin', 'python')))
      await run([...viaKit, 'venv', venv, '--python', m.python], 120_000, 'Setting up Python')
    await run(
      [
        ...viaKit,
        'pip',
        'install',
        '--python',
        join(venv, 'bin', 'python'),
        '--require-hashes',
        '--only-binary',
        ':all:',
        '-r',
        m.lockFile,
      ],
      900_000,
      'Installing the voice packages',
    )
    // 5. the model files, each checked against its pinned hash
    for (const [i, f] of m.files.entries()) {
      const lo = 40 + i * 50 * 0.9
      await net(f.url, this.p('models', f.name), lo, lo + (i === 0 ? 45 : 5), 'model', f)
    }
    // 6. Ready only once the voice has really spoken
    this.step('testing', 96)
    const sample = this.p('tmp', 'sample.wav')
    mkdirSync(this.p('tmp'), { recursive: true })
    const r = await this.deps.run(
      [
        join(venv, 'bin', 'python'),
        this.o.renderer,
        '--models',
        this.p('models'),
        '--voice',
        VOICE_LOCAL_DEFAULT_VOICE,
        sample,
        'Hello. This voice is made on your Mac.',
      ],
      { env: { PATH: '/usr/bin:/bin', HOME: this.p('home') }, timeoutMs: 120_000 },
    )
    if (!r.ok || !existsSync(sample) || readFileSync(sample).length === 0)
      throw new InstallError(
        `The voice was downloaded but did not speak${r.stderr ? ` (${r.stderr.slice(0, 120)})` : ''}. Try again, or remove it and start over.`,
      )
    rmSync(this.p('tmp'), { recursive: true, force: true })
    rmSync(this.p('cache'), { recursive: true, force: true }) // the wheels are installed; the cache would only cost disk
    writeFileSync(
      this.p('ready.json'),
      JSON.stringify({ uv: m.uv.version, python: m.python, at: new Date().toISOString() }),
    )
    this.state = { phase: 'ready', percent: 100 }
    this.o.onWarmStop?.() // a worker started before the download must not keep the old engine
  }

  // ---- remove ------------------------------------------------------------------------------------------------------
  /** Stops the worker, then deletes everything the download put there; the preference stays. */
  async remove(): Promise<void> {
    this.abort?.abort()
    if (this.job) await this.job.catch(() => {})
    this.state = { phase: 'removing' }
    try {
      this.o.onWarmStop?.() // the worker holds the model files open: it goes before they do
      for (const n of ['ready.json', 'uv', 'python', 'bin', 'cache', 'venv', 'models', 'tmp', 'home'])
        rmSync(this.p(n), { recursive: true, force: true })
      this.state = { phase: 'not_installed' }
    } catch (e) {
      this.o.log?.warn('local voice removal failed', { error: (e as Error).message })
      this.state = { phase: 'failed', message: 'Some voice files could not be removed. Try Remove again.' }
    }
  }
}

class InstallError extends Error {}
