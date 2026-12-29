import { expect, mock, test } from 'claude-code/testing'
import { canonicalJson, hmacB64url } from '../hooks/lib/hash.ts'

const SYNC = 'mcp__talos-app__talos_mod_sync'
const HELLO = 'mcp__talos-app__talos_mod_hello'
const KEY = 'k'.repeat(43)
const ROTATED = 'j'.repeat(43)
const STOP = '/opt/talos-home/state/agents-stop/sess_test.json'
const TICKET = '/opt/talos-home/state/model-ticket.json'
const start = { cwd: '/', surface: 'terminal' as const, isInteractive: true }
type Json = Record<string, unknown>
type Sync = { seq: number; mod_key: string; events?: Json[]; results?: Json[]; agents?: { rows: Json[] } }

function wire(on: Parameters<typeof mock.clock>[0], version = '2.1.312') {
  const clock = mock.clock(on)
  const files = new Map<string, string>([['/opt/talos-home/mod.key', KEY]])
  const syncs: Sync[] = []
  const controls: Json[] = []
  const h = {
    clock,
    files,
    syncs,
    controls,
    online: true,
    hello: undefined as Json | undefined,
    rows: () => syncs.flatMap((s) => (s.agents ? [s.agents.rows] : [])).at(-1) ?? [],
    result: (id: string) => syncs.flatMap((s) => s.results ?? []).find((r) => r.control_id === id),
    async until(done: () => boolean) {
      // The mocked clock does not wait for the signature, so this waits in real time: up to 5 s.
      for (let i = 999; i-- && !done(); ) await Promise.all([clock.advance(2000), new Promise((r) => setTimeout(r, 5))])
      expect(done()).toBe(true)
    },
  }
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('tool.list', () => ({
    value: h.online
      ? [
          { name: HELLO, description: '', mcp: true },
          { name: SYNC, description: '', mcp: true },
          { name: 'TaskStop', description: '', mcp: false },
        ]
      : [],
  }))
  on('command.list', () => ({ value: [{ name: 'model', description: '', source: 'builtin' }] }))
  on('config.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'sess_test' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('session.version', () => ({ value: { version } }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 200000 }, rateLimits: [] } }))
  on('env.get', () => ({ value: '/opt/talos-home' }))
  on('fs.exists', (_$, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_$, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.write', (_$, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('mcp.call', (_$, e) => {
    const hello = e.tool === 'talos_mod_hello'
    if (hello) {
      h.hello = e.args
      files.set('/opt/talos-home/mod.key', ROTATED)
    } else if (e.tool === 'talos_mod_sync') syncs.push(e.args as Sync)
    const reply = hello ? { ok: true, features: ['agents'] } : { controls: controls.splice(0) }
    return { value: { content: [{ type: 'text', text: JSON.stringify(reply) }], isError: false } }
  })
  return h
}

for (const version of ['2.1.303', '2.1.312']) {
  test(`private bridge tools deny the model and subagents on Claude Code ${version}`, async ($, on) => {
    const h = wire(on, version)
    on('tool.check', () => ({ decision: 'allow' }))
    const reached: string[] = []
    on('tool.call', (_$, e) => {
      reached.push(e.tool)
      return { result: { mod_key: KEY } }
    })
    await $.session.start(start)
    if (version === '2.1.303') {
      await h.clock.advance(10_000)
      expect(h.hello).toBeUndefined()
      expect(h.syncs).toEqual([])
    } else await h.until(() => h.syncs.length > 0)
    for (const tool of [HELLO, SYNC] as const) {
      expect((await $.tool.check({ tool, input: {} })).decision).toBe('deny')
      const main = await $.tool.call({ tool, tool_use_id: 'toolu_main' })
      const agent = await $.tool.call({ tool, agentId: 'a1' })
      expect(main).toMatchObject({ deny: expect.any(String) })
      expect(agent).toMatchObject({ deny: expect.any(String) })
    }
    expect(reached).toEqual([])
    expect((await $.tool.check({ tool: 'mcp__talos-app__reply', input: {} })).decision).toBe('allow')
  })
}

test('a late bridge gets signed syncs and both ends of a permission prompt without either key', async ($, on) => {
  const h = wire(on)
  h.online = false
  on('tool.check', () => ({ decision: 'ask' }))
  on('tool.call', () => ({ result: {} }))
  await $.session.start(start)
  await h.clock.advance(6000)
  expect(h.hello).toBeUndefined()
  h.online = true
  await h.until(() => h.syncs.length > 0)
  expect(h.hello).toEqual({ ts: expect.any(Number), proof: await hmacB64url(KEY, `hello\n${h.hello?.ts}`) })
  await $.tool.call({ tool: 'Bash', command: 'git push' })
  const events = () => h.syncs.flatMap((s) => s.events ?? [])
  await h.until(() => events().some((e) => e.type === 'prompt_closed'))
  const open = events().find((e) => e.type === 'prompt_open')
  expect(open?.tool_name).toBe('Bash')
  expect(open?.tool_use_id).toMatch(/\S/)
  expect(open?.input_hash).toMatch(/^sha256:[0-9a-f]{64}$/)
  expect(events().find((e) => e.type === 'prompt_closed')).toMatchObject({
    tool_name: 'Bash',
    input_hash: open?.input_hash,
    tool_use_id: open?.tool_use_id,
  })
  for (const [i, { seq, mod_key, ...body }] of h.syncs.entries()) {
    expect(seq).toBe(i + 1)
    expect(mod_key).toBe(await hmacB64url(ROTATED, `sync\n${seq}\n${canonicalJson(body)}`))
  }
  const sent = JSON.stringify([h.hello, ...h.syncs])
  expect(sent).not.toContain(KEY)
  expect(sent).not.toContain(ROTATED)
})

test('one model approval covers only the requested switch in this session and clears the kit ticket', async ($, on) => {
  const h = wire(on)
  let release: (() => void) | undefined
  on('command.run', (_$, e) => {
    if (e.command !== 'model') return { text: 'unknown command' }
    return new Promise<{ text: string }>((resolve) => {
      release = () => resolve({ text: 'done' })
    })
  })
  on('classic.PreModelSwitch', () => ({}))
  on('classic.PostModelSwitch', () => ({}))
  await $.session.start(start)
  await h.until(() => h.syncs.length > 0)
  const change = {
    from_model: 'claude-opus-5-5',
    to_model: 'claude-sonnet-5-5',
    requested_model: 'sonnet',
    source: 'command' as const,
  }
  const decision = async (requested_model = 'sonnet') =>
    (await $.classic.PreModelSwitch({ ...change, requested_model } as never)).permissionDecision
  expect(await decision()).toBeUndefined()
  h.controls.push({
    control_id: 'switch',
    action: 'command',
    command: 'model',
    source: 'builtin',
    args: 'sonnet',
    model_ticket: { to_model: 'sonnet', expires_at: '2999-01-01T00:00:00.000Z' },
  })
  await h.until(() => !!release)
  expect(JSON.parse(h.files.get(TICKET) ?? '{}')).toMatchObject({
    v: 1,
    session_id: 'sess_test',
    to_model: 'sonnet',
    control_id: 'switch',
  })
  expect(await decision('haiku')).toBeUndefined()
  expect(await decision()).toBe('allow')
  expect(await decision()).toBeUndefined()
  await $.classic.PostModelSwitch({ from_model: change.from_model, to_model: change.to_model } as never)
  release?.()
  await h.until(() => !!h.result('switch'))
  expect(h.result('switch')).toMatchObject({ ok: true })
  expect(h.files.get(TICKET)).toBe('')
})

test('agent tracking respects a spawn veto', async ($, on) => {
  on('agent.spawn', () => ({ deny: 'blocked' }) as never)
  const spawn = { prompt: 'go', description: 'research', subagentType: 'Explore', background: true }
  expect(await $.agent.spawn(spawn as never)).toMatchObject({ deny: 'blocked' })
})

test('tracking preserves the reply and attributes only the subagent’s own work to it', async ($, on) => {
  const h = wire(on)
  on('tool.check', () => ({ decision: 'allow' }))
  on('tool.call', () => ({ result: {} }))
  on('agent.list', () => ({
    value: [{ id: 'a1', description: 'research', type: 'Explore', status: 'running' } as never],
  }))
  on('turn.step', async function* (_$, e) {
    for (const text of ['one ', 'two']) yield { kind: 'text', index: 0, text } as never
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'one two',
      toolUses: [],
      stopReason: 'end_turn',
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 12000,
        cache_creation_input_tokens: 150,
        model: 'claude-haiku-5-5',
      },
    } as never
  })
  await $.session.start(start)
  await h.until(() => h.rows().some((r) => r.id === 'a1'))
  await $.tool.call({ tool: 'Read', file_path: '/repo/plan.md', agentId: 'a1' } as never)
  await $.tool.call({ tool: 'Read', file_path: '/repo/private.md' } as never)
  const stream = $.turn.step({
    turnId: 'x',
    index: 0,
    model: 'claude-haiku-5-5',
    messageCount: 1,
    agentId: 'a1',
  } as never)
  let reply = ''
  for await (const chunk of stream as AsyncIterable<{ text: string }>) reply += chunk.text
  expect(reply).toBe('one two')
  await h.until(() => h.rows().some((r) => r.id === 'a1' && r.tokens === 12300))
  expect(h.rows().find((r) => r.id === 'a1')?.activity).toContain('plan.md')
  expect(JSON.stringify(h.rows())).not.toContain('private.md')
})

