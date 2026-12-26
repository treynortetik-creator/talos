// The login shell's environment as the Mac app writes it for the bridge (<home>/sdk-host/login-env.json, see sdk-mac-host.ts): a JSON object
// of strings. It holds secrets: never logged or audited.
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { processEnv } from './launch-env.ts'

export const SDK_HOST_DIR = 'sdk-host'
export const LOGIN_ENV_FILE = 'login-env.json'
export const sdkHostDir = (home: string): string => join(home, SDK_HOST_DIR)

export const plainRead = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}
/** The file's permission bits (a plain file only, never a link), or null. */
export const plainModeOf = (p: string): number | null => {
  try {
    const st = lstatSync(p)
    return st.isFile() ? st.mode & 0o777 : null
  } catch {
    return null
  }
}

/** What the file holds; null: not there, not readable, or readable by others. */
export function loginEnvIn(
  file: string,
  o: { read?: typeof plainRead; modeOf?: typeof plainModeOf; wrongMode?: (mode: string) => void } = {},
): Record<string, string> | null {
  // only the owner may read it (0600), and it is a plain file; else it is as good as not read
  const mode = (o.modeOf ?? plainModeOf)(file)
  if (mode === null || (mode & 0o077) !== 0) {
    if (mode !== null) o.wrongMode?.(mode.toString(8))
    return null
  }
  const text = (o.read ?? plainRead)(file)
  if (text === null) return null
  try {
    const got: unknown = JSON.parse(text)
    if (!got || typeof got !== 'object' || Array.isArray(got)) return null
    const entries = Object.entries(got)
    if (!entries.every(([, v]) => typeof v === 'string')) return null
    return Object.fromEntries(entries) as Record<string, string>
  } catch {
    return null
  }
}

/** The login shell's environment as far as this process can know it: the file's, else its own. */
export const loginEnvOf = (home: string): Record<string, string> =>
  loginEnvIn(join(sdkHostDir(home), LOGIN_ENV_FILE)) ?? processEnv()
