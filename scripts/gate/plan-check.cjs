// The second count: the suites this change needs, from git and the files, by plan_suites' rules written again here (no shared
// code, no bash). stdin: the plan the gate made, NUL-separated NAME<US>value records. Prints "plan-check: ok" when they agree;
// otherwise each difference on stderr, and exit 1. Names are handled as bytes (latin1), as bash does.
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const base = process.argv[1]
const B = (s) => Buffer.from(s, 'latin1')
const die = (m) => {
  process.stderr.write(`plan-check: ${m}\n`)
  process.exit(1)
}
const git = (...a) => {
  const r = spawnSync('git', a, { maxBuffer: 1 << 30 })
  if (r.status !== 0) die(`git ${a[0]} ${a[1] || ''} failed, so the change cannot be counted`)
  return r.stdout.toString('latin1')
}
const exists = (p) => fs.existsSync(B(p))
const isDir = (p) => {
  try {
    return fs.statSync(B(p)).isDirectory()
  } catch {
    return false
  }
}
const read = (p) => {
  try {
    return fs.readFileSync(B(p)).toString('latin1')
  } catch {
    return null
  }
}
// a bash case pattern: * and ? match anything, / included
const glob = (...ps) => {
  const re = new RegExp(
    `^(${ps
      .map((p) =>
        p
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/\?/g, '.'),
      )
      .join('|')})$`,
    's',
  )
  return (s) => re.test(s)
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
const sorted = (a) => [...new Set(a)].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))

const ROOTS = [
  'packages/protocol',
  'packages/testkit',
  'packages/integrations',
  'apps/relay',
  'apps/web',
  'apps/mobile',
  'scripts',
]
// grep -r: recursion that follows no link, files named *<suffix> (*.test.ts)
const grepTree = (roots, suffix = '.test.ts') => {
  const out = []
  const walk = (d) => {
    let es
    try {
      es = fs.readdirSync(B(d), { withFileTypes: true, encoding: 'buffer' })
    } catch {
      return
    }
    for (const e of es) {
      const name = e.name.toString('latin1')
      const p = `${d}/${name}`
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) walk(p)
      else if (e.isFile() && name.endsWith(suffix)) out.push(p)
    }
  }
  for (const r of roots) if (isDir(r)) walk(r)
  return out
}
// find, pruning node_modules, regular files named *.test.ts or *.test.tsx
const findPool = (roots) => {
  const out = []
  const walk = (d) => {
    let es
    try {
      es = fs.readdirSync(B(d), { withFileTypes: true, encoding: 'buffer' })
    } catch {
      return
    }
    for (const e of es) {
      const name = e.name.toString('latin1')
      if (name === 'node_modules') continue
      const p = `${d}/${name}`
      if (e.isDirectory()) walk(p)
      else if (e.isFile() && (name.endsWith('.test.ts') || name.endsWith('.test.tsx'))) out.push(p)
    }
  }
  for (const r of roots) if (isDir(r)) walk(r)
  return out
}
const cache = new Map()
const text = (p) => {
  if (!cache.has(p)) cache.set(p, read(p) ?? '')
  return cache.get(p)
}

// -z: a name exactly as it is, never git's quoted C string (whatever core.quotePath says)
const everyChanged = sorted(
  [
    ...git('diff', '-z', '--name-only', '--no-renames', base, 'HEAD').split('\0'),
    ...git('diff', '-z', '--name-only', '--no-renames', 'HEAD').split('\0'),
    ...git('ls-files', '-z', '--others', '--exclude-standard').split('\0'),
  ].filter((f) => f !== ''),
)
// plan_areas (a change too large to search): only the files outside an area were planned
const inArea = glob(
  ...['apps/web/*', 'apps/relay/*', 'apps/mobile/*', 'apps/bridge/*', 'packages/*', 'package.json', 'pnpm-lock.yaml'],
  ...['kit/*', 'apps/chronos/*', 'apps/desktop/*', 'docs/*', 'pnpm-workspace.yaml'],
  ...['tsconfig*.json', 'vitest.*', '.npmrc', 'patches/*'],
)
const changed = process.env.PLAN_AREAS === 'areas' ? everyChanged.filter((f) => !inArea(f)) : everyChanged
// scripts/test-groups.txt, "<group> <pattern>" a line: a kit-source file runs every kit test
const groups = process.env.PLAN_GROUPS
  ? (read(process.env.PLAN_GROUPS) ?? die('test-groups.txt cannot be read')).split('\n')
  : []
