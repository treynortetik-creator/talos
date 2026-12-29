import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { FILES_PUT_MAX_BYTES, FILES_PUT_WORDING, sha256Hex } from '@talos-app/protocol'
import { FilesPutService } from '../src/files/put.ts'
import { FilesService } from '../src/files/service.ts'
import { openSeam } from '../src/safe-open.ts'
import { ReadError } from '../src/v2-seams.ts'

/** /tmp, not TMPDIR: a CI run's TMPDIR sits under a hidden folder, which the fence refuses by design. */
const base = () => realpathSync('/tmp')
const T = 'trip'
const DEVICE = 'd_k3j2h4g5f6d7s2a7q2w3'

let top: string
let root: string
let outside: string
let home: string
let now: number
let fetched: number
let svc: FilesPutService

const ref = (bytes: Uint8Array, over: Record<string, unknown> = {}) =>
  ({
    media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T4AB',
    name: 'upload.bin',
    mime: 'application/octet-stream',
    size: bytes.length,
    sha256: sha256Hex(bytes),
    kind: 'file',
    role: 'attachment',
    ...over,
  }) as never
const make = (fetch?: (r: { size: number }) => Promise<Uint8Array>) => {
  const files = new FilesService({
    rootFor: (id) => (id === T ? root : null),
    refused: [home],
    media: { uploadBytes: async () => ({}) as never },
  })
  return new FilesPutService({
    fencedDir: (id, dir) => files.fencedDir(id, dir),
    fetch:
      fetch ??
      (async (r) => {
        fetched++
        return body.subarray(0, r.size)
      }),
    now: () => now,
  })
}
let body = Buffer.from('hello from the phone\n')
const put = (name: string, dir = '', bytes: Uint8Array = body, device = DEVICE) =>
  svc.put({ thread_id: T, dir, name, media: ref(bytes), device_id: device })
const fail = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  )
  expect(e).toBeInstanceOf(ReadError)
  return e as ReadError
}

