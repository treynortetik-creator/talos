// "Protect Talos's own settings" (own-rules.ts) as the Mac app's switch: desktop.json `own_check`. A new setup starts with true, a press in
// Settings changes it, and a Mac from before it has no such key and keeps what it has. Every start of Main brings the check in line with the
// key and this version, whoever starts it: the helper before it reads Main's settings (main-sdk-options.ts), the Mac app through
// `talos-app guards refresh`. The full guards of `install-guards` are never replaced or removed here, only refreshed.
import { chmodSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { desktopJsonPath, readDesktopSettings } from '../app-managed.ts'
import { claudeConfigDir } from '../claude-dir.ts'
import { ensureDir } from '../fsutil.ts'
import { isMacAppHome } from '../supervisor/mac-main.ts'
import {
  CHECKOUT,
  collectRules,
  currentBun,
  guardFiles,
  guardsDir,
  guardsSettings,
  HOOK_SILENT_MARK,
  isOwnCheck,
  ownCheckBun,
  writeDurable,
} from './install.ts'
import { buildOwnConfig } from './own-rules.ts'
import { REFRESH_LINE, runGuardsRefresh } from './refresh.ts'
import { real } from './rules.ts'

type Out = { out(l: string): void; err(l: string): void }
type Where = { home: string; userHome: string; checkout?: string; bun?: string; claudeHome?: string }

/** The same words as the Mac app's (GuardsRefresh.swift notUpdatedLine). */
export const NOT_UPDATED_LINE = 'Talos couldn’t finish updating its safety checks. Restart your agent.'

const text = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

/** Brings the check in line with the switch; the one line and exit code of `guards refresh`. */
export function syncGuards(a: Where, io: Out): number {
  const checkout = real(a.checkout ?? CHECKOUT)
  const bun = a.bun ?? currentBun()
  const failed = (why: string) => {
    io.out(`${REFRESH_LINE} refused ${why}`)
    return 1
  }
  try {
    const file = guardsSettings(a.home)
    const have = text(file)
    const own = have !== undefined && isOwnCheck(have)
    const app = isMacAppHome(a.home, a.userHome)
    const want = app ? readDesktopSettings(desktopJsonPath(a.userHome))?.ownCheck : undefined
    if (have !== undefined && !own) return runGuardsRefresh({ home: a.home, checkout, bun }, [], io)
    if (own && want === false) {
      // the rules file stays while a running session still checks it (collectRules)
      rmSync(file, { force: true })
      collectRules(a.home)
      io.out(`${REFRESH_LINE} changed settings`)
      return 0
    }
    if (!own && want !== true) return failed('not-installed')
    const dir = guardsDir(a.home)
    ensureDir(dir)
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.uid !== process.getuid?.()) return failed('unsafe')
    chmodSync(dir, 0o700)
    // never a program a session could have put into the Talos home
    if (`${bun}/`.startsWith(`${real(a.home)}/`) || `${checkout}/`.startsWith(`${real(a.home)}/`))
      return failed('unsafe')
    const cfg = buildOwnConfig({
      home: a.home,
      checkout,
      userHome: a.userHome,
      claudeHome: a.claudeHome ?? claudeConfigDir(a.userHome, process.env.CLAUDE_CONFIG_DIR),
    })
    const files = guardFiles(cfg, bun, a.home)
    const rulesSame = text(files.rulesFile) === files.rules
    rmSync(join(dir, HOOK_SILENT_MARK), { recursive: true, force: true })
    // the rules first, complete on disk, then the settings that name them
    if (!rulesSame) writeDurable(files.rulesFile, files.rules)
    if (have !== files.settings) writeDurable(file, files.settings)
    collectRules(a.home)
    // named as `guards refresh` names it: the Mac app tells a Bun that moved from a refresh that failed (SupervisorGuardsRefresh.swift)
    const moved = have !== undefined && ownCheckBun(have) !== bun
    const what = [...(rulesSame ? [] : ['rules']), ...(moved ? ['bun'] : [])].join(' ') || 'settings'
    io.out(rulesSame && have === files.settings ? `${REFRESH_LINE} unchanged` : `${REFRESH_LINE} changed ${what}`)
    return 0
  } catch (e) {
    io.err((e as Error).message)
    return failed('unsafe')
  }
}

/** Before Main starts inside Talos: the installed guards or the smaller check, from this version and with this program's own Bun. */
export function refreshForMain(
  home: string,
  userHome: string,
  d: { audit: (event: string, fields?: Record<string, string>) => void; tell: (line: string) => void },
  a: Partial<Where> = {},
): void {
  if (!isMacAppHome(home, userHome)) return
  const lines: string[] = []
  const code = syncGuards({ home, userHome, ...a }, { out: (l) => lines.push(l), err: () => {} })
  const said = (lines[0] ?? '').slice(REFRESH_LINE.length + 1)
  if (code === 0) {
    if (said !== 'unchanged') d.audit('guards_refreshed', { changed: said.replace(/^changed /, '') })
  } else if (said !== 'refused not-installed') {
    d.audit('guards_refresh_failed', { why: said.replace(/^refused /, '') })
    if (said !== 'refused busy') d.tell(NOT_UPDATED_LINE)
  }
}

/** `talos-app guards refresh`, for the home this CLI runs for. */
export function cmdGuards(env: { home: string; userHome?: string }, args: string[], io: Out): number {
  if (args[0] !== 'refresh') {
    io.err('usage: talos-app guards refresh')
    return 2
  }
  if (args.length > 1)
    return runGuardsRefresh({ home: env.home, checkout: CHECKOUT, bun: currentBun() }, args.slice(1), io)
  return syncGuards({ home: env.home, userHome: env.userHome ?? homedir() }, io)
}
