// Listen, measured: the time from a real press on the real button to the first sound the page really plays. Started by hand, not
// part of any gate or test. A local relay (with the web app), a live bridge with a made-up home and the owner's own voice command,
// and a headless browser that presses the button. The element's output goes through a level meter in the page, and nothing is heard
// on the speakers. Sound = the first 128-sample block whose peak is over -45 dBFS, not the `playing` event.
//
//   nice -n 10 node --experimental-transform-types --disable-warning=ExperimentalWarning scripts/listen-bench.ts \
//     --case ready|early|old|cold|seam-ready|seam-early|seam-whole [--n 30] [--speed 1] [--settle 3000] [--no-build] [--label text]
// LISTEN_BENCH_TTS: the voice command (a program that takes {out} {text} and --serve); without it nothing runs.
// LISTEN_BENCH_PY: a Python file to run under the same environment instead of that program (a changed contract under test).
// Prints one JSON object; the whole run stays under five minutes at 30 presses. Everything it starts is stopped by pid at the end.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, loadavg, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from '@playwright/test'
import { Cli } from '../e2e/harness/stack.ts'
import { cleanEnv } from '../e2e/sandbox/state.ts'
import {
  bindingMac,
  createExtractableDeviceKeyForTests,
  deriveEnrollAuth,
  deriveEnrollBind,
  fingerprintWords,
  parseEnrollFragment,
} from '../packages/protocol/src/index.ts'

// nothing a child starts may inherit the identity of the session or the Talos this was typed in
const keep = cleanEnv()
for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]

