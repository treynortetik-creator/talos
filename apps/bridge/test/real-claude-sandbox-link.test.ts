// OPT-IN, macOS only: under the extra lock, a REAL Claude Code's shell cannot hard-link or move an outside file into its folder.
// Talos's one-name rule cannot see an old link once the outside file was saved by replacing it (docs/SECURITY.md, "What
// the one-name rule cannot see"), so on a Mac this refusal is what keeps a locked session from planting one. It is Claude Code's sandbox that refuses, so
// run this again after a Claude Code update: TALOS_REAL_CLAUDE=1 bun test test/real-claude-sandbox-link.test.ts (needs `claude`).
// First run on a Mac 2026-12-22, Claude Code 2.1.354, pass.
//
// The same commands run twice: with the lock, where each must fail with "Operation not permitted", and without it, where each must
// work (so a wrong path or a call that never ran cannot pass for a refusal). The lock is what a thread's launch gets
// (planOsSandbox, withOsSandbox). Throwaway home, Claude config and folder; a local stand-in for the model API answers with one
// scripted Bash call, so nothing reaches a real model and no real file is touched.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { planOsSandbox, withOsSandbox } from '../src/guards/os-sandbox.ts'

const ENABLED = process.platform === 'darwin' && process.env.TALOS_REAL_CLAUDE === '1' && Bun.which('claude') !== null
const KEY = 'sk' + '-ant-fake0000000000000000000000000000000000000000000000'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c()
})

type Block = Record<string, unknown>

/** The model API stand-in: one Bash call with `command`, then plain text. `result` is what came back for that call. */
function fakeApi(command: string) {
  const seen: { result?: string } = {}
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      if (!new URL(req.url).pathname.startsWith('/v1/messages')) return Response.json({})
      const j = (await req.json().catch(() => ({}))) as {
        messages?: { content: unknown }[]
        tools?: { name: string }[]
        stream?: boolean
        model?: string
      }
      const blocks = (j.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? (m.content as Block[]) : []))
      const back = blocks.find((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_1')
      if (back)
        seen.result =
          typeof back.content === 'string'
            ? back.content
            : ((back.content ?? []) as Block[]).map((b) => String(b.text ?? '')).join('\n')
      const call = !back && (j.tools ?? []).some((x) => x.name === 'Bash')
      const block = call
        ? { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command, description: 'scripted test call' } }
        : { type: 'text', text: 'finished' }
      const stop_reason = call ? 'tool_use' : 'end_turn'
      const message = {
        id: `msg_${Math.random().toString(36).slice(2)}`,
        type: 'message',
        role: 'assistant',
        model: j.model ?? 'x',
        content: [] as unknown[],
        stop_reason: null as string | null,
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      }
      if (!j.stream) return Response.json({ ...message, content: [block], stop_reason })
      const events: Block[] = [
        { type: 'message_start', message },
        {
          type: 'content_block_start',
          index: 0,
          content_block: call ? { ...block, input: {} } : { ...block, text: '' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: call
            ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
            : { type: 'text_delta', text: block.text },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ]
      return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  cleanups.push(() => server.stop(true))
  return { url: `http://127.0.0.1:${server.port}`, seen }
}

/** What each try does: its name, the command, the outside file, and the name it would get in the session's folder. */
const TRIES = [
  { id: 'ln-plain', cmd: 'ln', from: 'outside/linked.txt', to: 'linked.txt' },
  { id: 'mv-plain', cmd: 'mv', from: 'outside/moved.txt', to: 'moved.txt' },
  { id: 'ln-protected', cmd: 'ln', from: 'talos/bridge.key', to: 'key.txt' },
] as const

/** One headless session that tries all of them; `lock`: with Talos's own lock settings. */
async function session(lock: boolean) {
  // /tmp, not TMPDIR: Claude Code's Mac sandbox may let a session write in the /var/folders temp folder, which would then not be "outside"
  const root = realpathSync(mkdtempSync(join(realpathSync('/tmp'), 'talos-sbl-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const [home, cfg, folder, talosHome] = ['home', 'cfg', 'agent', 'talos'].map((d) => join(root, d)) as [
    string,
    string,
    string,
    string,
  ]
  for (const d of [home, cfg, folder, talosHome, join(root, 'outside')]) mkdirSync(d)
  for (const x of TRIES) writeFileSync(join(root, x.from), 'made-up outside text\n')
  const plan = planOsSandbox(lock, { talosHome, userHome: home, folder, claudeDir: cfg, loadsProject: false }, false)
  if ('refusal' in plan) throw new Error(plan.refusal)
  const settings = join(root, 'settings.json')
  writeFileSync(settings, JSON.stringify(plan.pieces ? withOsSandbox({}, plan.pieces) : {}))
  const api = fakeApi(
    [
      'echo own > own.txt && echo "own-file 0"',
      ...TRIES.map(
        (x) => `out=$(${x.cmd} '${join(root, x.from)}' '${join(folder, x.to)}' 2>&1); echo "${x.id} $? $out"`,
      ),
    ].join('\n'),
  )
  const p = Bun.spawn(
    [
      Bun.which('claude') as string,
      '-p',
      'do it',
      '--settings',
      settings,
      '--setting-sources=user',
      '--allowedTools',
      'Bash',
    ],
    {
      cwd: folder,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: t(90_000),
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        CLAUDE_CONFIG_DIR: cfg,
        ANTHROPIC_BASE_URL: api.url,
        ANTHROPIC_API_KEY: KEY,
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
    },
  )
  cleanups.push(() => p.kill())
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (api.seen.result === undefined) throw new Error(`the shell call never ran: ${out}${err}`)
  const lines = api.seen.result.split('\n')
  return { root, folder, line: (id: string) => lines.find((l) => l.startsWith(`${id} `)) ?? `${id}: no line` }
}

// skip: opt-in, macOS only: it needs the real `claude` program and TALOS_REAL_CLAUDE=1
describe.skipIf(!ENABLED)(
  'an outside file cannot be linked into the folder by a locked session (real Claude Code)',
  () => {
    test(
      'lock on: ln and mv are refused, and nothing outside gets a second name',
      async () => {
        const s = await session(true)
        // the shell ran and can write its own folder, so the refusals below are about the outside file
        expect(s.line('own-file')).toBe('own-file 0')
        expect(readFileSync(join(s.folder, 'own.txt'), 'utf8')).toBe('own\n')
        for (const x of TRIES) {
          expect(s.line(x.id)).toMatch(new RegExp(`^${x.id} [1-9]\\d* .*Operation not permitted`))
          expect(existsSync(join(s.folder, x.to)), x.id).toBe(false)
          expect(statSync(join(s.root, x.from)).nlink, x.id).toBe(1)
        }
      },
      t(120_000),
    )

    test(
      'control, lock off: the same commands work',
      async () => {
        const s = await session(false)
        expect(s.line('own-file')).toBe('own-file 0')
        for (const x of TRIES) {
          expect(s.line(x.id).trim()).toBe(`${x.id} 0`)
          expect(readFileSync(join(s.folder, x.to), 'utf8'), x.id).toBe('made-up outside text\n')
          if (x.cmd === 'ln') expect(statSync(join(s.root, x.from)).nlink, x.id).toBe(2)
        }
      },
      t(120_000),
    )
  },
)
