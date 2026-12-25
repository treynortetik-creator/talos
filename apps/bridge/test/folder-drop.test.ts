// A folder dropped in the Mac app (src/files/folder-drop.ts): private files and links never come along, and nothing that is in the
// thread's folder is ever overwritten. Real files in a temp folder, with the real fence of the Files pane.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { FILES_FOLDER_WORDING } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type AppAsk, FolderDropService, folderDropForApp } from '../src/files/folder-drop.ts'
import { FilesService } from '../src/files/service.ts'
import { buildGuardConfig, denyRules, guardDecision, supervisorDenyRules } from '../src/guards/rules.ts'

const DROP = 'A'.repeat(32)
let top: string
let home: string
let root: string
let dropped: string
let staging: string
let request: string
let svc: FolderDropService
let app: ReturnType<typeof setInterval>
/** What the Mac app remembers of the drop. */
let known: Record<string, { path: string; file_id: string }>
/** How long the app's child waits for the disk. */
let wait: number
/** How the app answers; a test puts something else here. */
let answer: (ask: AppAsk) => unknown

beforeEach(() => {
  // /tmp, not TMPDIR: a CI run's TMPDIR sits under a hidden folder, which the fence refuses by design
  top = realpathSync(mkdtempSync(join(realpathSync('/tmp'), 'talos-folder-drop-')))
  home = join(top, 'talos-home')
  root = join(top, 'trip')
  dropped = join(top, 'Family recipes')
  staging = join(home, 'folder-drops')
  request = join(home, 'folder-drop-request.json')
  for (const d of [root, join(dropped, 'Soups'), join(dropped, '.git'), home]) mkdirSync(d, { recursive: true })
  writeFileSync(join(dropped, 'cake.txt'), 'butter')
  writeFileSync(join(dropped, 'Soups', 'leek.txt'), 'leek')
  const files = new FilesService({
    rootFor: (id) => (id === 'trip' ? root : null),
    refused: [home],
    media: { uploadBytes: async () => ({}) as never },
  })
  // the bridge's side is given no way to look at the dropped folder: only the text of a path, and the app's answer
  svc = new FolderDropService({
    fencedDir: (id, dir) => files.fencedDir(id, dir),
    refuses: (path) => files.refusesDropped(path),
    request,
    staging,
    freeBytes: async () => 1e12,
    takeMs: 1000,
    stillMs: 2000,
  })
  known = {}
  wait = 0
  answer = (ask) =>
    folderDropForApp(ask, {
      source: async (path, id) => {
        await Bun.sleep(wait)
        return files.droppedFolder(path, id)
      },
      staging,
      freeBytes: async () => 1e12,
    })
  // FolderDropHelper.swift: it takes the question, and says where the folder is from its own memory
  app = setInterval(() => {
    if (!existsSync(request)) return
    const ask = JSON.parse(readFileSync(request, 'utf8'))
    rmSync(request)
    expect(JSON.stringify(ask)).not.toContain(top)
    if (known[ask.drop]) void answer({ ...ask, ...known[ask.drop] })
    else writeFileSync(join(staging, `${ask.id}.json`), JSON.stringify({ id: ask.id, ok: false, why: 'unknown_drop' }))
  }, 10)
})
afterEach(() => {
  clearInterval(app)
  rmSync(top, { recursive: true, force: true })
})

const drop = (path = dropped, file_id = String(statSync(path, { bigint: true }).ino)) => {
  known[DROP] = { path, file_id }
}
const run = (op: 'count' | 'copy', id = DROP, thread_id = 'trip') => svc.run({ thread_id, op, drop: id })
const said = (p: Promise<unknown>) =>
  p.then(
    () => 'nothing',
    (e: Error) => e.message,
  )