const ROOT = resolve(import.meta.dirname, '..')
const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`)
  return i > 0 ? (process.argv[i + 1] ?? d) : d
}
const CASE = arg('case', '') as string
const N = Number(arg('n', '30'))
const SPEED = Number(arg('speed', '1'))
const SETTLE = Number(arg('settle', '3000'))
const SEAM = CASE.startsWith('seam')
const TTS = process.env.LISTEN_BENCH_TTS
if (!TTS || !/^(ready|early|old|cold|seam-ready|seam-early|seam-whole)$/.test(CASE)) {
  console.error('usage: see the top of this file; LISTEN_BENCH_TTS must name the voice command')
  process.exit(2)
}
type Meter = {
  t0: number
  first: number | null
  playing: number | null
  env: number[]
  last: number
  node: AudioWorkletNode | null
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const pct = (a: number[], p: number) => {
  const s = [...a].sort((x, y) => x - y)
  return s.length
    ? Math.round(s[Math.max(0, Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1))] as number)
    : null
}

// Agent messages: plain prose in sentences of the length a real reply has; each one is its own text.
const SENT = [
  'I went through the build log and the failure comes from the second step, not the first.',
  'The cache was stale, so I cleared it and ran the whole thing again from the start.',
  'Two of the checks were slow, but neither one failed, and the rest finished within a minute.',
  'If you want, I can also move the setup into a script so the next run needs no typing at all.',
  'Nothing else in the folder changed, and I left your notes exactly where they were.',
  'The new version reads the settings once and keeps them, which is why the second call is quick.',
  'Tell me which of the two layouts you prefer and I will finish the rest this afternoon.',
]
const text = (i: number, chars: number) => {
  let t = `Update ${i}. `
  for (let k = i; t.length < chars; k++) t += `${SENT[k % SENT.length]} `
  return t.trim()
}
const LEN = SEAM ? 700 : 420

const root = mkdtempSync(join(tmpdir(), 'listen-bench-'))
const d = {
  home: join(root, 'home'),
  user: join(root, 'user'),
  agent: join(root, 'agent'),
  data: join(root, 'relay'),
  inbox: join(root, 'inbox'),
}
for (const p of Object.values(d)) mkdirSync(p, { recursive: true, mode: 0o700 })
const pids: number[] = []
const stopAll = () => {
  for (const p of pids.splice(0).reverse())
    try {
      process.kill(p, 'SIGTERM')
    } catch {}
}

async function main() {
  if (!process.argv.includes('--no-build')) {
    for (const f of ['@talos-app/relay', '@talos-app/web'])
      spawnSync('pnpm', ['--filter', f, 'build'], { cwd: ROOT, stdio: 'ignore' })
  }
  const port = await new Promise<number>((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port
      s.close(() => res(p))
    })
  })
  const origin = `http://localhost:${port}`
  const env = cleanEnv()
  const run = (cmd: string, a: string[], extra: Record<string, string>) =>
    spawnSync(cmd, a, {
      cwd: join(ROOT, 'apps/bridge'),
      env: { ...env, TALOS_APP_HOME: d.home, ...extra },
      encoding: 'utf8',
    })
  const cli = join(ROOT, 'apps/bridge/src/cli.ts')
  const init = run('bun', ['run', cli, 'init', '--relay-url', origin], { HOME: d.user })
  const pubkey = /BRIDGE_PUBKEY=([A-Za-z0-9_-]{43})/.exec(init.stdout)?.[1]
  if (!pubkey) throw new Error(`init failed: ${init.stdout}${init.stderr}`.slice(0, 500))
  // The voice command: the owner's, kept warm, with no paid backup and the real home for its own model files.
  const py = process.env.LISTEN_BENCH_PY
  const tts = join(root, 'voice.sh')
  writeFileSync(
    tts,
    `#!/bin/bash\nexport HOME=${JSON.stringify(homedir())} PHONON_NO_BACKUP=1\n${py ? `exec "$HOME/.virgil/phonon-venv/bin/python" ${JSON.stringify(py)} "$@"` : `exec bash ${JSON.stringify(TTS)} "$@"`}\n`,
  )
  chmodSync(tts, 0o700)
  const ffmpeg =
    ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((p) => spawnSync(p, ['-version']).status === 0) ??
    'ffmpeg'
  const envFile = join(d.home, 'bridge.env')
  writeFileSync(
    envFile,
    `${readFileSync(envFile, 'utf8').replace(/\n*$/, '\n')}${[
      'TALOS_APP_SCHEDULER=off',
      'TALOS_APP_CHRONOS_AUTODISCOVER=off',
      'TALOS_EXPLAINER=off',
      `TALOS_INBOX_ROOT=${d.inbox}`,
      `TALOS_APP_TTS_CMD=${JSON.stringify([tts, '{out}', '{text}'])}`,
      'TALOS_APP_TTS_SERVE=1',
      `TALOS_APP_FFMPEG=${ffmpeg}`,
      ...(process.env.LISTEN_BENCH_FREE ? [`TALOS_APP_TTS_FREE=${process.env.LISTEN_BENCH_FREE}`] : []),
    ].join('\n')}\n`,
    { mode: 0o600 },
  )
  // the relay, with the built web app beside it
  writeFileSync(
    join(root, 'relay.mjs'),
    `const m = await import(${JSON.stringify(pathToFileURL(join(ROOT, 'apps/relay/dist/index.js')).href)})
const env = m.loadEnv(JSON.parse(process.env.RELAY_SETTINGS))
await m.startRelay({ env, port: ${port}, host: '127.0.0.1', webDir: ${JSON.stringify(join(ROOT, 'apps/web/dist'))} })
console.log('relay up')\n`,
  )
  const relay = spawn('node', [join(root, 'relay.mjs')], {
    env: {
      ...env,
      RELAY_SETTINGS: JSON.stringify({
        NODE_ENV: 'development',
        PORT: String(port),
        PUBLIC_ORIGIN: origin,
        RP_ID: 'localhost',
        DATA_DIR: d.data,
        DATA_KEY: Buffer.alloc(32, 7).toString('base64'),
        BRIDGE_PUBKEY: pubkey,
        TRUST_PROXY_HOPS: '0',
        LOG_LEVEL: 'warn',
      }),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  pids.push(relay.pid as number)
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(`${origin}/healthz`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break
    await sleep(200)
  }
  // the bridge, spoken to like Claude Code speaks to it (MCP over stdin and stdout)
  run('bun', ['run', cli, 'install-mcp', '--agent-dir', d.agent], { HOME: d.user })
  const mcp = (
    JSON.parse(readFileSync(join(d.agent, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>
    }
  ).mcpServers['talos-app']
  if (!mcp) throw new Error('no talos-app server in .mcp.json')
  const bridge = spawn(mcp.command, mcp.args, {
    cwd: d.agent,
    env: { ...env, ...mcp.env, HOME: d.user, TALOS_INBOX_ROOT: d.inbox, TALOS_APP_HOME: d.home, TALOS_APP_BRIDGE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  pids.push(bridge.pid as number)
  const waiting = new Map<number, (v: { result?: { content?: { text?: string }[] } }) => void>()
  let buf = ''
  bridge.stdout.on('data', (c: Buffer) => {
    buf += c.toString()
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      try {
        const m = JSON.parse(line)
        if (typeof m.id === 'number') waiting.get(m.id)?.(m)
      } catch {}
    }
  })
  let seq = 0
  const rpc = (method: string, params: unknown) =>
    new Promise<{ result?: { content?: { text?: string }[] } }>((res, rej) => {
      const id = ++seq
      waiting.set(id, res)
      bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      setTimeout(() => rej(new Error(`no answer to ${method}`)), 30_000).unref()
    })
  await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'listen-bench', version: '0' },
  })
  bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  const tool = async (name: string, args: unknown) =>
    (await rpc('tools/call', { name, arguments: args })).result?.content?.[0]?.text ?? ''
  const threads = await tool('list_threads', {})
  const thread = /"id"\s*:\s*"([^"]+)"/.exec(threads)?.[1] ?? /\b(main|general)\b/.exec(threads)?.[1] ?? 'main'
  const post = async (t: string) =>
    /id: (m_[0-9A-Z]{26})/.exec(await tool('reply', { thread_id: thread, text: t }))?.[1] ?? ''

  // the owner's device: the browser's own key, enrolled the way a phone is (setup link, four words confirmed at the prompt)
  const key = await createExtractableDeviceKeyForTests()
  const enroll = new Cli(d.home, ['enroll', '--label', 'bench', '--no-qr'], { ...env, HOME: d.user })
  const [link] = await enroll.waitFor(/https?:\/\/\S+\/enroll#\S+/, 60_000)
  const parsed = parseEnrollFragment(link as string)
  if (!parsed.ok) throw new Error('setup link not readable')
  const headers = { Origin: origin, 'X-Talos-CSRF': '1', 'Content-Type': 'application/json' }
  const post1 = (path: string, body: unknown, cookie?: string) =>
    fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
    })
  const auth = deriveEnrollAuth(parsed.code)
  const sess = await post1('/api/auth/enroll/session', { code_auth: auth })
  const cookie = /__Host-talos_s=([^;]+)/.exec(sess.headers.get('set-cookie') ?? '')?.[1]
  if (!cookie) throw new Error(`no session: ${sess.status}`)
  const ver = await post1(
    '/api/auth/device/verify',
    {
      device: { id: key.deviceId, name: 'bench', pubkey_jwk: key.publicJwk },
      binding: bindingMac(deriveEnrollBind(parsed.code), key.deviceId, key.publicJwk),
      code_auth: auth,
    },
    `__Host-talos_s=${cookie}`,
  )
  if (ver.status !== 202) throw new Error(`verify ${ver.status}`)
  const [, words] = await enroll.waitFor(/\[([^\s\]]+ [^\s\]]+ [^\s\]]+ [^\s\]]+)\]\? \[y\/N\]/, 30_000)
  if (words !== fingerprintWords(key.deviceId).join(' ')) throw new Error('the four words differ')
  await sleep(600)
  enroll.write('y\n')
  await enroll.done(30_000)

  // agent messages first for the old cases: the thread has not been opened by any device when they arrive
  const oldCase = CASE === 'old' || CASE === 'cold'
  const made: string[] = []
  if (oldCase) for (let i = 0; i < N + 1; i++) made.push(await post(text(i, LEN)))

  const browser = await chromium.launch({
    headless: true,
    args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  })
  const ctx = await browser.newContext({
    baseURL: origin,
    viewport: { width: 420, height: 900 },
    bypassCSP: true,
  })
  await ctx.addCookies([
    {
      name: '__Host-talos_s',
      value: cookie,
      domain: 'localhost',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ])
  const page = await ctx.newPage()
  if (process.env.LISTEN_BENCH_DEBUG) page.on('console', (m) => console.error('page', m.type(), m.text().slice(0, 200)))
  page.on('pageerror', (e) => console.error('pageerror', e.message.slice(0, 200)))
  await page.goto(`${origin}/healthz`)
  const jwks = { priv: key.privateJwk, pub: key.publicJwk, id: key.deviceId }
  await page.evaluate(async (k) => {
    const alg = { name: 'ECDSA', namedCurve: 'P-256' }
    const privateKey = await crypto.subtle.importKey('jwk', k.priv, alg, false, ['sign'])
    const publicKey = await crypto.subtle.importKey('jwk', k.pub as JsonWebKey, alg, true, ['verify'])
    const db: IDBDatabase = await new Promise((res, rej) => {
      const r = indexedDB.open('talos-app', 2)
      r.onupgradeneeded = () => {
        for (const n of ['keys', 'outbox', 'blobs', 'cache', 'drafts', 'schedules']) r.result.createObjectStore(n)
      }
      r.onsuccess = () => res(r.result)
      r.onerror = () => rej(r.error)
    })
    await new Promise<void>((res, rej) => {
      const tx = db.transaction('keys', 'readwrite')
      tx.objectStore('keys').put({ privateKey, publicKey, publicJwk: k.pub, deviceId: k.id }, 'device')
      tx.oncomplete = () => res()
      tx.onerror = () => rej(tx.error)
    })
    db.close()
  }, jwks)
  await page.addInitScript(
    ({ speed, still }) => {
      // an old message is one the page has not been showing: without this the page would fetch every message it shows
      if (still) (window as unknown as { IntersectionObserver?: unknown }).IntersectionObserver = undefined
      localStorage.setItem('talos.audio.speed', String(speed))
      // the element's sound goes through a level meter and nowhere else (gain 0: silent on the speakers)
      const b: Meter = { t0: 0, first: null, playing: null, env: [], last: 0, node: null, swaps: [] }
      ;(window as unknown as { __b: Meter }).__b = b
      document.addEventListener(
        'click',
        () => {
          b.t0 = performance.now()
        },
        true,
      )
      const Orig = window.Audio
      const el = new Orig()
      const ac = new AudioContext()
      const code = `class M extends AudioWorkletProcessor{constructor(){super();this.on=false;this.f=false;this.port.onmessage=(e)=>{if(e.data==='arm'){this.on=true;this.f=false}else if(e.data==='off'){this.on=false}}}process(i){const c=i[0][0];if(!c)return true;let p=0;for(let k=0;k<c.length;k++){const v=Math.abs(c[k]);if(v>p)p=v}if(this.on){this.port.postMessage({p});if(!this.f&&p>0.00562){this.f=true;this.port.postMessage({first:1})}}return true}}registerProcessor('m',M)`
      void ac.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))).then(() => {
        const src = ac.createMediaElementSource(el)
        const node = new AudioWorkletNode(ac, 'm')
        const mute = ac.createGain()
        mute.gain.value = 0
        src.connect(node).connect(mute).connect(ac.destination)
        node.port.onmessage = (e) => {
          if (e.data.first) b.first = performance.now()
          if (e.data.p !== undefined) {
            b.env.push(e.data.p)
            if (e.data.p > 0.00562) b.last = b.env.length
          }
        }
        b.node = node
      })
      let endedAt = 0
      el.addEventListener('ended', () => {
        endedAt = performance.now()
      })
      el.addEventListener('playing', () => {
        if (endedAt) b.swaps.push(Math.round(performance.now() - endedAt))
        endedAt = 0
        b.playing ??= performance.now()
      })
      let used = false
      // a constructor that hands out the metered element first (biome would make an arrow of a plain function)
      const Stand = new Proxy(Orig, {
        construct(target, args) {
          if (used) return Reflect.construct(target, args)
          used = true
          return el
        },
      })
      ;(window as unknown as { Audio: unknown }).Audio = Stand
    },
    { speed: SPEED, still: oldCase },
  )
  await page.goto(`${origin}/t/${thread}`)
  await page.waitForFunction(() => Boolean((window as unknown as { __b: Meter }).__b.node), undefined, {
    timeout: 15000,
  })
  const btn = page.locator('[data-testid=speak]')
  const arm = () =>
    page.evaluate(() => {
      const b = (window as unknown as { __b: Meter }).__b
      b.first = null
      b.playing = null
      b.swaps = []
      b.env = []
      b.last = 0
      b.node.port.postMessage('arm')
    })
  const voicePid = () => {
    const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).stdout.split('\n')
    for (const l of ps) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)
      if (m && Number(m[2]) === bridge.pid && /python|phonon|voice\.sh/.test(m[3] as string)) return Number(m[1])
    }
    return 0
  }
  await btn
    .first()
    .waitFor({ timeout: 20_000 })
    .catch(() => {})

  if (CASE !== 'cold') {
    // the voice is loaded before the first measured press (the model takes about a second to load once)
    const w = await post(text(999, LEN))
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid=speak]').length > n, made.length, {
      timeout: 15000,
    })
    await arm()
    await btn.nth(made.length).click()
    await page.waitForFunction(() => (window as unknown as { __b: Meter }).__b.first !== null, undefined, {
      timeout: 30000,
    })
    await page.locator('[data-testid=speak][data-state=playing]').first().click()
    made.push(w)
    await sleep(1500)
  }
  /** Lets the message play to its end (no sound for two seconds), then reads the silences out of what was played. */
  const playOut = async () => {
    // play to the end: no sound for two seconds while the element is not moving
    for (let w = 0; w < 120; w++) {
      await sleep(500)
      const s = await page.evaluate(() => {
        const b = (window as unknown as { __b: Meter }).__b
        return { n: b.env.length, last: b.last }
      })
      if (s.n - s.last > 2000 / 2.67) break
    }
    const env: number[] = await page.evaluate(() => (window as unknown as { __b: Meter }).__b.env)
    const swaps: number[] = await page.evaluate(() => (window as unknown as { __b: Meter }).__b.swaps)
    const last = env.findLastIndex((v) => v > 0.00562)
    const first = env.findIndex((v) => v > 0.00562)
    const runs: number[] = []
    let s = -1
    for (let k = first; k <= last; k++) {
      if ((env[k] as number) <= 0.00562) {
        if (s < 0) s = k
      } else if (s >= 0) {
        const ms = ((k - s) * 128000) / 48000 // at the context's rate, in wall time
        if (ms >= 50) runs.push(Math.round(ms * SPEED)) // in the message's own time
        s = -1
      }
    }
    return {
      longest: Math.max(0, ...runs),
      over450: runs.filter((r) => r > 450).length,
      runs,
      audibleMs: Math.round(((last - first) * 128000) / 48000),
      swaps,
    }
  }

  const lat: number[] = []
  const via: number[] = []
  const seams: { longest: number; over450: number; runs: number[]; audibleMs: number; swaps: number[] }[] = []
  let fails = 0
  const t0run = Date.now()
  let trialMs = 0 // a run stays under five minutes: no trial starts that would not end before the limit
  for (let i = 0; i < N && Date.now() - t0run + trialMs < 255_000; i++) {
    const trialAt = Date.now()
    let idx: number
    if (oldCase) {
      idx = (i * 7) % (N + 1) // older messages, far from the one pressed last: its neighbours were on screen and may be made ahead
      await sleep(150)
    } else {
      made.push(await post(text(SEAM ? 0 : i, LEN))) // a seam run plays the same words each time
      idx = made.length - 1
      await page.waitForFunction((n) => document.querySelectorAll('[data-testid=speak]').length > n, idx, {
        timeout: 15000,
      })
      if (CASE === 'ready' || CASE === 'seam-ready') await sleep(SETTLE)
    }
    if (CASE === 'cold') {
      const v = voicePid()
      if (v) process.kill(v, 'SIGKILL')
      await sleep(400)
    }
    await arm()
    await btn.nth(idx).click({ timeout: 10000 })
    const ok = await page
      .waitForFunction(() => (window as unknown as { __b: Meter }).__b.first !== null, undefined, {
        timeout: 20000,
        polling: 5,
      })
      .then(
        () => true,
        () => false,
      )
    const r = await page.evaluate(() => {
      const b = (window as unknown as { __b: Meter }).__b
      return { t0: b.t0, first: b.first, playing: b.playing }
    })
    if (!ok) fails++
    else {
      lat.push(r.first - r.t0)
      if (r.playing) via.push(r.playing - r.t0)
    }
    if (SEAM && ok) {
      seams.push(await playOut())
      if (CASE === 'seam-whole') {
        // the same message again, after a reload: what the Mac kept (the whole message in one file) is what plays
        await page.reload()
        await page.waitForFunction(() => Boolean((window as unknown as { __b: Meter }).__b.node), undefined, {
          timeout: 15000,
        })
        await btn.nth(idx).waitFor({ timeout: 15000 })
        await arm()
        await btn.nth(idx).click({ timeout: 10000 })
        await page.waitForFunction(() => (window as unknown as { __b: Meter }).__b.first !== null, undefined, {
          timeout: 20000,
          polling: 5,
        })
        seams.push(await playOut())
      }
    } else if (ok) {
      const playingBtn = page.locator('[data-testid=speak][data-state=playing]')
      if (await playingBtn.count())
        await playingBtn
          .first()
          .click()
          .catch(() => {})
    }
    if (CASE !== 'ready' && CASE !== 'seam-ready') await sleep(SEAM ? 200 : 2500) // what the last press left to make is done before the next one
    trialMs = Math.max(trialMs, Date.now() - trialAt)
  }
  // what the pieces added to the silences: each pause (from 50 ms) of the piecewise play against the same pause in the whole file
  const addedByPieces =
    seams.length > 1 && seams.length % 2 === 0
      ? seams.flatMap((x, i) => {
          const whole = seams[i + 1]?.runs
          return i % 2 === 0 && whole?.length === x.runs.length
            ? [Math.max(0, ...x.runs.map((r, k) => r - (whole[k] as number)))]
            : []
        })
      : undefined
  const out = {
    label: arg('label', ''),
    load: Math.round(loadavg()[0] as number),
    case: CASE,
    speed: SPEED,
    n: lat.length,
    fails,
    median: pct(lat, 50),
    p95: pct(lat, 95),
    min: pct(lat, 0),
    max: pct(lat, 100),
    playingEventMedian: pct(via, 50),
    settleMs: CASE.endsWith('ready') ? SETTLE : undefined,
    seams: SEAM ? seams : undefined,
    addedByPieces,
  }
  console.log(JSON.stringify(out))
  await browser.close()
}

main()
  .catch((e) => {
    console.error(`listen-bench: ${(e as Error).message}`)
    process.exitCode = 1
  })
  .finally(async () => {
    stopAll()
    await sleep(1500)
    // a voice process the bridge could not end itself: named by its start folder, ended by pid
    for (const l of spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(l)
      if (m && (m[2] as string).includes(root) && Number(m[1]) !== process.pid)
        try {
          process.kill(Number(m[1]), 'SIGKILL')
        } catch {}
    }
    if (process.env.LISTEN_BENCH_KEEP) console.error(`kept ${root}`)
    else rmSync(root, { recursive: true, force: true })
    process.exit(process.exitCode ?? 0)
  })
