import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FILES_WORDING } from '@talos-app/protocol'
import { FilesService } from '../src/files/service.ts'
import { openSeam } from '../src/safe-open.ts'
import { ReadError } from '../src/v2-seams.ts'

/**
 * Where the test folders go: /tmp, not TMPDIR. A CI run's TMPDIR sits under ~/.cache (a hidden folder), and a thread folder
 * inside a hidden folder is refused by design, which made every case fail there.
 */
const base = () => (process.platform === 'win32' ? tmpdir() : realpathSync('/tmp'))

let top: string
let root: string
let outside: string
let guarded: string
let uploads: Array<{ bytes: Uint8Array; name: string; mime: string }>
let svc: FilesService

const T = 'th-work'

const put = (rel: string, body: string | Uint8Array = 'x\n') => {
  const p = join(root, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, body)
}
const make = (o: Partial<ConstructorParameters<typeof FilesService>[0]> = {}) =>
  new FilesService({
    rootFor: (id) => (id === T ? root : null),
    refused: [guarded],
    media: {
      uploadBytes: async (bytes, name, mime) => {
        uploads.push({ bytes, name, mime })
        return { media_id: 'md_test', name, mime, size: bytes.length, sha256: '0'.repeat(64), kind: 'image' } as never
      },
    },
    ...o,
  })
const names = async (path: string) => (await svc.list({ thread_id: T, path })).entries.map((e) => `${e.kind}:${e.name}`)
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  )
  expect(e).toBeInstanceOf(ReadError)
  return (e as ReadError).message
}

beforeEach(() => {
  top = realpathSync(mkdtempSync(join(base(), 'talos-files-')))
  root = join(top, 'project')
  outside = join(top, 'outside')
  guarded = join(root, 'talos-home') // the bridge's own home, if it ever sits inside a thread's folder
  mkdirSync(root)
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret.txt'), 'SECRET\n')
  mkdirSync(join(outside, 'dir'))
  writeFileSync(join(outside, 'dir', 'inner.txt'), 'SECRET\n')
  uploads = []
  svc = make()
})
afterEach(() => {
  openSeam.beforeOpen = undefined
  rmSync(top, { recursive: true, force: true })
})

test("the bridge's own home is never shown, even inside the folder", async () => {
  put('talos-home/keys.json', 'SECRET\n')
  put('ok.txt')
  expect(await names('')).toEqual(['file:ok.txt'])
  expect(await refusal(svc.list({ thread_id: T, path: 'talos-home' }))).toBe(FILES_WORDING.refused)
})

describe('refusals: one sentence, whatever the reason', () => {
  test('a link that leaves the folder is refused by name too, for list and read, and so is one onto a hidden file', async () => {
    put('.env', 'SECRET\n')
    expect(await refusal(svc.read({ thread_id: T, path: '.env', offset: 0 }))).toBe(FILES_WORDING.refused)
    symlinkSync(join(outside, 'dir'), join(root, 'out-dir'))
    symlinkSync(join(outside, 'secret.txt'), join(root, 'out-file.txt'))
    symlinkSync(join(root, '.env'), join(root, 'env-link'))
    expect(await refusal(svc.list({ thread_id: T, path: 'out-dir' }))).toBe(FILES_WORDING.refused)
    expect(await refusal(svc.read({ thread_id: T, path: 'out-dir/inner.txt', offset: 0 }))).toBe(FILES_WORDING.refused)
    expect(await refusal(svc.read({ thread_id: T, path: 'out-file.txt', offset: 0 }))).toBe(FILES_WORDING.refused)
    expect(await refusal(svc.read({ thread_id: T, path: 'env-link', offset: 0 }))).toBe(FILES_WORDING.refused)
  })

  test('a named pipe is not opened (it would hang the bridge)', async () => {
    execFileSync('mkfifo', [join(root, 'pipe')])
    expect(await refusal(svc.read({ thread_id: T, path: 'pipe', offset: 0 }))).toBe(FILES_WORDING.refused)
    expect(await names('')).toEqual([])
  })

  test('a folder swapped for a link out between the check and the open is not followed', async () => {
    put('sub/a.txt', 'fine\n')
    openSeam.beforeOpen = (p) => {
      if (!p.endsWith('a.txt')) return
      renameSync(join(root, 'sub'), join(root, 'sub-was'))
      symlinkSync(join(outside, 'dir'), join(root, 'sub'))
      renameSync(join(outside, 'dir', 'inner.txt'), join(outside, 'dir', 'a.txt'))
    }
    expect(await refusal(svc.read({ thread_id: T, path: 'sub/a.txt', offset: 0 }))).toBe(FILES_WORDING.refused)
  })
})

