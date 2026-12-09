// The first config.json of an install: what `talos-app init` writes, and what the supervisor writes when SDK Main starts on a home
// that has none (a first run that skipped init). An existing file is never touched.
import { closeSync, linkSync, lstatSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isIanaZone } from '@talos-app/protocol'
import { parseConfig } from './config-file.ts'
import { REPO_DIR } from './version.ts'

export function systemTimezone(): string {
  const z = Intl.DateTimeFormat().resolvedOptions().timeZone
  return z && isIanaZone(z) ? z : 'UTC'
}

const present = (path: string): boolean => {
  try {
    lstatSync(path) // a link of any kind counts, a dangling one too: the owner's link is never replaced
    return true
  } catch {
    return false
  }
}

/**
 * Writes `config.json` from the example when the file is missing; returns whether it did. `sdkDefault` is the new install's SDK
 * default (an upgrade that keeps what it had passes false); `permission_relay` starts on, so tool prompts are approval cards.
 */
export function seedConfig(
  file: string,
  o: { which?: string; sdkDefault: boolean; nowMs: number },
  test: { beforePublish?: () => void } = {},
): boolean {
  if (present(file)) return false
  // the folder is the owner's to make (init does, Join does): a mistyped or stale home is refused, never created and seeded
  const home = dirname(file)
  let isDir = false
  try {
    isDir = statSync(home).isDirectory()
  } catch {
    // not there
  }
  if (!isDir) throw new Error(`the Talos folder ${home} does not exist`)
  const example = JSON.parse(
    readFileSync(join(REPO_DIR, 'examples', `config.${o.which ?? 'default'}.json`), 'utf8'),
  ) as Record<string, unknown>
  const now = new Date(o.nowMs).toISOString()
  const cfg = {
    ...example,
    timezone: systemTimezone(),
    ...(o.sdkDefault ? { sdk_default: true } : {}),
    permission_relay: true,
    threads: (example.threads as Array<Record<string, unknown>>).map((t) => ({ ...t, created_at: now })),
  }
  const checked = parseConfig(cfg)
  if (!checked.ok) throw new Error(`example config invalid: ${checked.message}`)
  test.beforePublish?.()
  return publishNew(file, `${JSON.stringify(checked.config, null, 2)}\n`)
}

/** Whole file or none, and never over anything: written aside, then hard-linked into place (a link refuses a name that is taken, a dangling link too). */
function publishNew(file: string, text: string): boolean {
  const tmp = join(dirname(file), `.${Math.random().toString(36).slice(2)}.seed.tmp`)
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    writeSync(fd, text)
  } finally {
    closeSync(fd)
  }
  try {
    linkSync(tmp, file)
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false // the other seeder won: its file stays
    throw e
  } finally {
    unlinkSync(tmp)
  }
}
