// The folder picker's wire shape (src/folders.ts, `fs.list` and `fs.listing` in frames.ts) and its Mac-shell messages
// (`pick_folder`, `folder_picked` in native.ts).
import { describe, expect, it } from 'vitest'
import { FOLDER_LIST_MAX, frameSchemas } from '../src/index.ts'
import { NATIVE_TO_WEB, NativeToWeb } from '../src/native.ts'

const env = { v: 1, id: '01HZZZZZZZZZZZZZZZZZZZZZZZ', ts: '2026-11-08T10:00:00.000Z' }
const req = '01HZZZZZZZZZZZZZZZZZZZZZZA'
const owner = { device_id: 'd_aaaaaaaaaaaaaaaaaaaa', osig: 'A'.repeat(86) }

describe('fs.list and fs.listing', () => {
  it('takes a path or null, and a hidden flag; nothing else; the signature is required', () => {
    const s = frameSchemas['fs.list']
    const ok = { ...env, type: 'fs.list', request_id: req, path: '/Users/alex/Projects', hidden: false, ...owner }
    expect(s.safeParse(ok).success).toBe(true)
    expect(s.safeParse({ ...ok, path: null }).success).toBe(true)
    expect(s.safeParse({ ...ok, extra: 1 }).success).toBe(false)
    expect(s.safeParse({ ...ok, hidden: 'yes' }).success).toBe(false)
    expect(s.safeParse({ ...ok, path: 'x'.repeat(600) }).success).toBe(false)
    const { osig: _o, ...unsigned } = ok
    expect(s.safeParse(unsigned).success).toBe(false)
  })

  it('an answer carries names only: an entry with any other field is refused, and the list is capped', () => {
    const s = frameSchemas['fs.listing']
    const ok = {
      ...env,
      type: 'fs.listing',
      request_id: req,
      home: '/Users/alex',
      path: '/Users/alex',
      parent: null,
      entries: [{ name: 'Projects' }],
      more: 0,
    }
    expect(s.safeParse(ok).success).toBe(true)
    expect(s.safeParse({ ...ok, agent_dir: '/Users/alex/agent' }).success).toBe(true)
    expect(s.safeParse({ ...ok, entries: [{ name: 'Projects', size: 4 }] }).success).toBe(false)
    expect(s.safeParse({ ...ok, entries: [{ name: '' }] }).success).toBe(false)
    expect(
      s.safeParse({ ...ok, entries: Array.from({ length: FOLDER_LIST_MAX + 1 }, (_, i) => ({ name: `d${i}` })) })
        .success,
    ).toBe(false)
  })
})

describe('Mac shell: pick_folder and folder_picked', () => {
  it('native -> web: the chosen absolute path, or null when the owner cancelled', () => {
    expect(NATIVE_TO_WEB.folder_picked).toBeDefined()
    expect(NativeToWeb.safeParse({ type: 'folder_picked', req: 'r12', path: '/Users/alex/Projects' }).success).toBe(
      true,
    )
    expect(NativeToWeb.safeParse({ type: 'folder_picked', req: 'r12', path: null }).success).toBe(true)
    expect(NativeToWeb.safeParse({ type: 'folder_picked', req: 'r12', path: 'Projects' }).success).toBe(false)
    expect(NativeToWeb.safeParse({ type: 'folder_picked', req: 'r12', path: '/a\u0000b' }).success).toBe(false)
    expect(NativeToWeb.safeParse({ type: 'folder_picked', req: 'r12' }).success).toBe(false)
    expect(NativeToWeb.safeParse({ type: 'folder_picked', req: 'r12', path: null, extra: 1 }).success).toBe(false)
  })
})
