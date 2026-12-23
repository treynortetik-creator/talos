// The `chronos doctor` command a fix text tells the owner to type (#2039). Nothing puts a bare `chronos` on PATH, so the text names
// the program by its path: the Chronos this bridge really talks to (the adapter says which, with its config when it is not the
// default), else the bundled one in this checkout on a Mac, or the copy `install.sh` makes on Linux.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { REPO_DIR } from '../version.ts'

const quoted = (p: string) => (/^[\w./~@%+=:,-]+$/.test(p) ? p : `"${p.replace(/(["\\$`])/g, '\\$1')}"`)

let known: { bin: string; config: string | undefined } | null = null

/** The adapter's own Chronos (`bin`, `config`), so the fix text names the copy that runs. null, or a bare name: back to the defaults. */
export function noteChronos(bin: string | null, config?: string): void {
  known = bin && isAbsolute(bin) ? { bin, config } : null
}

/** The command line (without backticks) that runs `chronos doctor` on this kind of computer. */
export function doctorCommand(host: 'mac' | 'linux'): string {
  const bin =
    known?.bin ??
    (host === 'mac' ? join(REPO_DIR, 'apps', 'chronos', 'bin', 'chronos') : '~/.local/share/chronos/bin/chronos')
  const cfg = known?.config ? `CHRONOS_CONFIG=${quoted(known.config)} ` : ''
  return `${cfg}${quoted(bin)} doctor`
}

/**
 * A text with every `talos-app ...` command in it named by the path of the wrapper the installer wrote: its folder is often not on
 * the PATH of a new Terminal (#1629). Left as it is when no wrapper is in either folder.
 */
export function withTalosAppPath(text: string, home: string = homedir()): string {
  const dir = ['.local/bin', '.bun/bin'].find((d) => existsSync(join(home, d, 'talos-app')))
  return dir ? text.replaceAll('`talos-app ', `\`~/${dir}/talos-app `) : text
}