test("only this session's Stop file can finish its background shell", async ($, on) => {
  const h = wire(on)
  on('agent.list', () => ({ value: [] }))
  on('tool.check', () => ({ decision: 'allow' }))
  on('tool.call', () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'shell' } }))
  await $.session.start(start)
  await h.until(() => h.syncs.length > 0)
  await $.tool.call({ tool: 'Bash', command: 'pnpm dev', run_in_background: true } as never)
  const status = () => h.rows().find((r) => r.id === 'shell')?.status
  await h.until(() => status() === 'running')
  const stop = (session_id: string) =>
    h.files.set(STOP, JSON.stringify({ v: 1, at: h.clock.now() + 1, session_id, background_tasks: [] }))
  stop('other')
  const before = h.syncs.length
  await h.until(() => h.syncs.length > before)
  expect(status()).toBe('running')
  stop('sess_test')
  await h.until(() => status() === 'completed')
})

test('the link connects without trying TaskStop and Stop reaches only the selected task', async ($, on) => {
  const h = wire(on)
  const stopped: string[] = []
  on('agent.list', () => ({ value: [] }))
  on('tool.check', () => ({ decision: 'allow' }))
  on('tool.call', (_$, e) => {
    if (e.tool !== 'TaskStop') return { deny: 'unexpected tool' }
    const id = (e as { task_id?: string }).task_id ?? ''
    stopped.push(id)
    if (id === 'ended') return { result: { message: 'No task' }, text: 'No task', isError: true }
    return { result: { message: 'stopped' }, text: 'Stopped task' }
  })
  h.controls.push(
    { control_id: 'stop', action: 'agent_stop', agent_id: 'a1' },
    { control_id: 'late', action: 'agent_stop', agent_id: 'ended' },
    { control_id: 'bad', action: 'agent_stop', agent_id: 'bad\nid' },
  )
  await $.session.start(start)
  await h.until(() => h.syncs.length > 0)
  await h.until(() => !!h.result('stop') && !!h.result('late') && !!h.result('bad'))
  expect(h.result('stop')).toMatchObject({ ok: true })
  expect(h.result('late')).toMatchObject({ ok: false, code: 'agent_not_found' })
  expect(h.result('bad')).toMatchObject({ ok: false, code: 'args_invalid' })
  expect(stopped.sort()).toEqual(['a1', 'ended'])
})