const group = (g) => groups.filter((l) => l.startsWith(`${g} `)).map((l) => l.slice(g.length + 1))
const inGroup = (g) => (f) =>
  group(g).reduce((on, p) => (p[0] === '!' ? on && !glob(p.slice(1))(f) : on || glob(p)(f)), false)
const listers = grepTree([...ROOTS, 'apps/bridge/test']).filter((t) =>
  /readdirSync|globSync|readdir\(|ls-files|ls-tree|write-tree/.test(text(t)),
)
const pool = findPool([...ROOTS, 'apps/bridge/test'])
// the guards: each line of exactly "// gate-reads: <pattern>..." (lines split at \n alone, as grep and sed do), in the test files
const marksOf = (files) =>
  files
    .map((t) => [
      t,
      text(t)
        .split('\n')
        .filter((l) => l.startsWith('// gate-reads:'))
        .flatMap((l) => l.slice('// gate-reads:'.length).split(/[ \t]+/))
        .filter((p) => p !== ''),
    ])
    .filter(([, ps]) => ps.length)
const guards = marksOf([
  ...grepTree([...ROOTS, 'apps/bridge/test']),
  ...grepTree([...ROOTS, 'apps/bridge/test'], '.test.tsx'),
])
const guardsReading = (f) => guards.filter(([, ps]) => glob(...ps)(f)).map(([t]) => t)
const scriptTests = grepTree(ROOTS)
const bridgeTests = grepTree(['apps/bridge/test'])

const first = (s) => s.split('/')[0]
const namers = (f) => {
  if (!pool.length) return []
  const name = f.slice(f.lastIndexOf('/') + 1)
  const a = new RegExp(`(^|[^A-Za-z0-9_.-])${esc(f)}($|[^A-Za-z0-9_-])`, 'm')
  const b = new RegExp(`['"\`/]${esc(name)}['"\`]`)
  // both patterns hold the file name as it is, so a text without it matches neither: a plain search first, far quicker than either
  return pool.filter((t) => {
    const s = text(t)
    return s.includes(name) && ((s.includes(f) && a.test(s)) || b.test(s))
  })
}
const folderListers = (f) => {
  const out = []
  if (!listers.length) return out
  for (let d = f; ; ) {
    const i = d.lastIndexOf('/')
    if (i <= 0) break
    d = d.slice(0, i)
    if (!d.includes('/') && d !== 'kit') continue
    const re = new RegExp(`['"]${esc(d)}/?['"]`) // the folder as literal text
    for (const t of listers) if (re.test(text(t))) out.push(t)
  }
  return out
}

const BRIDGE_TEST = glob('apps/bridge/test/*.test.ts')
const BRIDGE_ALL = glob(
  'apps/bridge/*',
  'packages/protocol/src/*',
  'packages/testkit/src/*',
  'packages/protocol/fixtures/*',
  'packages/protocol/test/support/*',
  'packages/testkit/fixtures/*',
  'apps/desktop/Tests/*',
  'apps/desktop/Resources/*',
  'apps/desktop/Sources/*',
  'plugins/talos-app-mod/*',
  'apps/chronos/*',
  'third_party/chronos/*', // the old copy (plan.sh, reaches_bridge_suite)
  'kit/*',
  'examples/*',
  'docs/SETUP.md',
)
const CODE = glob('*.ts', '*.tsx', '*.mts', '*.js', '*.mjs', '*.json', '*.sh', '*.py')
// a change to these runs the whole web and protocol suites (plan_suites)
const WEB_READS = glob(
  ...['apps/web/*', 'packages/protocol/*', 'packages/testkit/src/*', 'packages/testkit/fixtures/*'],
  ...['packages/integrations/src/*', 'apps/relay/src/*', 'apps/relay/test/core/*', 'examples/*'],
)
const want = { VIT: [], BUN: [], VPROJ: [], BUN_ALL: ['0'] }
const folder = []
for (const f of changed) {
  if (BRIDGE_TEST(f)) {
    if (!exists(f)) want.BUN_ALL = ['1']
  } else if (BRIDGE_ALL(f)) want.BUN_ALL = ['1']
  if (WEB_READS(f)) want.VPROJ.push('web', 'protocol')
  if (!exists(f)) {
    if (f.startsWith('apps/web/')) want.VPROJ.push('web')
    else if (f.startsWith('apps/relay/')) want.VPROJ.push('relay')
    else if (f.startsWith('apps/mobile/')) want.VPROJ.push('mobile')
  }
  if (!CODE(f)) folder.push(...namers(f))
  else if (glob('*.test.ts', '*.test.tsx', '*.spec.ts', 'install.sh')(f)) folder.push(...namers(f)) // a test file, and install.sh, are read by name too
  folder.push(...guardsReading(f))
  if (inGroup('kit-source')(f)) folder.push(...grepTree(['scripts']).filter((t) => inGroup('kit')(t.slice(8))))
  if (!exists(f)) continue
  if (f.startsWith('kit/') || glob('*.sh', '*.py')(f)) folder.push(...folderListers(f))
  if (!CODE(f)) continue
  if (BRIDGE_TEST(f)) want.BUN.push(f)
  if (glob('*.sh', '*.py')(f)) {
    const name = f.slice(f.lastIndexOf('/') + 1)
    want.VIT.push(...scriptTests.filter((t) => text(t).includes(name)))
    want.BUN.push(...bridgeTests.filter((t) => text(t).includes(name)))
  } else if (f.startsWith('apps/bridge/')) {
  } else if (f.endsWith('.json')) {
    if (!glob('*/package.json', '*/tsconfig*.json')(f) && first(f) === 'scripts') want.VIT.push(f)
  } else if (ROOTS.some((r) => f.startsWith(`${r}/`))) want.VIT.push(f)
}
for (const t of folder) (t.startsWith('apps/bridge/') ? want.BUN : want.VIT).push(t)
for (const k of ['VIT', 'BUN', 'VPROJ']) want[k] = sorted(want[k])

// the installer's core tests again with a corepack pnpm first on PATH: whenever the plan runs the root installer's test
want.COREPACK = [want.VIT.includes('scripts/root-install.test.ts') ? '1' : '0']

// --fast: fastPlan (scripts/gate-fast.sh, FAST_CHECK_JS, run ahead of this script) gives the bridge tests, or
// null for the full gate. Without that file both counts say full.
want.FAST = ['0']
if (process.argv[2] === '1' && typeof fastPlan === 'function') {
  const fast = fastPlan({
    base,
    changed,
    want,
    text,
    exists,
    glob,
    sorted,
    B,
    fs,
    spawnSync,
    bridgeTests,
    BRIDGE_TEST,
    BRIDGE_ALL,
  })
  if (fast)
    Object.assign(want, {
      FAST: ['1'],
      BUN: fast.bun,
      BUN_ALL: ['0'],
    })
}

const got = {
  VIT: [],
  BUN: [],
  VPROJ: [],
  BUN_ALL: [],
  FAST: [],
  COREPACK: [],
}
for (const rec of fs.readFileSync(0).toString('latin1').split('\0')) {
  if (rec === '') continue
  const i = rec.indexOf('\x1f')
  const k = rec.slice(0, i)
  if (!(k in got)) die(`the gate sent an unknown list (${k})`)
  got[k].push(rec.slice(i + 1))
}
let bad = 0
for (const k of Object.keys(want)) {
  const g = new Set(got[k])
  const w = new Set(want[k])
  const say = (m) => {
    process.stderr.write(`plan-check: ${k} ${m}\n`)
    bad++
  }
  for (const x of want[k]) if (!g.has(x)) say(`is missing ${x}`)
  for (const x of got[k]) if (!w.has(x)) say(`has ${x}, which the second count does not`)
  if (got[k].length !== g.size) say('lists a path twice')
}
if (bad) process.exit(1)
process.stdout.write('plan-check: ok\n')
