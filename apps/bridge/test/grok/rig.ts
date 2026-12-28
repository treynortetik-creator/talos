// One thread of Grok's on its real driver, with a stand-in for xAI's program (fake-grok.ts) in Talos's own folder for it, in a made-up home.
import { afterAll, beforeAll, beforeEach } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { grok } from '../../src/grok/driver.ts'
import { RELEASE, trust } from '../../src/grok/program.ts'
import { tempHome } from '../helpers.ts'
import { type Heard, type Play, SERVICE } from './fake-grok.ts'

export let built = ''
export let home = ''
export let own = ''
export let work = ''
export const place = () => join(home, 'secrets', 'grok-program', RELEASE?.version ?? '')
/** Where the last test had the two programs. A Mac checks each new program for seconds, one at a time, and holds up every other test
 * meanwhile: so there is one real copy of each, started once here, which moves along to the next test's home. */
let last = ''
function fresh(): string {
  const dir = join(realpathSync(tempHome()), 'programs')
  const node = join(dir, 'runtime', SERVICE, 'node', 'bin')
  mkdirSync(node, { recursive: true })
  for (const to of [join(dir, 'grok'), join(node, 'node')]) {
    Bun.spawnSync(['/bin/cp', '-c', built, to])
    Bun.spawnSync([to, '--version'])
  }
  writeFileSync(join(dir, '.talos-checked'), RELEASE?.sha256 ?? '')
  return dir
}
export function setUp(): void {
  const signed = trust.signed
  beforeAll(() => {
    built = join(realpathSync(tempHome()), 'grok')
    const make = ['build', '--compile', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig']
    const from = join(import.meta.dir, 'fake-grok.ts')
    Bun.spawnSync([process.execPath, ...make, from, '--outfile', built], { cwd: dirname(built) })
    trust.signed = async () => true
  })
  afterAll(() => {
    trust.signed = signed
  })
  beforeEach(() => {
    ;[home, work] = [realpathSync(tempHome()), realpathSync(tempHome())]
    own = join(home, 'secrets', 'grok')
    for (const d of [own, dirname(place())]) mkdirSync(d, { recursive: true })
    renameSync(existsSync(last) ? last : fresh(), place())
    last = place()
    writeFileSync(join(home, 'bridge.env'), 'TALOS_APP_TRY_AGENTS=grok\n')
    writeFileSync(join(own, 'auth.json'), '{}')
  })
}
export const heard = (): Heard[] =>
  existsSync(join(own, 'heard.jsonl'))
    ? readFileSync(join(own, 'heard.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : []
export const env = () => ({ HOME: home, PATH: '/usr/bin:/bin', XAI_API_KEY: 'fake' })

/** One turn for each text. Gives the results, the cards and the last words. */
export async function turns(play: Play, texts: string[], yes = (_: string) => true, savedId: string | null = null) {
  writeFileSync(join(own, 'play.json'), JSON.stringify(play))
  const cards: string[] = []
  const said: string[] = []
  const results: Record<string, unknown>[] = []
  let next = Promise.withResolvers<void>()
  const q = grok.start({
    ...(await grok.check(env(), home)),
    ...{ folder: work, savedId, model: () => 'inherit', instructions: '', tell: () => {}, plan: () => {} },
    talosTools: { command: '/usr/bin/true', args: [], env: { TALOS_APP_WORKER_THREAD: 'trip' } },
    prompt: (async function* () {
      for (const text of texts) {
        yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }
        await next.promise
        next = Promise.withResolvers()
      }
    })() as never,
    onChild: (o) => spawn(o.command, o.args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'ignore'] }) as never,
    jobs: () => ({ keep: async () => {}, look: () => {}, end: async () => true }),
    say: (text) => said.push(text),
    asks: {
      canUseTool: async (_: string, input: { command: string }) => {
        cards.push(input.command)
        return yes(input.command) ? { behavior: 'allow' } : { behavior: 'deny', message: 'no' }
      },
    } as never,
  })
  try {
    for await (const m of q as AsyncIterable<Record<string, unknown>>) {
      if (m.type === 'result' && results.push(m) === texts.length) break
      if (m.type === 'result') next.resolve()
    }
    return { cards, said, results, ready: await q.initializationResult() }
  } finally {
    q.close()
  }
}
