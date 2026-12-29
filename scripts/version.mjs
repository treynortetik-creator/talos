// The one build-time version. Order: APP_VERSION, the deploy platform's commit sha, the archive stamp or `git describe` (never an archive/* tag: those mark removed features), root package.json.
// Prints the version when run directly; build scripts import `buildVersion`.
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

export function buildVersion() {
  const env = process.env.APP_VERSION?.trim()
  if (env) return env
  const sha = process.env.RAILWAY_GIT_COMMIT_SHA?.trim()
  if (sha) return sha.slice(0, 7)
  try {
    const cwd = fileURLToPath(new URL('..', import.meta.url))
    if (!lstatSync(new URL('../.git', import.meta.url), { throwIfNoEntry: false })) {
      // The relay Docker build copies this script without the bridge.
      const { releaseCheckout } = createRequire(import.meta.url)('../apps/bridge/src/source-stamp.ts')
      const stamp = releaseCheckout(cwd)
      if (stamp) return stamp.gitSha.slice(0, 7)
    } else {
      const out = execFileSync('git', ['describe', '--tags', '--exclude=archive/*', '--always', '--dirty'], {
        cwd,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .toString()
        .trim()
      if (out) return out
    }
  } catch {
    // no git (a Docker build context has none): fall through
  }
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  return pkg.version ?? 'dev'
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(buildVersion())
