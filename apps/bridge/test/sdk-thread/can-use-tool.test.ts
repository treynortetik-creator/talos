// can-use-tool.ts on its own: the shadowed-warning wrapper (the SDK's one noisy warning is dropped, others pass, the emitter is put
// back), the card's warnings on what the CLI suggested, and that an answer allows exactly those suggestions.
import { describe, expect, it } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createToolAsks, type ToolAsk, type ToolAskContext, warningsFor } from '../../src/sdk-thread/can-use-tool.ts'
import { tempHome } from '../helpers.ts'

const CTX: ToolAskContext = {
  cwd: () => '/Users/alex/proj',
  userHome: '/Users/alex',
  talosHome: '/Users/alex/.talos-app',
}
const rule = (toolName: string, ruleContent?: string) =>
  ({
    type: 'addRules',
    rules: [{ toolName, ...(ruleContent === undefined ? {} : { ruleContent }) }],
    behavior: 'allow',
    destination: 'localSettings',
  }) as never
const dirs = (...directories: string[]) =>
  ({ type: 'addDirectories', directories, destination: 'localSettings' }) as never

describe('warningsFor: notes for the card, nothing refused', () => {
  it('flags a folder or a rule that reaches the Claude settings or the SSH keys, in every way of writing the path', () => {
    const dir =
      'A folder this adds reaches your keys, settings or Talos data (~/.claude, ~/.ssh, ~/.config, the Talos home).'
    const rl =
      'A rule this adds reaches your keys, settings or Talos data (~/.claude, ~/.ssh, ~/.config, the Talos home).'
    const folders = '/Users/alex/.ssh, /Users/alex/.claude/x, ~/.ssh, /Users/alex, /, ../.claude'
    for (const d of [...folders.split(', '), '/Users/alex/proj/../.ssh/keys'])
      expect(warningsFor([dirs(d)], CTX)).toEqual([dir])
    const own = '//Users/alex/.config/**, //Users/alex/.talos-app/**, //Users/alex/.ssh/**, //Users/alex/**'
    for (const c of [...own.split(', '), '~/.claude/**', '../.ssh/id_*'])
      expect(warningsFor([rule('Read', c)], CTX)).toEqual([rl])
  })
})

describe('the answer allows exactly what the CLI suggested', () => {
  const ask = (suggestions: unknown[], tool = 'Bash') => {
    const seen: ToolAsk[] = []
    const asks = createToolAsks({ ask: (a) => void seen.push(a), withdrawn: () => undefined }, 'trip', () => true, CTX)
    const input = { command: 'git status' }
    const answer = asks.canUseTool(tool, input, {
      signal: new AbortController().signal,
      toolUseID: 'toolu_a',
      suggestions,
    } as never)
    return { asks, seen, answer }
  }

  it('passes setMode, replaceRules, a bare Bash rule and any directory through to the SDK, as T3 does, and warns about them', async () => {
    const sug = [
      { type: 'setMode', mode: 'bypassPermissions', destination: 'userSettings' },
      rule('Bash'),
      dirs('/'),
      { type: 'replaceRules', rules: [{ toolName: 'Read' }], behavior: 'allow', destination: 'userSettings' },
    ]
    const { asks, seen, answer } = ask(sug)
    const want = sug.map((u) => ({ ...u, destination: 'session' }))
    expect(seen[0]?.updates).toEqual(want as never)
    expect(seen[0]?.warnings.length).toBe(4)
    expect(asks.answer('toolu_a', seen[0]?.nonce ?? '', 'acceptForSession')).toBe(true)
    const out = (await answer) as { behavior: string; updatedPermissions?: unknown[] }
    expect(out.behavior).toBe('allow')
    expect(out.updatedPermissions).toEqual(want)
  })
})

it('a project reads its own thread without a card; another thread, more in the call, an ask rule or no project still asks', () => {
  const asked = (input: object, more: object = {}, project = true) => {
    const sink = { ask: () => undefined, withdrawn: () => undefined }
    const asks = createToolAsks(sink, 'trip', () => true, { ...CTX, project: () => project })
    const options = { signal: new AbortController().signal, toolUseID: 'q', ...more } as never
    void asks.canUseTool('mcp__talos-app__read_thread', input as Record<string, unknown>, options)
    return asks.pending().length > 0
  }
  const own = { thread_id: 'trip', limit: 20 }
  for (const other of [{ thread_id: 'boat' }, { ...own, older: true }, {}]) expect(asked(other)).toBe(true)
  expect([asked(own), asked(own, { matchedAskRule: {} }), asked(own, {}, false)]).toEqual([false, true, true])
})

