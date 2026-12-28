// `talos-app own-server railway [--agreed] [--workspace <name>]`: the person's own Talos server at Railway, set up with Railway's own command
// line tool, for the button "Let your agent do it" of the page "Use Talos on your phone" (PhoneServerPage.swift) and for a terminal.
//
// It costs money, so nothing starts without a yes: the press in the app (`--agreed`), or the answer in the terminal. The person signs in and
// picks the plan at Railway, in the browser. Talos never sees a password, a token or a card, and never picks a plan.
//
// Railway's tool gets a home of its own in the closed folder (own-server/railway): it is installed there by Railway's own installer, a sign-in
// this person already has stays untouched, and tool and sign-in are removed when the server runs. What is kept is which project it is
// (made.json), so that a run that was cut short goes on with the same server and never makes, and bills, a second one.
//
// Standard output is one sentence per step for the person; the last line is the server's address. What went wrong is one sentence on
// standard error. The code goes to the tool on its standard input, never in its arguments.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import type { CliIO } from './cli-main.ts'
import { ensureDir, writeJsonAtomic } from './fsutil.ts'
import { networkFetch, timeLimit } from './mac-network.ts'
import { plainLine } from './relay/railway.ts'
import { mayRun } from './test-run.ts'

const IMAGE = 'ghcr.io/treynortetik-creator/talos-relay:stable'
const INSTALLER = 'https://railway.com/install.sh'
const PLANS = 'https://railway.com/workspace/plans'
/** Railway's names for the plans that pay. Any other word, or none, counts as not paid. */
const PAID = ['HOBBY', 'PRO']
const MINUTE = 60_000

export const RAILWAY_SAYS = {
  cost: 'The server costs about $5 a month at Railway. You sign in and pick the plan yourself. Set it up now? [y/N] ',
  tool: 'Getting Railway’s setup tool…',
  signIn: 'Sign in at Railway in your browser. Talos goes on by itself.',
  plan: 'Pick the Hobby plan at Railway in your browser, about $5 a month. Talos goes on by itself.',
  make: 'Making your server at Railway…',
  start: 'Your server is starting. This takes a minute or two…',
  slow: 'This takes longer than usual. Talos keeps waiting…',
  noTool: 'Railway’s setup tool could not be installed. Check your internet, then try again.',
  noSignIn: 'You are not signed in at Railway yet. Try again, and finish the sign-in in your browser.',
  noPlan: 'Railway has no paid plan for you yet. Pick the Hobby plan at Railway, then try again.',
  notUp:
    'Your server at Railway doesn’t answer yet. Wait a few minutes, then try again. Talos goes on with the same server.',
  failed: 'Your server at Railway didn’t start. Try again in a few minutes. Talos goes on with the same server.',
  down: 'Railway doesn’t answer. Check your internet, then try again in a few minutes.',
  noUpdates:
    'Railway did not switch on automatic updates. In Railway: your server, Settings, Source, Configure Auto Updates.',
  workspaces: (names: string[]) =>
    `Your Railway account has more than one paid workspace (${names.join(', ')}), and Talos doesn’t choose who pays. It can’t set the server up by itself with this account.`,
} as const

type Ran = { code: number | null; out: string; err: string }
export type RailwayDeps = {
  /** Runs a program of the tool's home: the installer, the tool itself, or macOS's `open`. */
  run?: (argv: string[], o: { home: string; input?: string; ms: number }) => Promise<Ran>
  fetch?: typeof fetch
}

/** What this Mac already made at Railway. */
type Made = { project?: string; service?: string }
type Workspace = { id: string; name: string; plan?: string }

/** A sentence for the person. */
class Say extends Error {}

const pathOf = (home: string) => `${join(home, 'bin')}:/usr/bin:/bin:/usr/sbin:/sbin`