describe('the review of 2026-11-11: what the first version let through', () => {
  test('a hard link, to a file outside or to .env inside, is neither listed nor read', async () => {
    put('.env', 'ENVSECRET\n')
    put('plain.txt', 'fine\n')
    linkSync(join(outside, 'secret.txt'), join(root, 'hard.txt'))
    linkSync(join(root, '.env'), join(root, 'envcopy.txt'))
    expect(await names('')).toEqual(['file:plain.txt'])
    for (const p of ['hard.txt', 'envcopy.txt'])
      expect(await refusal(svc.read({ thread_id: T, path: p, offset: 0 })), p).toBe(FILES_WORDING.refused)
  })

  test('a thread folder that is a dot-folder, or under one, or inside a refused root, shows nothing', async () => {
    const dot = join(top, '.config')
    mkdirSync(join(dot, 'tool'), { recursive: true })
    writeFileSync(join(dot, 'tool', 'token.conf'), 'SECRET\n')
    for (const r of [dot, join(dot, 'tool'), guarded]) {
      mkdirSync(r, { recursive: true })
      svc = make({ rootFor: () => r })
      expect(await refusal(svc.list({ thread_id: T, path: '' })), r).toBe(FILES_WORDING.hiddenRoot)
      expect(await refusal(svc.read({ thread_id: T, path: 'tool/token.conf', offset: 0 })), r).toBe(
        FILES_WORDING.hiddenRoot,
      )
    }
  })

  test('inside a refused root, a locked folder and a missing one get the same answer: no oracle', async () => {
    mkdirSync(join(guarded, 'locked'), { recursive: true })
    chmodSync(join(guarded, 'locked'), 0o000)
    try {
      const a = await refusal(svc.read({ thread_id: T, path: 'talos-home/locked/x', offset: 0 }))
      const b = await refusal(svc.read({ thread_id: T, path: 'talos-home/missing/x', offset: 0 }))
      expect(a).toBe(FILES_WORDING.refused)
      expect(b).toBe(a)
      // and through a link that points there
      symlinkSync(join(guarded, 'locked', 'x'), join(root, 'to-locked'))
      expect(await refusal(svc.read({ thread_id: T, path: 'to-locked', offset: 0 }))).toBe(FILES_WORDING.refused)
    } finally {
      chmodSync(join(guarded, 'locked'), 0o755)
    }
  })

  test('a lead folder keeps what its marker protects out of the pane, and a marker it cannot read refuses everything', async () => {
    put('ok.txt')
    put('private/notes.txt', 'SECRET\n')
    writeFileSync(join(root, '.talos-lead'), JSON.stringify({ protect: [join(root, 'private')] }))
    expect(await names('')).toEqual(['file:ok.txt'])
    expect(await refusal(svc.read({ thread_id: T, path: 'private/notes.txt', offset: 0 }))).toBe(FILES_WORDING.refused)
    writeFileSync(join(root, '.talos-lead'), 'not json')
    expect(await refusal(svc.read({ thread_id: T, path: 'ok.txt', offset: 0 }))).toBe(FILES_WORDING.refused)
  })
})

describe('the second look of 2026-11-11', () => {
  test('a named pipe where a lead marker would be is refused at once, never waited on', async () => {
    put('ok.txt')
    execFileSync('mkfifo', [join(root, '.talos-lead')])
    const t = Date.now()
    expect(await refusal(svc.list({ thread_id: T, path: '' }))).toBe(FILES_WORDING.refused)
    expect(await refusal(svc.read({ thread_id: T, path: 'ok.txt', offset: 0 }))).toBe(FILES_WORDING.refused)
    expect(Date.now() - t).toBeLessThan(1000)
  })

  test('a lead folder inside the thread folder keeps its protected roots out', async () => {
    put('lead/ok.txt')
    put('lead/private/notes.txt', 'SECRET\n')
    writeFileSync(join(root, 'lead', '.talos-lead'), JSON.stringify({ protect: [join(root, 'lead', 'private')] }))
    expect(await names('lead')).toEqual(['file:ok.txt'])
    expect(await refusal(svc.list({ thread_id: T, path: 'lead/private' }))).toBe(FILES_WORDING.refused)
    expect(await refusal(svc.read({ thread_id: T, path: 'lead/private/notes.txt', offset: 0 }))).toBe(
      FILES_WORDING.refused,
    )
  })
})

test('a long one comes in chunks cut on a character boundary, and stops at the cap with `truncated`', async () => {
  svc = make({ textChunk: 10, textMax: 25 })
  put('long.txt', 'aaaaaaaaa✓bbbbbbbbbbcccccccccc') // the ✓ (3 bytes) straddles byte 10
  const a = await svc.read({ thread_id: T, path: 'long.txt', offset: 0 })
  expect(a.text).toBe('aaaaaaaaa')
  expect(a.next_offset).toBe(9)
  const b = await svc.read({ thread_id: T, path: 'long.txt', offset: 9 })
  expect(b.text).toBe('✓bbbbbbb')
  const c = await svc.read({ thread_id: T, path: 'long.txt', offset: b.next_offset as number })
  expect(c.next_offset).toBeNull()
  expect(c.truncated).toBe(true)
  expect(`${a.text}${b.text}${c.text}`).toBe(Buffer.from('aaaaaaaaa✓bbbbbbbbbbcccccccccc').subarray(0, 25).toString())
})

// Bug hunt (Fable, 2026-11-11), MEDIUM-LOW: an image whose upload outlasted the 3 s answer limit never showed, and each try
// uploaded it again. The upload goes on past a timed-out answer; the same bytes are now uploaded once and reused, so a later
// try shows the preview without a second upload.
describe('an image upload slower than the answer limit', () => {
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  const slowUploads = (wait: () => Promise<unknown>) => ({
    uploadBytes: async (bytes: Uint8Array, name: string, mime: string) => {
      uploads.push({ bytes, name, mime })
      await wait()
      const media_id = `md_up${uploads.length}`
      return { media_id, name, mime, size: bytes.length, sha256: '0'.repeat(64), kind: 'image' } as never
    },
  })
  const read = () => svc.read({ thread_id: T, path: 'shot.png', offset: 0 })

  test('the file changed: its new bytes are uploaded, not the old upload shown', async () => {
    put('shot.png', PNG)
    svc = make({ timeMs: 500, media: slowUploads(() => new Promise((r) => setTimeout(r, 1))) })
    expect(await read()).toMatchObject({ media: { media_id: 'md_up1' } })
    put('shot.png', Buffer.concat([PNG, Buffer.from('00', 'hex')]))
    expect(await read()).toMatchObject({ media: { media_id: 'md_up2' } })
    expect(uploads).toHaveLength(2)
  })
})