test('private files, keys, instructions and links stay out and are counted; another folder than the one dropped is refused', async () => {
  writeFileSync(join(top, 'secret.txt'), 'SECRET')
  for (const n of ['.env', 'id_rsa', 'server.PEM', 'my.key', 'other.\uff4b\uff45\uff59', 'CLAUDE.md'])
    writeFileSync(join(dropped, n), 'SECRET')
  symlinkSync(join(top, 'secret.txt'), join(dropped, 'link.txt'))
  symlinkSync(top, join(dropped, 'Soups', 'all'))
  linkSync(join(dropped, 'cake.txt'), join(top, 'second-name.txt')) // an ordinary file all the same
  writeFileSync(join(dropped, 'Icon\r'), '') // the Finder's: not counted
  mkdirSync(join(dropped, 'Soups', 'own'))
  writeFileSync(join(dropped, 'Soups', 'own', 'plan.txt'), 'SECRET')
  writeFileSync(join(dropped, 'Soups', '.talos-lead'), JSON.stringify({ protect: [join(dropped, 'Soups', 'own')] }))

  // .git, .env, id_rsa, server.PEM, two .key, CLAUDE.md, two links, the lead's marker and the folder it protects
  const place = top.split('/').filter(Boolean).join(' › ')
  const counted = { thread_id: 'trip', name: 'Family recipes', place, files: 2, bytes: 10, left_out: 11 }
  expect(await said(run('count'))).toBe(FILES_FOLDER_WORDING.again)
  drop()
  expect(await said(run('count', 'B'.repeat(32)))).toBe(FILES_FOLDER_WORDING.again)
  expect(await said(run('copy'))).toBe(FILES_FOLDER_WORDING.again)
  expect(await run('count')).toEqual({ op: 'count', ...counted })
  expect(readdirSync(root)).toEqual([])
  expect(await run('copy')).toEqual({ op: 'copy', ...counted })
  expect(readdirSync(join(root, 'Family recipes'), { recursive: true }).sort()).toEqual([
    'Soups',
    'Soups/leek.txt',
    'cake.txt',
  ])

  drop(dropped, '1')
  expect(await said(run('count'))).toBe(FILES_FOLDER_WORDING.notThere)
  symlinkSync(dropped, join(top, 'way in'))
  drop(join(top, 'way in'))
  expect(await said(run('count'))).toBe(FILES_FOLDER_WORDING.notThere)
  drop(home)
  expect(await said(run('count'))).toBe(FILES_FOLDER_WORDING.refused)
})

test('nothing that is there is overwritten: a taken name becomes "name (2)", and a copy that fails leaves nothing', async () => {
  mkdirSync(join(root, 'Family recipes'))
  writeFileSync(join(root, 'Family recipes', 'cake.txt'), 'MINE')
  drop()
  await run('count')
  // the yes was for two files: a third one is asked about first
  writeFileSync(join(dropped, 'late.txt'), 'late')
  expect(await run('copy')).toMatchObject({ op: 'count', files: 3 })
  expect(readdirSync(root)).toEqual(['Family recipes'])
  expect(await run('copy')).toMatchObject({ op: 'copy', files: 3, name: 'Family recipes (2)' })
  expect(readFileSync(join(root, 'Family recipes', 'cake.txt'), 'utf8')).toBe('MINE')
  expect(readFileSync(join(root, 'Family recipes (2)', 'cake.txt'), 'utf8')).toBe('butter')
  drop(root)
  expect(await said(run('count'))).toBe(FILES_FOLDER_WORDING.inside)
  drop(top)
  expect(await said(run('count'))).toBe(FILES_FOLDER_WORDING.holds)
  expect(readdirSync(root).sort()).toEqual(['Family recipes', 'Family recipes (2)'])
  expect(readdirSync(staging)).toEqual([])
})

test(
  'a folder the app cannot read, or an app that does not get on, ends in a plain sentence, never in a wait',
  async () => {
    drop()
    await run('count')
    // taken, and then nothing for too long; the child that wakes up after that leaves nothing
    const good = answer
    let late: unknown
    answer = (ask) => {
      late = Bun.sleep(t(3000)).then(() => good(ask))
    }
    expect(await said(run('copy'))).toBe(FILES_FOLDER_WORDING.noAccess)
    await late
    expect(readdirSync(staging)).toEqual([])
    clearInterval(app)
    expect(await said(run('count'))).toBe(FILES_FOLDER_WORDING.noAccess)
    expect([existsSync(request), readdirSync(staging)]).toEqual([false, []])
  },
  t(15_000),
)

test(
  'a copy goes on while one file is slow to come',
  async () => {
    drop()
    await run('count')
    wait = 4000
    expect(await run('copy')).toMatchObject({ op: 'copy', files: 2 })
  },
  t(15_000),
)

