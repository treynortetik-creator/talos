// e2e/sandbox/fake-sdk-claude.ts: the `claude` stand-in for a sandbox or VM with no Claude account, driven here by the real SDK.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { bridgeChildEnv, t } from '@talos-app/testkit'
import { z } from 'zod'
import { openHistory } from '../src/history-store.ts'
import { claimMainInbound, queueMainInbound } from '../src/main-inbound.ts'
import { MAIN_POINTER } from '../src/main-wake.ts'

const SANDBOX = join(import.meta.dir, '../../../e2e/sandbox')
let dir = ''
let bin = ''
const sdkVersionWas = process.env.CLAUDE_AGENT_SDK_VERSION // the SDK sets it when it starts a query
afterEach(() => {
  if (sdkVersionWas === undefined) delete process.env.CLAUDE_AGENT_SDK_VERSION
  else process.env.CLAUDE_AGENT_SDK_VERSION = sdkVersionWas
})
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sdk-standin-'))
  bin = join(dir, 'bin')
  mkdirSync(bin)
  // the install recipe: both files in one folder, the launcher named `claude`
  copyFileSync(join(SANDBOX, 'fake-sdk-claude.sh'), join(bin, 'claude'))
  copyFileSync(join(SANDBOX, 'fake-sdk-claude.ts'), join(bin, 'fake-sdk-claude.ts'))
  Bun.spawnSync(['chmod', '755', join(bin, 'claude')])
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const path = () => `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`

test(
  'ready --json with the stand-in first on PATH: signed in on a Max plan, claude.ai, no problem',
  async () => {
    const argv = [process.execPath, join(import.meta.dir, '../src/cli.ts'), 'ready', '--json']
    // the env of a bridge child is made in one place (the testkit); a bare base keeps this machine's claude and settings out
    const child = bridgeChildEnv(
      argv,
      { HOME: dir, TALOS_APP_HOME: dir, PATH: path(), TALOS_SANDBOX_ROOT: dir, TALOS_TEST_ROOT: dir },
      {},
    )
    const proc = Bun.spawn(argv, {
      cwd: dir,
      env: child.env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    expect(code, err).toBe(0)
    const ready = JSON.parse(out)
    expect(ready.claude).toMatchObject({ found: true, tooOld: false })
    expect(ready.account).toEqual({
      signedIn: true,
      planLabel: 'Claude Max Subscription',
      tokenSource: 'claude.ai',
      apiProvider: 'firstParty',
      apiKeySource: 'none',
      problem: null,
    })
  },
  t(30_000),
)

test('the stand-in refuses to run without TALOS_SANDBOX_ROOT', () => {
  const r = Bun.spawnSync([join(bin, 'claude'), '--version'], { env: { PATH: path() } })
  expect(r.exitCode).toBe(2)
  expect(r.stderr.toString()).toContain('TALOS_SANDBOX_ROOT')
})

test('answers auth status and agents like a signed-in Claude', () => {
  const env = { PATH: path(), TALOS_SANDBOX_ROOT: dir }
  const auth = Bun.spawnSync([join(bin, 'claude'), 'auth', 'status', '--json'], { env })
  expect(JSON.parse(auth.stdout.toString())).toMatchObject({ loggedIn: true })
  expect(JSON.parse(Bun.spawnSync([join(bin, 'claude'), 'agents', '--json'], { env }).stdout.toString())).toEqual([])
})

test(
  'SDK Main on the stand-in: an owner message is read with read_inbound and answered through reply as `ack: <text>`',
  async () => {
    const history = openHistory(join(dir, 'history.sqlite'))
    const replies: Array<{ thread_id: string; text: string }> = []
    const acks: Array<string | undefined> = []
    // the talos-app server as Main gets it: the real inbox behind read_inbound, a recorder behind reply
    const instance = new McpServer({ name: 'talos-app', version: '1' })
    instance.registerTool('read_inbound', { inputSchema: { ack_batch: z.string().optional() } }, async (args) => {
      acks.push(args.ack_batch)
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(claimMainInbound(history.db, args.ack_batch)) }],
      }
    })
    instance.registerTool('reply', { inputSchema: { thread_id: z.string(), text: z.string() } }, async (args) => {
      replies.push({ thread_id: args.thread_id, text: args.text })
      return { content: [{ type: 'text' as const, text: 'sent' }] }
    })
    queueMainInbound(history.db, dir, {
      content: 'what time is it',
      meta: { thread_id: 'general', message_id: 'm1', kind: 'text', trust: 'owner' },
    })
    const prompt = (async function* () {
      yield {
        type: 'user' as const,
        message: { role: 'user' as const, content: MAIN_POINTER },
        parent_tool_use_id: null,
      }
      await new Promise(() => {}) // the stream stays open until the test closes the query
    })()
    const seen: SDKMessage[] = []
    const q = query({
      prompt: prompt as never,
      options: {
        pathToClaudeCodeExecutable: join(bin, 'claude'),
        cwd: dir,
        env: { PATH: path(), TALOS_SANDBOX_ROOT: dir, HOME: dir },
        mcpServers: { 'talos-app': { type: 'sdk', name: 'talos-app', instance } },
        persistSession: false,
      },
    })
    try {
      const init = await q.initializationResult()
      expect(init.account).toMatchObject({
        subscriptionType: 'Claude Max',
        tokenSource: 'claude.ai',
        apiProvider: 'firstParty',
      })
      for await (const m of q) {
        seen.push(m)
        if (m.type === 'result') break
      }
      expect(replies).toEqual([{ thread_id: 'general', text: 'ack: what time is it' }])
      // the batch was acknowledged, and nothing is left in the inbox
      expect(acks[0]).toBeUndefined()
      expect(acks.at(-1)).toBeTruthy()
      expect(claimMainInbound(history.db, acks.at(-1)).messages).toEqual([])
      expect(seen.at(-1)).toMatchObject({ type: 'result', subtype: 'success', is_error: false })
      expect(readFileSync(join(dir, 'fake-sdk-claude.log'), 'utf8')).toContain('"event":"reply"')
    } finally {
      q.close()
      history.close()
    }
  },
  t(30_000),
)
