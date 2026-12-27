// Settings, Other agents: the program is fetched from a server on this Mac and refused when it is not the one named in the code; a sign-in
// that is left leaves nobody signed in; and only a frame the owner's own device signed reaches it. The Codex program is a stand-in
// (fake-app-server.ts); no page is opened and nothing leaves this Mac.
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agentSignInProven, bridgeKeyFingerprintFromB64, generateBridgeKey, newUlid } from '@talos-app/protocol'
import { fakeProgram, mkFrame, ownProgram, t } from '@talos-app/testkit'
import { signedIn } from '../../src/chatgpt/account.ts'
import { check } from '../../src/chatgpt/driver.ts'
import { keysArgs } from '../../src/chatgpt/fence.ts'
import type { CodexRelease } from '../../src/chatgpt/program.ts'
import type { KeyMaterial } from '../../src/keys.ts'
import { AgentSignIn } from '../../src/other-agents/signin.ts'
import { expectAnswer, type Harness, startHarness, tempHome, waitFor } from '../helpers.ts'
import type { Play } from './fake-app-server.ts'

let home = ''
let bin = ''
let h: Harness | undefined
let server: ReturnType<typeof Bun.serve> | undefined
const logged: string[] = []
const opened: string[] = []
const note = (m: string, f?: unknown) => void logged.push(JSON.stringify([m, f]))
beforeEach(() => {
  home = realpathSync(tempHome())
  bin = join(home, 'bin')
  mkdirSync(bin)
  logged.length = opened.length = 0
})
afterEach(async () => {
  await h?.stop()
  await server?.stop(true)
  h = server = undefined
})

/** The stand-in for the Codex program, at `path`. */
function fakeCodex(path: string, more: Partial<Play> = {}, program = fakeProgram): void {
  writeFileSync(join(bin, 'play.json'), JSON.stringify({ version: '0.179.0', signedIn: false, turn: 'words', ...more }))
  const fake = join(import.meta.dir, 'fake-app-server.ts')
  program(path, `#!/bin/bash\nexec -a "$0" '${process.execPath}' '${fake}' '${bin}' "$@"\n`)
}
let key: KeyMaterial | undefined
const make = (release?: CodexRelease) =>
  new AgentSignIn({
    ...{ home, release, now: Date.now, log: { info: note, warn: note } as never },
    env: () => ({ HOME: home, PATH: `${bin}:/usr/bin:/bin` }),
    openPage: async (url) => opened.push(url) > 0,
    key: () => key,
  })
const ask = (s: AgentSignIn, op: 'status' | 'start' | 'cancel' | 'signout') =>
  s.request({ request_id: 'r1', agent: 'chatgpt', op })
async function until(s: AgentSignIn, phase: string) {
  let now = await ask(s, 'status')
  for (const end = Date.now() + t(10_000); now.phase !== phase && Date.now() < end; now = await ask(s, 'status'))
    await Bun.sleep(20)
  expect(now.phase).toBe(phase)
  return now
}

/** OpenAI's package in small, on a server of our own. */
function packed(): CodexRelease {
  const target = 'aarch64-apple-darwin'
  const at = join(home, 'package', 'vendor', target)
  for (const d of ['bin', 'codex-path']) mkdirSync(join(at, d), { recursive: true })
  for (const p of ['bin/codex', 'bin/codex-code-mode-host', 'codex-path/rg']) fakeCodex(join(at, p), {}, ownProgram)
  writeFileSync(join(at, 'codex-package.json'), JSON.stringify({ version: '0.179.0', target, entrypoint: 'bin/codex' }))
  const tar = Bun.spawnSync(['/usr/bin/tar', '-czf', '-', '-C', home, 'package']).stdout
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(new Uint8Array(tar)) })
  const sha512 = createHash('sha512').update(tar).digest('base64')
  return { version: '0.179.0', target, url: `http://127.0.0.1:${server.port}/codex.tgz`, sha512, bytes: tar.length }
}

