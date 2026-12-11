import type { Check } from './doctor-checks.ts'
import type { readReadiness } from './readiness.ts'
import { sdkPackageVersion } from './sdk-thread/checks.ts'

export function readinessChecks({
  claude,
  account,
  mainRuntime,
  connectionWarning,
  tmux,
}: Awaited<ReturnType<typeof readReadiness>>): Check[] {
  const checks: Check[] = []
  const add = (level: Check['level'], name: string, detail: string) => checks.push({ level, name, detail })
  if (!claude.found)
    add('FAIL', 'Claude Code', 'not found. Install Claude Code or check Main’s configured Claude path.')
  else if (!claude.version) add('warn', 'Claude Code', 'found, but could not read its version')
  else add(claude.tooOld ? 'FAIL' : 'ok', 'Claude Code', `${claude.version} (needs ${claude.minVersion} or newer)`)

  if (account.signedIn === null) add('warn', 'Claude account', 'could not check sign-in')
  else if (!account.signedIn)
    add('FAIL', 'Claude account', 'signed out. Run `claude auth login` and sign in with your paid Claude subscription.')
  else {
    const sources = `token source: ${account.tokenSource ?? 'unknown'}, provider: ${account.apiProvider ?? 'unknown'}`
    add(
      account.problem ? 'FAIL' : 'ok',
      'Claude account',
      `${account.planLabel ?? 'signed in'} (${sources})${account.problem ? `. ${account.problem}` : ''}`,
    )
  }
  add(mainRuntime ? 'ok' : 'warn', 'Main runtime', mainRuntime ?? 'could not read Main’s supervisor configuration')
  if (connectionWarning) add('warn', 'Main’s connections', connectionWarning)
  const sdk = sdkPackageVersion('version')
  add(
    sdk ? 'ok' : 'FAIL',
    'Claude Agent SDK version',
    sdk ?? 'could not read the installed SDK version. Run pnpm install.',
  )
  add(tmux.found ? 'ok' : 'warn', 'tmux (optional)', tmux.found ? 'found' : 'not found')
  return checks
}