/** Nothing of this process's surroundings goes along: a Railway token in them would take the place of the person's sign-in. */
const runTool: NonNullable<RailwayDeps['run']> = (argv, { home, input, ms }) =>
  new Promise((done) => {
    const [exe = '', ...args] = argv
    if (!mayRun(exe)) throw new Error('a test may not run this program')
    const env = { HOME: home, PATH: pathOf(home), LANG: 'en_US.UTF-8', DO_NOT_TRACK: '1', RAILWAY_NO_AUTO_UPDATE: '1' }
    const p = spawn(exe, args, { cwd: home, env, timeout: ms, stdio: ['pipe', 'pipe', 'pipe'] })
    const said = { out: '', err: '' }
    p.stdout.on('data', (d) => (said.out += d))
    p.stderr.on('data', (d) => (said.err += d))
    p.on('error', () => done({ code: null, ...said }))
    p.on('close', (code) => done({ code, ...said }))
    p.stdin.on('error', () => {}) // a tool that ends before it reads
    p.stdin.end(input ?? '')
  })

/** The tool's `--json` answer; lines before it are its own talk. */
function answer(r: Ran): Record<string, unknown> {
  try {
    return JSON.parse(r.out.slice(r.out.indexOf('{'))) as Record<string, unknown>
  } catch {
    throw new Say(RAILWAY_SAYS.down)
  }
}

/** `service list --json` is a list, not an object. */
function services(r: Ran): { id?: string; name?: string }[] {
  try {
    return JSON.parse(r.out.slice(r.out.indexOf('['))) as { id?: string; name?: string }[]
  } catch {
    throw new Say(RAILWAY_SAYS.down)
  }
}

const GONE = /not found|is deleted/i

/** What Railway's tool complained about, in a sentence. */
export function railwayWhy(r: Ran, secret?: string): string {
  const text = `${r.err}\n${r.out}`
  if (/unauthori[sz]ed|railway login|not signed in/i.test(text)) return RAILWAY_SAYS.noSignIn
  if (/\b(plan|trial|upgrade|billing|payment|credit|subscribe)\b/i.test(text)) return RAILWAY_SAYS.noPlan
  if (r.code === null || /failed to fetch|error sending request|timed? ?out|dns|connection/i.test(text))
    return RAILWAY_SAYS.down
  return `Railway said no: ${plainLine(r.err.trim() || r.out.trim() || 'it gave no reason', secret)}`
}

export async function cmdOwnServerRailway(
  dir: string,
  args: string[],
  io: CliIO,
  d: RailwayDeps,
  joinCode: () => string,
): Promise<number> {
  let o: { agreed?: boolean; workspace?: string }
  try {
    o = parseArgs({ args, options: { agreed: { type: 'boolean' }, workspace: { type: 'string' } } }).values
  } catch {
    io.err('usage: talos-app own-server railway [--agreed] [--workspace <name>]')
    return 2
  }
  if (!o.agreed && !/^\s*y(es)?\s*$/i.test(await io.prompt(RAILWAY_SAYS.cost))) return 1
  try {
    io.out(await setUp(join(dir, 'railway'), io, d, joinCode(), o.workspace))
    return 0
  } catch (e) {
    if (!(e instanceof Say)) throw e
    io.err(e.message)
    return 1
  }
}