it('a program that is not the one named in the code is thrown away; the right one is used, and the person’s own never touched', async () => {
  const release = packed()
  const programs = join(home, 'secrets', 'chatgpt-program')
  const wrong = make({ ...release, sha512: 'x' })
  await ask(wrong, 'start')
  expect((await until(wrong, 'failed')).message).toContain('not what Talos expected')
  expect(readdirSync(programs)).toEqual([])
  expect(signedIn(home)).toBe('out')
  const right = make(release)
  await ask(right, 'start')
  await until(right, 'in')
  expect(readdirSync(programs)).toEqual(['0.179.0'])
  expect(readdirSync(bin)).toEqual(expect.not.arrayContaining(['codex']))
  const { command, closed } = await check({ HOME: home, PATH: '/usr/bin:/bin' }, home, release)
  const thread = Bun.spawn([command, 'app-server', ...keysArgs(home, closed)], { stdin: 'pipe', stdout: 'ignore' })
  await ask(right, 'signout')
  expect(thread.signalCode).toBe('SIGTERM') // a thread's program knows the sign-in: it ends before that is gone
  expect([signedIn(home), (await ask(right, 'status')).phase]).toEqual(['out', 'out'])
  expect(existsSync(programs)).toBe(false)
})

it('a sign-in that is left leaves nobody signed in, and its code is in no log', async () => {
  fakeCodex(join(bin, 'codex'), { loginWaits: true })
  key = await generateBridgeKey()
  const s = make()
  const here = () => s.request({ request_id: 'r1', agent: 'chatgpt', op: 'start', here: true })
  await here()
  await until(s, 'browser')
  await here() // the page was closed: the same one again
  expect(opened).toEqual(Array(2).fill('https://auth.openai.com/oauth/authorize?state=s'))
  await ask(s, 'start') // with a code instead
  await ask(s, 'start') // two taps are one sign-in
  const shown = await until(s, 'code')
  expect(shown).toMatchObject({ code: 'ABCD-1234', url: 'https://auth.openai.com/codex/device' })
  // signed with this Mac's key, for this request alone
  const fp = bridgeKeyFingerprintFromB64(key.publicKeyB64)
  expect(await agentSignInProven({ ...shown, request_id: 'r1' }, fp)).toBe(true)
  expect(await agentSignInProven({ ...shown, request_id: 'r2' }, fp)).toBe(false)
  expect(await ask(s, 'cancel')).toEqual({ agent: 'chatgpt', phase: 'out' })
  expect(signedIn(home)).toBe('out')
  const heard = readFileSync(join(bin, 'heard.jsonl'), 'utf8')
  expect(heard.match(/account\/login\/start/g)?.length).toBe(2)
  expect(heard).toContain('account/login/cancel')
  expect(logged.join()).not.toMatch(/ABCD|openai\.com/)
})

const onMac = it.skipIf(process.platform !== 'darwin') // skip: the bridge offers other agents only on a Mac (inbound-reads.ts)
onMac('only what the owner’s own device signed starts a sign-in', async () => {
  fakeCodex(join(bin, 'codex'), { loginWaits: true })
  h = await startHarness({ bridge: { agentSignIn: { env: () => ({ HOME: home, PATH: `${bin}:/usr/bin:/bin` }) } } })
  const signed = (op: string) =>
    h?.app.sign({ ...mkFrame('agent.signin'), request_id: newUlid(), agent: 'chatgpt', op }) as Promise<never>
  const look = await signed('status')
  h.app.send({ ...(look as object), op: 'start' } as never) // changed on its way
  const asked = await signed('status')
  h.app.send(asked)
  expect(await expectAnswer(h.app, 'agent.signin_result', asked)).toMatchObject({ phase: 'out' })
  const heard = () => (existsSync(join(bin, 'heard.jsonl')) ? readFileSync(join(bin, 'heard.jsonl'), 'utf8') : '')
  expect(heard()).not.toContain('account/login/start')
  const start = await signed('start')
  h.app.send(start)
  await expectAnswer(h.app, 'agent.signin_result', start)
  await waitFor(() => heard().includes('account/login/start'), 10_000, 'the sign-in')
  h.app.send(start) // caught and sent once more
  await expect(expectAnswer(h.app, 'error', start)).rejects.toThrow('already used')
  expect(heard().match(/account\/login\/start/g)?.length).toBe(1)
})
