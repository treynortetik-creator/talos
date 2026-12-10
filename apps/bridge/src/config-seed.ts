// The first config.json of an install: what `talos-app init` writes, and what the supervisor writes when SDK Main starts on a home
// that has none (a first run that skipped init). An existing file is never touched.
import {
  closeSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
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
  test: { beforePublish?: () => void; fs?: Partial<SeedFs> } = {},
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
  if (!isDir)
    throw new Error(
      `the Talos folder ${home} does not exist: create it, or point TALOS_APP_HOME at the folder Talos is installed in`,
    )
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
  return publishNew(file, `${JSON.stringify(checked.config, null, 2)}\n`, { ...realFs, ...test.fs })
}

/** The file calls publishing makes, so a test can fail one the way a home without hard links or a full disk does. */
export type SeedFs = {
  link: (from: string, to: string) => void
  write: (fd: number, text: string) => void
}
const realFs: SeedFs = { link: linkSync, write: (fd, text) => void writeSync(fd, text) }

/** Link errors of a home that cannot hard-link (exFAT, some SMB and FUSE mounts): the name is then taken by a rename instead. */
const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'])

/**
 * Whole file or none, and never over anything: written aside, then hard-linked into place (a link refuses a name that is taken,
 * a dangling link too). Where the home cannot hard-link, the fallback is a rename after a look at the name (`present`): the
 * look and the rename are two steps, so a seeder that creates the file between them is overwritten by an equal first config.
 * That small race is accepted (the old rename path had it too); a rename has no no-overwrite form on Node. The temp file
 * goes in every path.
 */
function publishNew(file: string, text: string, fs: SeedFs): boolean {
  const tmp = join(dirname(file), `.${Math.random().toString(36).slice(2)}.seed.tmp`)
  const fd = openSync(tmp, 'wx', 0o600)
  let renamed = false
  try {
    try {
      fs.write(fd, text)
    } finally {
      closeSync(fd)
    }
    try {
      fs.link(tmp, file)
      return true
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'EEXIST') return false // the other seeder won: its file stays
      if (!code || !NO_HARD_LINKS.has(code)) throw e
    }
    if (present(file)) return false
    renameSync(tmp, file)
    renamed = true
    return true
  } finally {
    if (!renamed) {
      try {
        unlinkSync(tmp)
      } catch {
        // already gone
      }
    }
  }
}
