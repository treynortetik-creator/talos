// The `chronos doctor` command a fix text tells the owner to type (#2039). Nothing puts a bare `chronos` on PATH, so the text names
// the program by its path: the Chronos this bridge really talks to (the adapter says which, with its config when it is not the
// default), else the bundled one in this checkout on a Mac, or the copy `install.sh` makes on Linux.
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
