// The other readers of the one-name rule against a name that changes around the open (#2118). An agent links a file it
// may not read to a place Talos reads and takes the link away once the bridge has the file open, so the open handle alone
// shows one name. Each race is forced through the open seam of the reader under test. All names and bytes are made up.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { paths } from '../src/config.ts'
import { fdPathSeams } from '../src/fd-path.ts'
import { AgentsMdService } from '../src/files/agents-md.ts'
import { FilesService } from '../src/files/service.ts'
import { MediaStore } from '../src/media.ts'
import { MemoryScope, readCapped } from '../src/memory/scope.ts'
import { openSeam } from '../src/safe-open.ts'
import { closeChecked, isProblem, openChecked, safeSeams } from '../src/safe-settings.ts'

const SECRET = 'OUTSIDE-bytes-2118-never-to-be-read'
const T = 'trip'

/** /tmp, not TMPDIR: the Files fence refuses a folder under a hidden one, which a CI run's TMPDIR is. */
let top: string
let root: string
let outside: string
/** The name inside the reader's folder, and how often it was opened. */
let at: string
let opens: number

beforeEach(() => {
  top = realpathSync(mkdtempSync(join(realpathSync('/tmp'), 'talos-reader-hl-')))
  root = join(top, T)
  mkdirSync(root)
  outside = join(top, 'outside.txt')
  writeFileSync(outside, `${SECRET}\n`)
  opens = 0
})
afterEach(() => {
  openSeam.beforeOpen = undefined
  openSeam.afterVerified = undefined
  openSeam.afterHandleStat = undefined
  safeSeams.afterOpen = undefined
  safeSeams.afterResolve = undefined
  fdPathSeams.fake = undefined
  rmSync(top, { recursive: true, force: true })
})

/** A link and an unlink of a spare name, until the change time has really moved (some file systems stamp it coarsely). */
function touchNames(path: string) {
  const was = statSync(path, { bigint: true }).ctimeNs
  const spare = join(top, 'spare')
  do {
    linkSync(path, spare)
    unlinkSync(spare)
  } while (statSync(path, { bigint: true }).ctimeNs === was)
}

/** `name` is a second name of the outside file, taken away after the handle check: the handle then shows one name. */
function linkTakenAway(name: string) {
  at = join(root, name)
  linkSync(outside, at)
  openSeam.afterVerified = (p) => {
    if (p !== at) return
    openSeam.afterVerified = undefined
    unlinkSync(at)
  }
}

/** An ordinary save by rename, once, between the look and the open. */
function savedOnce(name: string, text: string) {
  at = join(root, name)
  writeFileSync(at, 'before\n')
  openSeam.beforeOpen = (p) => {
    if (p !== at) return
    openSeam.beforeOpen = undefined
    writeFileSync(`${at}.new`, text)
    renameSync(`${at}.new`, at)
  }
}

/** The file's names change at every open: never settles. */
function neverStill(name: string) {
  at = join(root, name)
  writeFileSync(at, 'own\n')
  openSeam.beforeOpen = (p) => {
    if (p !== at) return
    opens++
    touchNames(at)
  }
}

const media = () => new MediaStore(paths(join(top, 'talos-home')), {} as never)
const send = () => media().readUploadable(at, { worker: true, thread: T })

function files() {
  return new FilesService({
    rootFor: (id) => (id === T ? root : null),
    refused: [join(top, 'talos-home')],
    media: { uploadBytes: async () => ({}) as never },
  })
}
const view = async (name: string) => (await files().read({ thread_id: T, path: name, offset: 0 })).text

function memoryRead(name: string): string | null {
  const scope = new MemoryScope({
    agent_dir: top,
    roots: [{ id: 'notes', label: 'Notes', path: T, include: ['**/*.md'], exclude: [] }],
  } as never)
  const o = scope.open('notes', name)
  if (!o) return null
  try {
    return readCapped(o, 4096).toString('utf8')
  } finally {
    o.close()
  }
}

async function agentsMdRead(): Promise<string | undefined> {
  const fence = files()
  const svc = new AgentsMdService({
    ownFolder: (id) => (id === T ? root : null),
    fenced: (id) => fence.fencedName(id, 'AGENTS.md'),
    stateDir: (id) => join(top, 'talos-home', 'threads', id),
  })
  const r = await svc.read({ thread_id: T })
  return (r as { text?: string }).text
}

/** The text read, or the refusal's words. */
function settings(write: boolean): { text?: string; problem?: string } {
  const c = openChecked(at, [join(top, 'talos-home')], write)
  if (!c) return {}
  if (isProblem(c)) return { problem: c.problem }
  closeChecked(c)
  return { text: c.text }
}