async function setUp(home: string, io: CliIO, d: RailwayDeps, code: string, wanted?: string): Promise<string> {
  ensureDir(home)
  const run = d.run ?? runTool
  const get = d.fetch ?? networkFetch
  const bin = join(home, 'bin', 'railway')
  const tool = (a: string[], input?: string, ms = 2 * MINUTE) =>
    run([bin, ...a], { home, ms, ...(input !== undefined ? { input } : {}) })
  const must = async (a: string[], input?: string) => {
    const r = await tool(a, input)
    if (r.code !== 0) throw new Say(railwayWhy(r, code))
    return r
  }

  if (!existsSync(bin)) {
    io.out(RAILWAY_SAYS.tool)
    const script = join(home, 'install.sh')
    try {
      const res = await get(INSTALLER, { redirect: 'error', signal: timeLimit(MINUTE) })
      const text = res.ok ? await res.text() : ''
      if (!text.startsWith('#!')) throw new Error('no installer')
      writeFileSync(script, text, { mode: 0o600 })
    } catch {
      throw new Say(RAILWAY_SAYS.noTool)
    }
    const r = await run(['/bin/bash', script, '--yes', '--bin-dir', join(home, 'bin')], { home, ms: 5 * MINUTE })
    if (r.code !== 0 || !existsSync(bin)) throw new Say(RAILWAY_SAYS.noTool)
  }

  if ((await tool(['whoami', '--json'])).code !== 0) {
    io.out(RAILWAY_SAYS.signIn)
    // the tool opens the browser, and gives up by itself after five minutes
    await tool(['login'], undefined, 6 * MINUTE)
    const again = await tool(['whoami', '--json'])
    if (again.code !== 0) throw new Say(railwayWhy(again))
  }

  const madePath = join(home, 'made.json')
  let made: Made = {}
  try {
    made = JSON.parse(readFileSync(madePath, 'utf8')) as Made
  } catch {
    // nothing made yet
  }
  const keep = (m: Made) => {
    made = m
    writeJsonAtomic(madePath, m, 0o600)
  }
  if (made.project) {
    const service = made.service ? ['--service', made.service] : []
    const r = await tool(['link', '--project', made.project, '--environment', 'production', ...service, '--json'])
    if (r.code !== 0 && !GONE.test(r.err)) throw new Say(railwayWhy(r))
    if (r.code !== 0) keep({}) // the person deleted it at Railway
  }

  if (!made.project) {
    const workspace = await paidWorkspace(tool, () => run(['/usr/bin/open', PLANS], { home, ms: MINUTE }), io, wanted)
    io.out(RAILWAY_SAYS.make)
    const init = (name: string) => tool(['init', '--name', name, '--workspace', workspace, '--json'])
    let r = await init('talos')
    if (r.code !== 0 && /already|taken|exists/i.test(r.err)) r = await init(`talos-${randomBytes(2).toString('hex')}`)
    if (r.code !== 0) throw new Say(railwayWhy(r))
    keep({ project: String(answer(r).id) })
  } else io.out(RAILWAY_SAYS.make)
  // empty at first: it starts once, with its disk and its address, without which it refuses to run
  if (!made.service) {
    // a run cut short may have made it without hearing so: the project is ours, and so is the service of that name in it
    const there = services(await must(['service', 'list', '--json'])).find((s) => s.name === 'talos')
    const service = there ?? answer(await must(['add', '--service', 'talos', '--json']))
    keep({ ...made, service: String(service.id) })
  }
  const id = made.service as string
  const disks = answer(await must(['volume', '--service', id, 'list', '--json'])).volumes
  if (!Array.isArray(disks) || !disks.some((v) => v?.mountPath === '/data'))
    await must(['volume', '--service', id, 'add', '--mount-path', '/data', '--json'])
  const named = answer(await must(['domain', '--service', id, '--port', '8080', '--json']))
  const address = String(named.domain ?? (Array.isArray(named.domains) ? named.domains[0] : ''))
  if (!/^https:\/\/[a-z0-9.-]+$/.test(address)) throw new Say(RAILWAY_SAYS.down)
  const settings = {
    source: {
      image: IMAGE,
      // any kind but "disabled" follows a tag like :stable; at any hour, each day
      autoUpdates: {
        type: 'minor',
        schedule: [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, startHour: 0, endHour: 24 })),
      },
    },
    variables: { PORT: { value: '8080' }, JOIN_CODE: { value: code } },
    deploy: {
      healthcheckPath: '/healthz',
      restartPolicyType: 'ON_FAILURE',
      restartPolicyMaxRetries: 10,
      sleepApplication: false,
    },
  }
  await must(['environment', 'edit', '--json'], JSON.stringify({ services: { [id]: settings } }))

  io.out(RAILWAY_SAYS.start)
  const from = io.now()
  let nextCheck = from + 15_000
  let retried = false
  let failedId: string | undefined
  let slow = false
  while (!(await healthy(address, get))) {
    const now = io.now()
    if (now - from > 10 * MINUTE) throw new Say(RAILWAY_SAYS.notUp)
    if (now >= nextCheck) {
      nextCheck = now + 15_000
      const latest = latestDeployment(await tool(['deployment', 'list', '--service', id, '--json'], undefined, 15_000))
      const failed = latest?.status === 'FAILED' || latest?.status === 'CRASHED'
      if (retried) {
        // The previous failure can still be first until the new start appears.
        if (failed && (!failedId || latest.id !== failedId)) throw new Say(RAILWAY_SAYS.failed)
      } else if (failed || (latest === null && now - from >= MINUTE)) {
        retried = true
        failedId = latest?.id
        await tool(['redeploy', '--service', id, '--from-source', '--yes', '--json'])
      }
    }
    if (!slow && now - from > 3 * MINUTE) {
      slow = true
      io.out(RAILWAY_SAYS.slow)
    }
    await io.sleep(5000)
  }
  const now = await tool(['environment', 'config', '--json'])
  const kind = now.code === 0 ? updatesOf(answer(now), id) : undefined
  if (!kind || kind === 'disabled') io.err(RAILWAY_SAYS.noUpdates)
  await tool(['logout'])
  for (const n of ['.railway', 'bin', 'install.sh']) rmSync(join(home, n), { recursive: true, force: true })
  return address
}