test('the copy is checked again before it is moved: what the answer does not list, a link, or a refused place ends it', async () => {
  const good = answer
  drop()
  const change = (made: (stage: string, a: Record<string, unknown>) => void) => {
    answer = async (ask) => {
      // answered under another name first, so the change is there before the bridge can read the answer
      const other = `${ask.id.slice(0, 25)}${ask.id.endsWith('Z') ? 'Y' : 'Z'}`
      await good({ ...ask, id: other })
      const a = { ...JSON.parse(readFileSync(join(staging, `${other}.json`), 'utf8')), id: ask.id }
      // a Mac's disk gives folders a size of their own: none is listed
      expect(a.found.filter((x: { dir: boolean }) => x.dir)).toEqual([{ rel: 'Soups', dir: true, size: 0 }])
      made(join(staging, a.stage), a)
      writeFileSync(join(staging, `${other}.json`), JSON.stringify(a))
      renameSync(join(staging, `${other}.json`), join(staging, `${ask.id}.json`))
    }
  }
  for (const made of [
    (stage: string) => writeFileSync(join(stage, 'copy', 'more.txt'), 'x'),
    (stage: string) => writeFileSync(join(stage, 'copy', '.env'), 'x'),
    (stage: string) => writeFileSync(join(stage, 'copy', 'cake.txt'), 'longer butter'),
    (stage: string) => rmSync(join(stage, 'copy', 'cake.txt')),
    (stage: string) => symlinkSync('/etc', join(stage, 'copy', '.DS_Store')),
    (stage: string) => linkSync(join(stage, 'copy', 'cake.txt'), join(top, 'second name')),
    (stage: string) => {
      rmSync(join(stage, 'copy', 'cake.txt'))
      symlinkSync('/etc/hosts', join(stage, 'copy', 'cake.txt'))
    },
  ]) {
    // a yes is good for one copy
    answer = good
    await run('count')
    change(made)
    expect(await said(run('copy'))).toBe(FILES_FOLDER_WORDING.failed)
  }
  answer = good
  await run('count')
  change((_, a) => Object.assign(a, { real: join(home, 'x') }))
  expect(await said(run('copy'))).toBe(FILES_FOLDER_WORDING.refused)
  expect([readdirSync(root), readdirSync(staging)]).toEqual([[], []])
  answer = good
  expect(await said(run('copy', DROP, 'other'))).not.toBe('nothing')
  expect(await run('copy')).toMatchObject({ op: 'copy', files: 2, name: 'Family recipes' })
})

test("a lead's marker counts through a link, and one above the folder in a place macOS guards refuses unopened", async () => {
  const documents = join(top, 'Documents')
  mkdirSync(documents)
  renameSync(dropped, join(documents, 'Family recipes'))
  drop(join(documents, 'Family recipes'))
  // a marker in the folder names what it protects through a link beside it
  mkdirSync(join(documents, 'Family recipes', 'private'))
  writeFileSync(join(documents, 'Family recipes', 'private', 'x.txt'), 'SECRET')
  symlinkSync(join(documents, 'Family recipes', 'private'), join(documents, 'notes'))
  writeFileSync(
    join(documents, 'Family recipes', 'Soups', '.talos-lead'),
    JSON.stringify({ protect: [join(documents, 'notes')] }),
  )
  expect(await run('count')).toMatchObject({ files: 2 })
  // it protects another place, so reading it would let the folder through
  writeFileSync(join(documents, '.talos-lead'), JSON.stringify({ protect: ['/elsewhere'] }))
  expect(await said(run('count'))).toBe(FILES_FOLDER_WORDING.refused)
})

test('no session can have another folder copied: it reaches neither the question to the app nor the copy under way', () => {
  const cfg = buildGuardConfig({ home, checkout: join(top, 'co'), claudeHome: join(top, 'claude'), userHome: top })
  const bash = (command: string, cwd = top) => guardDecision({ tool_name: 'Bash', tool_input: { command }, cwd }, cfg)
  for (const n of ['folder-drop-request.json', 'folder-drops', 'folder-drops/**'])
    for (const rules of [denyRules(cfg), supervisorDenyRules(home)]) expect(rules).toContain(`Read(/${home}/${n})`)
  expect(bash(`cd ${home} && cat folder-d*/*`)?.deny).toBeDefined()
  // a wildcard for the owner's own folders is ordinary anywhere else
  for (const c of ['rm folder-*', 'cp -r folder* old', 'mv fo* old']) {
    expect(bash(c)).toBeUndefined()
    expect(bash(c, home)?.deny).toBeDefined()
    expect(bash(`cd ${home} && ${c}`)?.deny).toBeDefined()
  }
  for (const n of ['folder-drop-request.json', 'folder-drops/x.json', 'folder-drops/x/copy']) {
    expect(guardDecision({ tool_name: 'Write', tool_input: { file_path: join(home, n) } }, cfg)?.deny).toBeDefined()
    expect(bash(`echo x > ${home}/${n}`)?.deny).toBeDefined()
    expect(bash(`cd ${home} && cat ${n}`)?.deny).toBeDefined()
  }
})