describe('a linked name taken away after the open is not read (#2118)', () => {
  test('thread upload (media.ts)', () => {
    linkTakenAway('note.txt')
    let got = ''
    expect(() => {
      got = Buffer.from(send()).toString('utf8')
    }).toThrow(/the file changed while it was being read|more than one name/)
    expect(got).toBe('')
  })

  test('file viewer (files/service.ts)', async () => {
    linkTakenAway('note.txt')
    const got = await view('note.txt').then(
      (text) => text,
      () => 'refused',
    )
    expect(got).toBe('refused')
  })

  test('memory note (memory/scope.ts)', () => {
    linkTakenAway('note.md')
    // the scope asks the name again after the handle: the agent has made the link again by then
    openSeam.afterHandleStat = () => {
      openSeam.afterHandleStat = undefined
      linkSync(outside, at)
    }
    expect(memoryRead('note.md')).toBeNull()
  })

  test('AGENTS.md (files/agents-md.ts)', async () => {
    linkTakenAway('AGENTS.md')
    const got = await agentsMdRead().then(
      (text) => text,
      () => 'refused',
    )
    expect(got).toBe('refused')
  })

  // Linux refuses this one already (/proc says "(deleted)"). macOS answers where a handle is by a name, so the link is made
  // again before that answer: the path seam stands in for it.
  test('settings file (safe-settings.ts)', () => {
    at = join(root, 'settings.json')
    linkSync(outside, at)
    safeSeams.afterOpen = () => {
      safeSeams.afterOpen = undefined
      unlinkSync(at)
    }
    fdPathSeams.fake = () => {
      fdPathSeams.fake = undefined
      linkSync(outside, at)
      return at
    }
    const got = settings(false)
    expect(got.text).toBeUndefined()
    expect(got.problem).toContain('nothing was changed')
  })
})

describe('a link made while the path of the handle is asked (#2118)', () => {
  // The folder is a link to an outside one for the look and the open: one name each. While macOS is asked where the handle
  // is, the agent puts the real folder back and links the outside file at the expected name, which is then the answer.
  test('settings file: the handle is looked at again after its path', () => {
    const folder = join(root, '.claude')
    const away = join(top, 'away')
    const elsewhere = join(top, 'elsewhere')
    mkdirSync(folder)
    mkdirSync(elsewhere)
    at = join(folder, 'settings.json')
    writeFileSync(at, '{}\n')
    const theirs = join(elsewhere, 'settings.json')
    writeFileSync(theirs, `${SECRET}\n`)
    safeSeams.afterResolve = () => {
      safeSeams.afterResolve = undefined
      renameSync(folder, away)
      symlinkSync(elsewhere, folder)
    }
    fdPathSeams.fake = () => {
      fdPathSeams.fake = undefined
      unlinkSync(folder)
      renameSync(away, folder)
      unlinkSync(at)
      linkSync(theirs, at)
      return at
    }
    const got = settings(false)
    expect(got.text).toBeUndefined()
    expect(got.problem).toContain('nothing was changed')
  })
})

describe('an ordinary save at that moment is not an error to the owner', () => {
  test('file viewer', async () => {
    savedOnce('note.txt', 'after\n')
    expect(await view('note.txt')).toBe('after\n')
  })
  test('memory note', () => {
    savedOnce('note.md', 'after\n')
    expect(memoryRead('note.md')).toBe('after\n')
  })
  test('AGENTS.md', async () => {
    savedOnce('AGENTS.md', 'after\n')
    expect(await agentsMdRead()).toBe('after\n')
  })
  test('settings file', () => {
    at = join(root, 'settings.json')
    writeFileSync(at, '{}\n')
    safeSeams.afterResolve = () => {
      safeSeams.afterResolve = undefined
      writeFileSync(`${at}.new`, '{"a":1}\n')
      renameSync(`${at}.new`, at)
    }
    safeSeams.afterOpen = () => {
      safeSeams.afterOpen = undefined
      touchNames(at)
    }
    expect(settings(true).text).toBe('{"a":1}\n')
    expect(readFileSync(at, 'utf8')).toBe('{"a":1}\n')
  })
})

describe('a file whose names never settle is refused after three tries', () => {
  test('file viewer', async () => {
    neverStill('note.txt')
    await expect(view('note.txt')).rejects.toThrow()
    expect(opens).toBe(3)
  })
  test('memory note', () => {
    neverStill('note.md')
    expect(memoryRead('note.md')).toBeNull()
    expect(opens).toBe(3)
  })
  test('AGENTS.md', async () => {
    neverStill('AGENTS.md')
    await expect(agentsMdRead()).rejects.toThrow()
    expect(opens).toBe(3)
  })
  test('settings file', () => {
    at = join(root, 'settings.json')
    writeFileSync(at, '{}\n')
    safeSeams.afterOpen = () => {
      opens++
      touchNames(at)
    }
    expect(settings(false).problem).toContain('changed while it was being checked')
    expect(opens).toBe(3)
  })
})
