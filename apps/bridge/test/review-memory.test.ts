/* biome-ignore-all lint/suspicious/noExplicitAny: frames are untyped JSON */
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newUlid } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import type { MemoryBrowser } from '../src/memory/service.ts'
import { type Harness, startHarness, tempHome, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
const cleanup: string[] = []
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true })
})

const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  cleanup.push(d)
  return realpathSync(d)
}
const put = (root: string, rel: string, body: string | Buffer = `# ${rel}\n`) => {
  const f = join(root, rel)
  mkdirSync(join(f, '..'), { recursive: true })
  writeFileSync(f, body)
}

const SECRET = 'zzSECRETzz'

/** notes/ root with a good note, an excluded folder, and a secret. */
function makeAgent() {
  const agent = tmp('talos-rev-mem-')
  const n = join(agent, 'notes')
  put(n, 'Other.md', 'private')
  put(n, 'Overview.md', '# Overview\nhello\n')
  put(n, 'drafts/Drafty.md', `# Drafty\n${SECRET} draft\n`)
  put(n, '.env', `KEY=${SECRET}\n`)
  return { agent, n }
}

const memJson = (agent: string, rootOver: Record<string, unknown> = {}) => ({
  version: 1,
  enabled: true,
  agent_dir: agent,
  roots: [{ id: 'notes', label: 'Notes', path: 'notes', include: ['**/*.md'], exclude: ['drafts/**'], ...rootOver }],
  max_file_kb: 512,
})

async function start(agent: string, rootOver: Record<string, unknown> = {}) {
  const home = tempHome()
  cleanup.push(home)
  writeFileSync(join(home, 'memory.json'), JSON.stringify(memJson(agent, rootOver)), { mode: 0o600 })
  h = await startHarness({ home })
  await (h.bridge.ctx.memory as unknown as MemoryBrowser).idle()
  return h
}

const RESP = {
  'memory.tree': 'memory.listing',
  'memory.read': 'memory.file',
  'memory.search': 'memory.results',
} as const
type Q = keyof typeof RESP
async function call(x: Harness, type: Q, fields: Record<string, unknown>) {
  const f = await x.app.sign({ ...mkFrame(type), request_id: newUlid(), ...fields })
  x.app.send(f)
  const find = () =>
    x.app.rec.frames.find(
      (r) =>
        r.direction === 'in' &&
        ((r.raw.type === RESP[type] && r.raw.request_id === f.request_id) ||
          (r.raw.type === 'error' && r.raw.ref === f.id)),
    )
  await waitFor(() => find() !== undefined, 5000, `answer to ${type}`)
  return (find() as { raw: Record<string, any> }).raw
}
const read = (x: Harness, path: string, offset = 0) => call(x, 'memory.read', { root_id: 'notes', path, offset })
const search = (x: Harness, q: string) => call(x, 'memory.search', { q, root_ids: [], cursor: null, limit: 50 })

test('an NFD spelling of an excluded NFC folder stays hidden: café/** must hold for cafe\\u0301/', async () => {
  const { agent, n } = makeAgent()
  put(n, 'caf\u00e9/menu.md', `# Menu\n${SECRET} cafe\n`)
  const x = await start(agent, { exclude: ['caf\u00e9/**'] })
  expect((await read(x, 'caf\u00e9/menu.md')).code).toBe('memory_not_found')
  const r = await read(x, 'cafe\u0301/menu.md')
  expect(r.text ?? '').not.toContain(SECRET)
  expect(r.code).toBe('memory_not_found')
})

test('search never finds an excluded note through a link alias', async () => {
  const { agent, n } = makeAgent()
  symlinkSync(join(n, 'drafts/Drafty.md'), join(n, 'alias.md'))
  const x = await start(agent)
  const s = await search(x, SECRET)
  expect(JSON.stringify(s.hits ?? [])).not.toContain(SECRET)
  expect((s.hits ?? []).length).toBe(0)
})

test('a hard link to the root .env, named innocent.md, does not serve the secret', async () => {
  const { agent, n } = makeAgent()
  linkSync(join(n, '.env'), join(n, 'innocent.md'))
  const x = await start(agent)
  const r = await read(x, 'innocent.md')
  expect(r.text ?? '').not.toContain(SECRET)
  expect(r.code).toBe('memory_not_found')
})

test('a marker in a folder ABOVE the root ("everything under it") hides the root', async () => {
  const { agent } = makeAgent()
  // agent/notes is the root; agent/notes is under agent/, and agent/ is marked private
  writeFileSync(join(agent, '.talos-private'), '')
  const x = await start(agent)
  const r = await read(x, 'Overview.md')
  expect(r.code).toBe('memory_not_found')
})

test('a signed read whose path was changed after signing is refused, never answered', async () => {
  const { agent } = makeAgent()
  const x = await start(agent)
  const f = await x.app.sign({
    ...mkFrame('memory.read'),
    request_id: newUlid(),
    root_id: 'notes',
    path: 'Overview.md',
    offset: 0,
  })
  const forged = { ...f, path: 'Other.md' }
  x.app.send(forged)
  await waitFor(
    () => x.app.rec.frames.some((r) => r.direction === 'in' && r.raw.type === 'error' && r.raw.ref === f.id),
    5000,
    'invalid signature',
  )
  const answers = x.app.rec.frames.filter(
    (r) => r.direction === 'in' && r.raw.type === 'memory.file' && r.raw.request_id === f.request_id,
  )
  expect(answers.length).toBe(0)
})
