// scripts/check-ref-personal.sh against a scratch "remote" with a made-up private list (personal-watch-fixture.ts).
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkRef, FAKE, here, noValue, RULE, s12, setup, tmpEmpty } from './personal-watch-fixture'

describe.concurrent('check-ref-personal.sh', () => {
  it('checks the commit message too, and finds the private list in the main checkout when run from a worktree', async () => {
    const e = setup()
    e.git(e.dev, 'checkout', '-q', '-b', 'handoff/msg')
    const sha = e.commit({ 'src/c.ts': 'export const c = 3\n' }, `land the ${FAKE} fix`)
    e.push('handoff/msg')
    e.git(e.owner, 'fetch', '-q', 'origin')
    const wt = join(e.root, 'wt')
    e.git(e.owner, 'worktree', 'add', '-q', '--detach', wt)
    mkdirSync(join(wt, 'scripts'), { recursive: true })
    for (const f of ['check-no-personal.sh', 'denylist.generic.txt', 'check-ref-personal.sh']) {
      copyFileSync(join(here, f), join(wt, 'scripts', f))
    }
    expect(existsSync(join(wt, 'scripts', 'personal-denylist.txt'))).toBe(false)
    const r = await checkRef(e, ['origin/handoff/msg'], {}, wt)
    expect(r.code, r.err).toBe(1)
    expect(r.out).toBe(`${s12(sha)} .commit-message.${s12(sha)}:1 ${RULE}\n`)
  })

  it('exits 2 on a ref that does not exist, and on a broken rule file, never 0', async () => {
    const e = setup()
    expect((await checkRef(e, ['origin/nope'])).code).toBe(2)
    const bad = join(e.root, 'bad.txt')
    writeFileSync(bad, '.\t-\t(unclosed\n')
    e.commit({ 'x.md': 'x\n' })
    e.push()
    expect((await checkRef(e, ['origin/main'], { CHECK_EXTRA_RULES: bad })).code).toBe(2)
    tmpEmpty(e)
  })

  // R1-1: every commit a push brings in, not only the tree at its tip
  it('finds a value added and removed again inside one push, and inside a branch merged with --no-ff', async () => {
    const e = setup()
    e.git(e.dev, 'checkout', '-q', '-b', 'handoff/gone')
    const add = e.commit({ 'notes.md': `a\n${FAKE}\n` })
    e.commit({}, 'take it out', ['notes.md'])
    e.push('handoff/gone')
    const r = await checkRef(e, ['origin/handoff/gone'])
    expect(r.code, r.err).toBe(1)
    expect(r.out).toBe(`${s12(add)} notes.md:2 ${RULE}\n`)

    e.git(e.dev, 'checkout', '-q', 'main')
    e.git(e.dev, 'merge', '-q', '--no-ff', '-m', 'merge it', 'handoff/gone')
    const merge = e.git(e.dev, 'rev-parse', 'HEAD')
    e.push()
    // a merge commit on main: its parent is the base, so the merged commits come in with it
    const m = await checkRef(e, [merge])
    expect(m.code).toBe(1)
    expect(m.out).toBe(`${s12(add)} notes.md:2 ${RULE}\n`)
  })

  // R1-4: everything a push carries
  it('checks node_modules, lockfiles, PDFs, binaries and UTF-16 text, names a private list file, and notes a submodule', async () => {
    const e = setup('the committed one')
    const v = Buffer.from(FAKE)
    const files: Record<string, string | Buffer> = {
      'node_modules/pkg/index.js': `module.exports = '${FAKE}'\n`,
      'pnpm-lock.yaml': `lockfileVersion: 9\n# ${FAKE}\n`,
      'docs/a.pdf': `%PDF-1.4\n${FAKE}\n`,
      'assets/blob.bin': Buffer.concat([Buffer.from([0, 1, 2, 0, 10]), v, Buffer.from([0, 0])]),
      'docs/wide.txt': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`one\n${FAKE}\n`, 'utf16le')]),
      'scripts/personal-denylist.txt': '# nothing in it\n',
      // an image whose bytes happen to look like an email: the generic list skips images, the private list does not
      'assets/pic.png': Buffer.concat([
        Buffer.from([0x89, 0x50, 0, 10]),
        Buffer.from(['jo.smith', '@', 'gmail.com'].join('')),
        Buffer.from([10, 0, 10]),
        v,
        Buffer.from([0]),
      ]),
      // the generic list itself, committed: it is not run over its own file (it would match itself)
      'scripts/denylist.generic.txt': readFileSync(join(here, 'denylist.generic.txt')),
    }
    const sha = e.commit(files)
    const start = e.git(e.dev, 'rev-parse', 'HEAD~1')
    e.git(e.dev, 'update-index', '--add', '--cacheinfo', `160000,${start},vendor/sub`)
    e.git(e.dev, 'commit', '-q', '-m', 'add a submodule entry')
    const sub = e.git(e.dev, 'rev-parse', 'HEAD')
    e.push()
    const r = await checkRef(e, [sub, start])
    expect(r.code, r.err).toBe(1)
    const lines = r.out.trim().split('\n').sort()
    expect(lines).toEqual(
      [
        `${s12(sha)} node_modules/pkg/index.js:1 ${RULE}`,
        `${s12(sha)} pnpm-lock.yaml:2 ${RULE}`,
        `${s12(sha)} docs/a.pdf:2 ${RULE}`,
        `${s12(sha)} assets/blob.bin:2 ${RULE}`,
        `${s12(sha)} assets/pic.png:4 ${RULE}`,
        `${s12(sha)} docs/wide.txt:2 ${RULE}`,
        `${s12(sha)} scripts/personal-denylist.txt:1 [private list file]`,
        `note: ${s12(sub)} vendor/sub submodule entry, its contents are not checked`,
      ].sort(),
    )
    noValue(r.out + r.err)
    tmpEmpty(e)
  })

  // R1-2: the causes of an exit 2 that used to pin the watch
  it('reads a link as its text and never follows it, and checks a file whose name is not UTF-8', async () => {
    const e = setup()
    symlinkSync('/opt/elsewhere/file', join(e.dev, 'abs-link'))
    symlinkSync(`../${FAKE}/nowhere`, join(e.dev, 'dangling'))
    const links = e.commit({}, 'links')
    // a name with a byte that is not UTF-8 cannot be made on this disk, so the tree is built by hand
    const blob = e.gitIn(e.dev, `x\n${FAKE}\n`, 'hash-object', '-w', '--stdin')
    const base = e.gitIn(e.dev, '', 'ls-tree', 'HEAD')
    const tree = e.gitIn(
      e.dev,
      Buffer.concat([Buffer.from(`${base}\n100644 blob ${blob}\tbad`), Buffer.from([0xff]), Buffer.from('name.txt\n')]),
      'mktree',
    )
    const odd = e.gitIn(e.dev, 'odd name', 'commit-tree', tree, '-p', 'HEAD')
    e.git(e.dev, 'update-ref', 'refs/heads/main', odd)
    e.push()
    const r = await checkRef(e, [odd, `${links}~1`])
    expect(r.code, r.err).toBe(1)
    expect(r.out.trim().split('\n').sort()).toEqual(
      [
        `${s12(links)} abs-link:1 [symlink: its target leaves the repository]`,
        `${s12(links)} dangling:1 [symlink: its target leaves the repository]`,
        `${s12(links)} dangling:1 ${RULE}`,
        `${s12(odd)} bad%FFname.txt:2 ${RULE}`,
      ].sort(),
    )
    tmpEmpty(e)
  })

  it("checks an annotated tag's message and a ref name when asked", async () => {
    const e = setup()
    e.git(e.dev, 'tag', '-a', 'v1', '-m', `release for ${FAKE}`)
    e.git(e.dev, 'push', '-q', 'origin', 'v1')
    const tag = e.git(e.dev, 'rev-parse', 'v1')
    const r = await checkRef(e, ['v1'], { CHECK_TAG_OBJECT: tag, CHECK_REF_NAME: 'quillmoor-ventures' })
    expect(r.code, r.err).toBe(1)
    expect(r.out.trim().split('\n').sort()).toEqual(
      [`${s12(tag)} .tag-message.${s12(tag)}:1 ${RULE}`, `${s12(tag)} .ref-name:1 ${RULE}`].sort(),
    )
  })
  // R2-1: a name with a colon or a tab is printed whole, and hidden whole when it hits
  it('hides a hitting name that holds a colon, a tab or a newline on its content hit too, and prints other odd names whole', async () => {
    const e = setup()
    const sha = e.commit({
      [`docs/notes ${FAKE} 10:30.md`]: `x\n${FAKE}\n`,
      [`docs/a\t${FAKE}.md`]: `${FAKE}\n`,
      'docs/plain 10:30.md': `a\nb\n${FAKE}\n`,
      [`docs/n\n${FAKE}.md`]: `${FAKE}\n`,
    })
    e.push()
    const r = await checkRef(e, [sha])
    expect(r.code).toBe(1)
    const lines = r.out.trim().split('\n')
    noValue(r.out + r.err)
    // each hidden name: one hit on the name and one on its content, never the name itself
    const hidden = lines.filter((l) => l.includes('<path hidden #'))
    expect(hidden.length).toBe(6)
    expect(hidden.filter((l) => l.includes(`@${s12(sha)}:name `)).length).toBe(3)
    expect(lines).toContain(`${s12(sha)} docs/plain 10%3A30.md:3 ${RULE}`)
    expect(lines.length).toBe(7)
    expect(r.out).not.toContain('\t')
  })
})