/** An empty list means nothing started yet. An unreadable answer tells us nothing. */
function latestDeployment(r: Ran): { id?: string; status?: string } | null | undefined {
  if (r.code !== 0) return
  try {
    const list = JSON.parse(r.out)
    if (Array.isArray(list)) return list.length ? (list[0] ?? undefined) : null
  } catch {
    return
  }
}

const updatesOf = (config: Record<string, unknown>, id: string): string | undefined =>
  (config.services as Record<string, { source?: { autoUpdates?: { type?: string } } }> | undefined)?.[id]?.source
    ?.autoUpdates?.type

async function healthy(address: string, get: typeof fetch): Promise<boolean> {
  try {
    const res = await get(`${address}/healthz`, { redirect: 'error', signal: timeLimit(8000) })
    return res.ok && ((await res.json()) as { ok?: unknown }).ok === true
  } catch {
    return false
  }
}

/** The workspace that pays. Waits while there is none with a plan: on Railway's free plan the server would sleep or stop. */
async function paidWorkspace(
  tool: (a: string[]) => Promise<Ran>,
  openPlans: () => Promise<unknown>,
  io: CliIO,
  wanted?: string,
): Promise<string> {
  const from = io.now()
  for (let asked = false; ; await io.sleep(5000)) {
    const r = await tool(['api', 'query { me { workspaces { id name plan } } }', '--compact'])
    if (r.code !== 0) throw new Say(railwayWhy(r))
    const all = (answer(r).data as { me?: { workspaces?: Workspace[] } } | undefined)?.me?.workspaces ?? []
    const paid = all.filter((w) => PAID.includes(w.plan ?? '') && (!wanted || [w.id, w.name].includes(wanted)))
    if (paid.length > 1) throw new Say(RAILWAY_SAYS.workspaces(paid.map((w) => plainLine(w.name))))
    if (paid[0]) return paid[0].id
    if (io.now() - from > 15 * MINUTE) throw new Say(RAILWAY_SAYS.noPlan)
    if (!asked) {
      asked = true
      io.out(RAILWAY_SAYS.plan)
      await openPlans()
    }
  }
}