beforeEach(() => {
  top = realpathSync(mkdtempSync(join(base(), 'talos-files-put-')))
  root = join(top, 'trip')
  outside = join(top, 'outside')
  home = join(root, 'talos-home') // the bridge's own home, if it ever sits inside a thread's folder
  for (const d of [root, outside, home, join(root, 'docs')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(outside, 'secret.txt'), 'SECRET\n')
  now = Date.parse('2026-11-11T12:00:00Z')
  fetched = 0
  body = Buffer.from('hello from the phone\n')
  svc = make()
})
afterEach(() => {
  openSeam.beforeOpen = undefined
  rmSync(top, { recursive: true, force: true })
})

describe('putting a file in the folder', () => {
  test('a taken name is never overwritten: it becomes "name (2).ext"', async () => {
    writeFileSync(join(root, 'plan.md'), 'MINE\n')
    expect((await put('plan.md')).name).toBe('plan (2).md')
    expect(readFileSync(join(root, 'plan.md'), 'utf8')).toBe('MINE\n')
  })

  test('a link where the file would go is not followed: the file it points at is untouched, the upload takes the next name', async () => {
    symlinkSync(join(outside, 'secret.txt'), join(root, 'x.md'))
    expect((await put('x.md')).name).toBe('x (2).md')
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('SECRET\n')
  })
})

test('hidden names, instruction files, separators and anything that is not a plain name are refused', async () => {
  for (const name of ['.env', '../x', 'node_moduleſ', 'AGENTſ.md', 'ＡＧＥＮＴＳ.md', 'claude.local.md'])
    await fail(put(name))
  expect(readdirSync(root).sort()).toEqual(['docs', 'talos-home'])
  expect(fetched).toBe(0) // refused before anything is fetched
})

describe('the folder', () => {
  test('a hidden, missing, outside, refused or lead-protected folder, or a file, is refused, and nothing is written', async () => {
    mkdirSync(join(root, '.git'))
    symlinkSync(outside, join(root, 'out'))
    writeFileSync(join(root, 'file.txt'), 'x')
    mkdirSync(join(root, 'lead', 'private'), { recursive: true })
    writeFileSync(join(root, 'lead', '.talos-lead'), JSON.stringify({ protect: [join(root, 'lead', 'private')] }))
    for (const dir of ['.git', 'nope', 'out', 'talos-home', 'file.txt', 'lead/private', '/etc', '../outside']) {
      expect((await fail(put('a.md', dir))).message, dir).toBe(FILES_PUT_WORDING.folder)
    }
    expect(readdirSync(outside)).toEqual(['secret.txt'])
    expect(existsSync(join(root, '.git', 'a.md'))).toBe(false)
    expect(readdirSync(root).sort()).toEqual(['.git', 'docs', 'file.txt', 'lead', 'out', 'talos-home'])
  })

  test('a name in an allowed folder that a lead marker protects is refused', async () => {
    writeFileSync(join(root, '.talos-lead'), JSON.stringify({ protect: [join(root, 'docs', 'keys.txt')] }))
    expect((await fail(put('keys.txt', 'docs'))).message).toBe(FILES_PUT_WORDING.protectedName)
    expect(existsSync(join(root, 'docs', 'keys.txt'))).toBe(false)
    expect((await put('plan.md', 'docs')).name).toBe('plan.md')
  })

  test('a folder swapped for a link between the fence and the create is not followed: nothing lands outside', async () => {
    openSeam.beforeOpen = (p) => {
      if (!p.endsWith('/docs/a.md')) return
      renameSync(join(root, 'docs'), join(root, 'docs-moved'))
      symlinkSync(outside, join(root, 'docs'))
    }
    expect((await fail(put('a.md', 'docs'))).message).toBe(FILES_PUT_WORDING.failed)
    expect(readdirSync(outside)).toEqual(['secret.txt'])
  })
})

test('over 50 MB is refused before the fetch; a fetch that fails or does not match writes nothing', async () => {
  const e = await fail(
    svc.put({
      thread_id: T,
      dir: '',
      name: 'big.bin',
      media: ref(body, { size: FILES_PUT_MAX_BYTES + 1 }),
      device_id: DEVICE,
    }),
  )
  expect(e.message).toBe(FILES_PUT_WORDING.tooLarge)
  expect(fetched).toBe(0)
  svc = make(async () => {
    throw new Error('sha256 mismatch')
  })
  expect((await fail(put('a.md'))).message).toBe(FILES_PUT_WORDING.download)
  expect(readdirSync(root).sort()).toEqual(['docs', 'talos-home'])
})

describe('changes during upload', () => {
  test('the fence is taken after the download: a marker added meanwhile counts', async () => {
    svc = make(async (r) => {
      writeFileSync(join(root, '.talos-lead'), JSON.stringify({ protect: [join(root, 'docs')] }))
      return body.subarray(0, r.size)
    })
    expect((await fail(put('a.md', 'docs'))).message).toBe(FILES_PUT_WORDING.folder)
    expect(readdirSync(join(root, 'docs'))).toEqual([])
  })

  test('a failed write does not remove another file that took the name meanwhile', async () => {
    writeFileSync(join(root, 'docs', 'other.md'), 'NOT YOURS\n')
    const spy = spyOn(fs, 'fsyncSync').mockImplementation(() => {
      renameSync(join(root, 'docs', 'other.md'), join(root, 'docs', 'a.md'))
      throw new Error('disk full')
    })
    try {
      expect((await fail(put('a.md', 'docs'))).message).toBe(FILES_PUT_WORDING.failed)
    } finally {
      spy.mockRestore()
    }
    expect(readFileSync(join(root, 'docs', 'a.md'), 'utf8')).toBe('NOT YOURS\n')
  })

  test('a folder swapped for a link while the bytes are being written: the file of that name over there is not removed', async () => {
    writeFileSync(join(outside, 'a.md'), 'NOT YOURS\n')
    // the write fails after the create, and the folder was swapped meanwhile: the cleanup must not follow the new link
    let swapped = 0
    const spy = spyOn(fs, 'fsyncSync').mockImplementation(() => {
      swapped++
      renameSync(join(root, 'docs'), join(root, 'docs-moved'))
      symlinkSync(outside, join(root, 'docs'))
      throw new Error('disk full')
    })
    try {
      expect((await fail(put('a.md', 'docs'))).message).toBe(FILES_PUT_WORDING.failed)
    } finally {
      spy.mockRestore()
    }
    expect(swapped).toBe(1)
    expect(readFileSync(join(outside, 'a.md'), 'utf8')).toBe('NOT YOURS\n')
  })
})

test('a folder change during upload does not put the file in the replacement project', async () => {
  const replacement = join(top, 'new-project')
  mkdirSync(replacement)
  svc = make(async () => {
    root = replacement
    return body
  })
  await put('draft.txt').catch(() => undefined)
  expect(readdirSync(replacement)).not.toContain('draft.txt')
})
