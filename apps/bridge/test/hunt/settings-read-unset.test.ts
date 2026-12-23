// What `settings_read` says for a setting config.json has no value for: "(not set)", as its card does, never the null the value is
// read as (#2233). A null that means something ("off", "kept for good", a sub-thread that inherits) stays null.
import { afterEach, expect, test } from 'bun:test'
import {
  AGENT_CONFIG_ALLOWLIST,
  type AgentConfigPath,
  type AgentConfigT,
  CONFIG_PROPOSE_FEATURE,
  describeValue,
  readConfigPath,
} from '@talos-app/protocol'
import { type Harness, startHarness } from '../helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const start = (config: (c: AgentConfigT) => AgentConfigT = (c) => c) =>
  startHarness({ relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] }, config })
async function readLines(x: Harness): Promise<Map<string, string>> {
  const r = await x.bridge.callTool('settings_read', {})
  const lines = (r.content[0]?.text ?? '').split('\n')
  return new Map(lines.map((l) => [l.slice(0, l.indexOf(': ')), l.slice(l.indexOf(': ') + 2)]))
}

test('a setting with no value yet reads "(not set)", never null', async () => {
  h = await start()
  const lines = await readLines(h)
  for (const p of ['work.thread', 'sdk_default', 'auto_update', 'unstick_main', 'keep_awake_on_ac'])
    expect(`${p}: ${lines.get(p)}`).toBe(`${p}: (not set)`)
})

test('every setting the card calls "not set" is "(not set)" here too, and no other null is', async () => {
  h = await start()
  const cfg = h.bridge.ctx.config.config
  const lines = await readLines(h)
  let nulls = 0
  for (const p of AGENT_CONFIG_ALLOWLIST as readonly AgentConfigPath[]) {
    const v = readConfigPath(cfg, p)
    if (!lines.has(p) || v !== null) continue
    nulls++
    expect(`${p}: ${lines.get(p)}`).toBe(`${p}: ${describeValue(p, v, cfg) === 'not set' ? '(not set)' : 'null'}`)
  }
  expect(nulls).toBeGreaterThan(5)
})

test('a null with a meaning of its own stays null, and a value reads as it is', async () => {
  h = await start((c) => ({ ...c, quiet_window: null, media_keep_days: null, work: { ...c.work, thread: 'general' } }))
  const lines = await readLines(h)
  expect(lines.get('quiet_window')).toBe('null')
  expect(lines.get('media_keep_days')).toBe('null')
  expect(lines.get('threads.general.parent')).toBe('null')
  expect(lines.get('work.thread')).toBe('"general"')
})
