import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { fakeClock, fakeProgram } from '@talos-app/testkit'
import { fileShare } from '../../src/share/inbox-file.ts'
import { type Harness, startHarness } from '../helpers.ts'
import { config, type Kit, kit, MON_1000_UTC, tmpDir } from './kit.ts'

let h: Harness
let clock: ReturnType<typeof fakeClock>
let dir: string
let k: Kit
const NOW = Date.parse(MON_1000_UTC)
async function start(ghBin?: string) {
  clock = fakeClock(MON_1000_UTC)
  h = await startHarness({ clock, config: (c) => ({ ...c, timezone: 'UTC', quiet_window: null }) })
  const ctx = h.bridge.ctx
  k = kit(h, {
    builtin: (self) => ({
      home: ctx.paths.home,
      userHome: ctx.env.userHome,
      runs: () => [],
      missed: () => [],
      jobName: (id) => `Job ${id}`,
      selfJobId: self,
      ghBin,
    }),
  })
}
beforeEach(() => {
  dir = tmpDir('hb-gh-')
})
afterEach(async () => {
  await h?.stop()
})

// After page one, five earlier notifications disappear. A page-number cursor would skip the next five.
function fakeGh() {
  const bin = join(dir, 'gh')
  fakeProgram(
    bin,
    `#!${process.execPath}
import {existsSync,writeFileSync} from 'node:fs'
const query = new URLSearchParams(process.argv[3]?.split('?')[1])
if (query.get('per_page') !== '50') {console.log('[]'); process.exit(0)}
const mark = ${JSON.stringify(join(dir, 'read'))}
const first = existsSync(mark) ? 5 : 0
writeFileSync(mark,'')
const stamp = i => ${NOW}+(3500-i)*1000
const rows = Array.from({length:120-first},(_,i)=>i+first)
const before = query.get('before')
const page = Number(query.get('page') ?? 1)
const ids = rows.filter(i=>!before || stamp(i)<Date.parse(before)).slice((page-1)*50,page*50)
console.log(JSON.stringify(ids.map(i=>({
 id:'m'+i, reason:i>=50&&i<55?'review_requested':'subscribed',
 updated_at:new Date(stamp(i)).toISOString(),subject:{title:'Review '+i+String.fromCharCode(0x202e)},repository:{full_name:'acme/widgets'}
}))))
`,
  )
  return bin
}

describe('github', () => {
  const found = () =>
    Object.keys(k.store().items)
      .filter((i) => i.startsWith('gh|gh:') && !i.includes('truncated'))
      .map((i) => i.slice(6))
      .sort()
  test('a list that changes between pages loses nothing', async () => {
    const src = { id: 'gh', kind: 'github', enabled: true, args: { repos: ['acme/widgets'] }, timeout_s: 20 }
    await start(fakeGh())
    await k.run(config([src]))
    clock.advance(3600_000)
    await k.run(config([src]))
    expect(found()).toEqual(['m50', 'm51', 'm52', 'm53', 'm54'])
    const shown = k
      .rows()
      .map((r) => r.text)
      .join('\n')
    expect(shown).toContain('⟦U+202E⟧')
    expect(shown).not.toContain('\u202e')
  })
})

describe('inbox', () => {
  const file = (n: string, text: string) =>
    fileShare(h.bridge.ctx, {
      shareId: `sh_${n}`,
      label: 'Safari',
      message: {
        id: `m_${n}`,
        thread_id: 'inbox',
        author: 'owner',
        kind: 'text',
        text,
        format: 'plain',
        attachments: [],
        via: 'share',
        created_at: MON_1000_UTC,
      } as never,
      files: [],
    })

  test('a burst of 51 filed shares reaches heartbeat across two polls', async () => {
    await start()
    const cfg = config([{ id: 'inbox', kind: 'inbox', enabled: true, args: {}, timeout_s: 5 }])
    expect((await k.run(cfg)).result.outcome).toBe('silent')
    for (let i = 0; i < 51; i++) file(String(i).padStart(26, '0'), 'Article')
    const first = (await k.run(cfg)).result
    const second = (await k.run(cfg)).result
    expect([first.outcome, second.outcome]).not.toContain('failed')
    expect(first.items_new + second.items_new).toBe(51)
  })
})