it('a call answered in the Claude app counts as its own result says; one cut by a stop, or left out, stays unknown', async () => {
  const ends = async (content: string, is_error: boolean, goesOn: boolean, failed = false) => {
    const told: unknown[] = []
    const sink = { ask() {}, withdrawn: (_t: string, _id: string, end?: string) => void told.push(end) }
    const asks = createToolAsks(sink, 'trip', () => true, CTX)
    const step = (id: string) =>
      asks.noteStep({
        type: 'assistant',
        message: { id, content: ['a', 'reply'].map((c) => ({ type: 'tool_use', id: c })) },
      } as never)
    const abort = new AbortController()
    step('m1')
    void asks.canUseTool('Bash', {}, { signal: abort.signal, toolUseID: 'a' } as never)
    const held = asks.refusedBefore('reply')
    abort.abort()
    if (failed) asks.noteFailed('a')
    const result = { type: 'tool_result', tool_use_id: 'a', content, is_error }
    asks.noteStep({ type: 'user', message: { content: [result] } } as never)
    const refused = await held
    if (goesOn) step('m2')
    asks.withdrawTurn()
    return [...told, refused]
  }
  expect(await ends('ok', false, true)).toEqual(['unclear', 'allowed', false])
  expect(await ends('Exit code 1', true, true, true)).toEqual(['unclear', 'allowed', false])
  expect(await ends('No.', true, true)).toEqual(['unclear', 'refused', true])
  expect(await ends('No.', true, false)).toEqual(['unclear', undefined, true])
  expect(await ends('<tool_use_error>Cancelled', true, true)).toEqual(['unclear', undefined, true])
})

const home = tempHome()
const dir = join(home, 'site')
for (const d of ['site', 'notes', '.ssh']) mkdirSync(join(home, d))
for (const f of ['site/old.html', 'notes/n.txt', '.ssh/id']) writeFileSync(join(home, f), 'text')
symlinkSync(join(home, 'notes'), join(dir, 'out'))
symlinkSync(join(home, '.ssh/id'), join(home, 'notes/pic.txt'))
const free = (main: string | undefined, call: string, more: object = {}, project = true, own = '{}') => {
  const [name = '', content] = call.split('=')
  const input = content === undefined ? { command: call } : { file_path: join(dir, name), content }
  const talos = {
    talosHome: join(home, 't'),
    noCard: { main: () => main, settings: () => [own], closed: () => [join(home, 'boat')] },
  }
  const ctx = { ...talos, cwd: () => dir, mode: () => 'default', project: () => project, userHome: home }
  const asks = createToolAsks({ ask() {}, withdrawn() {} }, 'site', () => true, ctx)
  asks.noteFolder('q', dir)
  const options = { signal: new AbortController().signal, toolUseID: 'q', suggestions: [{}], ...more } as never
  void asks.canUseTool(content === undefined ? 'Bash' : 'Write', input, options)
  return asks.pending().length === 0
}
const through = (main: string | undefined, calls: string, project = true) =>
  calls.split(', ').filter((c) => free(main, c, {}, project))
it('on Auto it asks for what lies outside, runs by itself, steers the agent, empties or deletes', () => {
  const files = '../b.html=x, out/b.html=x, .env=x, CLAUDE.md=x, package.json=x, a.command=x, old.html=, a=#!/bin/sh'
  expect(through('auto', `${files}, rm old.html, mkdir out/a, mkdir a && rm old.html`)).toEqual([])
})
it('a rule of the owner, a hook or a helper always asks', () => {
  for (const more of [{ suggestions: [] }, { decisionReason: 'x' }, { decisionReasonType: 'rule' }, { agentID: 'h' }])
    expect([free('auto', 'a.html=x', more), free('default', 'cat ~/notes/n.txt', more)]).toEqual([false, false])
  expect(free('auto', 'a.html=x', {}, true, '{"permissions":{"ask":["Edit(b.html)"]}}')).toBe(false)
})
it('on Ask me and on Auto only a look goes through, never at a secret, through a link to one, or outside', () => {
  const calls =
    'cat ~/notes/n.txt, ls ~/notes, cat ~/.ssh/id, cat ~/notes/pic.txt, cat /etc/hosts, ls -R ~, cat ~/boat/n.txt, cat ~/notes/pin.txt'
  for (const main of ['default', 'auto']) expect(through(main, calls)).toEqual(['cat ~/notes/n.txt', 'ls ~/notes'])
})
