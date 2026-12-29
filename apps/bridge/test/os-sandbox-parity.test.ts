// The OS sandbox's settings and refusals, built from the recipe the Mac's tests also run (apps/desktop/Tests/Fixtures/os-sandbox/
// recipe.json) and compared with the golden file beside it. The two fixture files belong to the desktop app's tree: this test READS them
// from there (never a copy). A mismatch is a bug to settle, never a golden to refresh. The single rules (wrappers, hooks, plugins, clone
// folder, settings env) are tested here only: a rule that stops refusing turns its named case red.
// gate-reads: apps/desktop/Tests/Fixtures/os-sandbox/recipe.json apps/desktop/Tests/Fixtures/os-sandbox/golden.json
import { afterEach, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { lockedMainDenyRules } from '../src/guards/main-launch.ts'
import { prepareOsSandbox } from '../src/guards/os-sandbox.ts'
import { foldMcpFlags, mcpConfigFiles, mcpWritableRoots } from '../src/guards/os-sandbox-mcp.ts'
import { lockedThreadMcp } from '../src/supervisor/locked-mcp.ts'

const REL = 'apps/desktop/Tests/Fixtures/os-sandbox'
const REPO = resolve(import.meta.dir, '../../..')
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(REPO, REL, name), 'utf8'))

type Entry = {
  path: string
  text?: string
  link?: string
  replace?: boolean
  absolute?: boolean
  executable?: boolean
  removeDir?: boolean
  hardlinkTo?: string
}
type Trusted = { bun: string; bridgeDir: string; bunInTemp?: boolean } | null
type Recipe = {
  gitConfigCount: number
  ownerExcludes: string[]
  trustedBridge: Trusted
  entries: Entry[]
  mcpCases?: McpCase[]
  mcpFoldCases?: FoldCase[]
  mcpDenyCases?: DenyCase[]
  cases: Array<{
    name: string
    entries: Entry[]
    launchArgs?: string[]
    trustedBridge?: Trusted
    writableRoots?: string[]
    folder?: string
    loadsProject?: boolean
  }>
}
type McpCase = {
  name: string
  entries: Entry[]
  env: Record<string, string>
  allow?: string[]
  folder?: string
  loadsProject?: boolean
  writableRoots?: string[]
  /** The other folders a session can write: configured thread and lead folders (paths from the root). */
  folders?: string[]
}
/** Main's own `--mcp-config` arguments (`{ROOT}` is the case's root): the servers folded in, the arguments left, and what the owner is told. */
/** Main's `--mcp-config` arguments (with `{ROOT}`): the files no session may edit (by name and by real path), and the edit rules Main's own launch file carries for them. */
type DenyCase = { name: string; entries: Entry[]; args: string[] }
type FoldCase = { name: string; entries: Entry[]; args: string[]; writableRoots?: string[] }
type Golden = {
  mcpFold: Record<string, { servers: string[]; args: string[]; warnings: string[] }>
  cases: Record<string, string | null>
  names: Record<string, unknown>
  pieces: Record<string, unknown>
  mcp: Record<
    string,
    { configJSON?: string; leftOut?: string[]; leftOutWhy?: Record<string, string>; refusal?: string }
  >
  mcpDeny: Record<string, { files: string[]; mainDeny: string[] }>
}

const recipe = fixture('recipe.json') as Recipe
const golden = fixture('golden.json') as Golden

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f()
})
const KIT_WAS = process.env.TALOS_KIT_HOME
afterEach(() => {
  if (KIT_WAS === undefined) delete process.env.TALOS_KIT_HOME
  else process.env.TALOS_KIT_HOME = KIT_WAS
})

// Under a root with a space: the recipe quotes a headersHelper's program, and Talos quotes each word under the root.
const quotedWant = (w: Golden['mcp'][string] | undefined, base: string) =>
  base.includes(' ') && w?.configJSON
    ? {
        ...w,
        configJSON: w.configJSON.replace(/(sHelper": ")([^"]*)/g, (_, k, v) => k + v.replace(/<BASE>\S*/g, "'$&'")),
      }
    : w
/** `{ROOT}` is the case's root, `{REL}` the same without its leading "/" (a path read from "/"), `{TOP}` its first folder (a python -m module's top). */
const filled = (text: string, base: string) =>
  (base.includes(' ') ? text.replace(/(sHelper": *")(\{ROOT\}[^ "]*)/g, "$1'$2'") : text)
    .replaceAll('{ROOT}', base)
    .replaceAll('{REL}', base.slice(1))
    .replaceAll('{TOP}', base.split('/')[1] ?? '')

/** The tree of `entries` under a case-mixed root; later entries for the same path replace earlier ones. */
function build(entries: Entry[]): string {
  const base = join(realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'osbx-'))), 'TalosOsbxCase')
  mkdirSync(base)
  cleanup.push(() => rmSync(dirname(base), { recursive: true, force: true }))
  const byPath = new Map<string, Entry>()
  for (const e of entries) byPath.set(e.path, e)
  for (const e of byPath.values()) {
    const at = e.absolute ? e.path : join(base, e.path)
    const made = !existsSync(dirname(at))
    mkdirSync(dirname(at), { recursive: true })
    if (e.absolute) {
      cleanup.push(() => rmSync(e.removeDir ? dirname(at) : at, { recursive: true, force: true }))
      if (made && !e.removeDir) cleanup.push(() => rmSync(dirname(at), { recursive: true, force: true }))
    }
    if (e.link !== undefined) {
      if (e.replace) rmSync(at, { force: true })
      symlinkSync(e.link, at)
    } else {
      writeFileSync(at, filled(e.text ?? '', base), e.executable ? { mode: 0o755 } : undefined)
      if (e.hardlinkTo) {
        mkdirSync(dirname(join(base, e.hardlinkTo)), { recursive: true })
        linkSync(at, join(base, e.hardlinkTo))
      }
    }
  }
  process.env.TALOS_KIT_HOME = join(base, 'Kit')
  return base
}

/** The record the recipe names (paths relative to the root), or null. */
const trustedOf = (t: Trusted, base: string) =>
  t ? { bun: join(base, t.bun), bridgeDir: join(base, t.bridgeDir), ...(t.bunInTemp ? { bunInTemp: true } : {}) } : null

/** The root as a placeholder (`<BASE>` as spelled, `<base>` in lower case), and the Mac's /private/tmp as this machine's real /tmp. */
const placeholder = (s: string, base: string) => s.replaceAll(base, '<BASE>').replaceAll(base.toLowerCase(), '<base>')
const hostTmp = (s: string) => s.replaceAll('/private/tmp', realpathSync('/tmp'))

describe('the OS sandbox builds what the Mac builds (recipe.json and golden.json)', () => {
  for (const c of recipe.cases ?? [])
    test(`the whole start: ${c.name}`, () => {
      const r = recipe
      const base = build([...r.entries, ...c.entries])
      const out = prepareOsSandbox(
        {
          talosHome: join(base, 'TalosHome'),
          userHome: join(base, 'UserHome'),
          folder: join(base, c.folder ?? 'Agent'),
          ...(c.loadsProject === false ? { loadsProject: false } : {}),
          claudeDir: join(base, 'UserHome', '.claude'),
          platform: 'darwin',
          // the kit sits in the root, a temp folder: no writable roots unless the case names some (paths from the root)
          writableRoots: (c.writableRoots ?? []).map((p) => join(base, p)),
          ...(c.launchArgs ? { launchArgs: c.launchArgs } : {}),
          trusted: trustedOf('trustedBridge' in c ? (c.trustedBridge as Trusted) : r.trustedBridge, base),
        },
        { ownerExcludes: () => [], write: () => {} },
      )
      const line = 'refusal' in out ? placeholder(out.refusal, base) : null
      const want = golden.cases[c.name]
      expect(line).toBe(want === null || want === undefined ? null : hostTmp(want))
    })

  for (const c of recipe.mcpCases ?? [])
    test(`the MCP file: ${c.name}`, () => {
      const r = recipe
      const base = build([...r.entries, ...c.entries])
      const env = Object.fromEntries(Object.entries(c.env).map(([k, v]) => [k, filled(v, base)]))
      const out = lockedThreadMcp(
        {
          talosHome: join(base, 'TalosHome'),
          userHome: join(base, 'UserHome'),
          agentDir: join(base, 'Agent'),
          claudeDir: join(base, 'UserHome', '.claude'),
          configHome: join(base, 'UserHome'),
          managedDir: join(base, 'NoManaged'),
          writableRoots: (c.writableRoots ?? []).map((p) => join(base, p)),
          folders: (c.folders ?? []).map((p) => join(base, p)),
          platform: 'darwin',
          trusted: trustedOf(r.trustedBridge, base),
        },
        {
          threadId: 'T1',
          allow: c.allow,
          baseEnv: env,
          folder: join(base, c.folder ?? 'Agent'),
          loadsProject: c.loadsProject ?? true,
          dry: true,
        },
      )
      const got =
        'refusal' in out
          ? { refusal: placeholder(out.refusal, base) }
          : {
              configJSON: placeholder(out.mcp.configJSON, base),
              leftOut: (out.mcp.leftOut ?? []).map((l) => l.name).sort(),
              // what each one was left out for (words only, never a value): a twin that leaves a server out for another reason fails
              leftOutWhy: Object.fromEntries(
                (out.mcp.leftOut ?? [])
                  .map((l) => [l.name, placeholder(l.why, base)] as const)
                  .sort(([a], [b]) => (a < b ? -1 : 1)),
              ),
            }
      if (process.env.OSBX_MCP_DUMP) appendFileSync(process.env.OSBX_MCP_DUMP, `${JSON.stringify([c.name, got])}\n`)
      else expect(got).toEqual(quotedWant(golden.mcp[c.name], base) as never)
    })

  for (const c of recipe.mcpFoldCases ?? [])
    test(`the MCP file Main starts with: ${c.name}`, () => {
      const base = build([...recipe.entries, ...c.entries])
      const folder = join(base, 'Agent')
      const fold = foldMcpFlags(
        c.args.map((a) => filled(a, base)),
        folder,
        (p) => {
          try {
            return readFileSync(p, 'utf8')
          } catch {
            return null
          }
        },
        mcpWritableRoots({
          talosHome: join(base, 'TalosHome'),
          userHome: join(base, 'UserHome'),
          folder,
          env: {},
          writableRoots: (c.writableRoots ?? []).map((p) => join(base, p)),
        }),
      )
      const got = {
        servers: [...fold.extra.keys()].sort(),
        args: fold.args.map((a) => placeholder(a, base)),
        warnings: fold.warnings.map((w) => placeholder(w, base)),
      }
      if (process.env.OSBX_MCP_DUMP)
        appendFileSync(process.env.OSBX_MCP_DUMP, `${JSON.stringify([`fold: ${c.name}`, got])}\n`)
      else expect(got).toEqual(golden.mcpFold[c.name] as never)
    })

  for (const c of recipe.mcpDenyCases ?? [])
    test(`the MCP files Main starts with are edit-denied: ${c.name}`, () => {
      const base = build([...recipe.entries, ...c.entries])
      const files = mcpConfigFiles(
        c.args.map((a) => filled(a, base)),
        join(base, 'Agent'),
      )
      const rules = lockedMainDenyRules(
        join(base, 'UserHome'),
        join(base, 'UserHome', '.claude'),
        join(base, 'UserHome'),
        files,
      )
      const got = {
        files: files.map((f) => placeholder(f, base)).sort(),
        mainDeny: rules
          .filter((r) => files.some((f) => r.includes(f)))
          .map((r) => placeholder(r, base))
          .sort(),
      }
      if (process.env.OSBX_MCP_DUMP)
        appendFileSync(process.env.OSBX_MCP_DUMP, `${JSON.stringify([`deny: ${c.name}`, got])}\n`)
      else expect(got).toEqual(golden.mcpDeny[c.name] as never)
    })
})
