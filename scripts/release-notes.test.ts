// What a Mac release says is new: the highlights made from CHANGELOG.md, and the release page release-publish.sh writes with them.
// gate-reads: apps/desktop/scripts/release-publish.sh apps/desktop/scripts/release-notes.ts packages/protocol/src/release-manifest.ts scripts/check-no-personal.sh
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { releaseHighlights } from '../apps/desktop/scripts/release-notes.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const OLD = `# Changelog

## The Mac app says version 1.4.0

- The entries below are new in this version.

## Expired cards

- An expired card now says why it expired.
`
const NEW = `# Changelog

## Snooze on Home

- Snooze now works on a thread that is still working. Before, Snooze did nothing (#12, #13).

## The Mac app says version 1.5.0

- The entries below, down to version 1.4.0, are new in this version.

## Restart your agent from Home

- When your agent is disconnected, Home can now restart it (part of #14).

## Moving a folder

- \`talos-app memory set-root\` now changes the folder you named (#15).
${OLD.slice('# Changelog\n'.length)}`

describe('the highlights of a release', () => {
  it('names what is new since the last release, new abilities first, and counts the rest', () => {
    expect(releaseHighlights(OLD, NEW)).toBe(
      [
        '- **Restart your agent from Home.** When your agent is disconnected, Home can now restart it.',
        '- **Snooze on Home.** Snooze now works on a thread that is still working.',
        '',
        'Plus 1 more fix or improvement.',
      ].join('\n'),
    )
  })

  /** The page of a release with just this one change. */
  const page = (label: string, text: string) =>
    releaseHighlights('# Changelog\n', `# Changelog\n\n## ${label}\n\n- ${text}\n`)
})

describe('release-publish.sh', () => {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Owner',
    GIT_AUTHOR_EMAIL: 'owner@example.com',
    GIT_COMMITTER_NAME: 'Owner',
    GIT_COMMITTER_EMAIL: 'owner@example.com',
  }
  const publicSha = 'a'.repeat(40)

  /** A copy of the release scripts that pins no key, in a repo with two releases, and a gh that answers for both. */
  function world() {
    const d = mkdtempSync(join(tmpdir(), 'talos-release-notes-'))
    dirs.push(d)
    const tree = join(d, 'tree')
    const git = (...args: string[]) => {
      const r = spawnSync('git', ['-C', tree, ...args], { env, encoding: 'utf8' })
      if (r.status !== 0) throw new Error(r.stderr)
      return r.stdout.trim()
    }
    mkdirSync(join(tree, 'packages/protocol'), { recursive: true })
    cpSync(join(ROOT, 'apps/desktop/scripts'), join(tree, 'apps/desktop/scripts'), { recursive: true })
    cpSync(join(ROOT, 'packages/protocol/src'), join(tree, 'packages/protocol/src'), { recursive: true })
    cpSync(join(ROOT, 'packages/protocol/package.json'), join(tree, 'packages/protocol/package.json'))
    symlinkSync(join(ROOT, 'packages/protocol/node_modules'), join(tree, 'packages/protocol/node_modules'))
    symlinkSync(join(ROOT, 'scripts'), join(tree, 'scripts'))
    const manifestTs = join(tree, 'packages/protocol/src/release-manifest.ts')
    const pinned = /export const RELEASE_KEYS: readonly ReleaseKey\[\] = \[[\s\S]*?\n\]\n/
    const src = readFileSync(manifestTs, 'utf8')
    expect(src).toMatch(pinned)
    writeFileSync(manifestTs, src.replace(pinned, 'export const RELEASE_KEYS: readonly ReleaseKey[] = []\n'))
    git('init', '-q', '-b', 'main')
    const commit = (text: string) => {
      writeFileSync(join(tree, 'CHANGELOG.md'), text)
      git('add', 'CHANGELOG.md')
      git('commit', '-qm', 'changelog')
      return git('rev-parse', 'HEAD')
    }
    const before = commit(OLD)
    const source = commit(NEW)

    const out = join(d, 'out')
    mkdirSync(out)
    const zip = 'Talos-1.5.0-universal.zip'
    const sha = createHash('sha256').update('zip bytes').digest('hex')
    writeFileSync(join(out, zip), 'zip bytes')
    writeFileSync(join(out, `${zip}.sha256`), `${sha}  ${zip}\n`)
    writeFileSync(join(out, 'latest.json.sig'), 'unused: the copy pins no key')
    const dmg = 'Talos-1.5.0-universal.dmg'
    const dmgSha = createHash('sha256').update('image bytes').digest('hex')
    writeFileSync(join(out, dmg), 'image bytes')
    writeFileSync(join(out, `${dmg}.sha256`), `${dmgSha}  ${dmg}\n`)
    writeFileSync(
      join(out, 'Talos-1.5.0-universal.manifest.json'),
      JSON.stringify({ source_sha: source, dmg, dmg_sha256: dmgSha }),
    )
    writeFileSync(
      join(out, 'latest.json'),
      JSON.stringify({
        git_sha: publicSha,
        kid: '6525d5cf268c7497',
        min_app_version: '1.0.0',
        published_at: '2026-11-14T20:00:00Z',
        size: 9,
        tag: 'v1.5.0',
        team_id: 'ABCDE12345',
        v: 1,
        version: '1.5.0',
        zip_name: zip,
        zip_sha256: sha,
        zip_url: `https://example.com/v1.5.0/${zip}`,
      }),
    )

    const bin = join(d, 'bin')
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'gh'),
      `#!/bin/bash
case "$*" in
  "api user "*) echo treynortetik-creator ;;
  *"/commits/v1.5.0 --jq .sha") echo ${publicSha} ;;
  *"/commits/${publicSha} --jq .commit.message") printf 'Snapshot\\n\\nTalos-Source: ${source}\\n' ;;
  *"/releases/latest --jq .tag_name") [ -z "$GH_LATEST_ERROR" ] || { echo "$GH_LATEST_ERROR" >&2; exit 1; }; echo "$GH_LATEST" ;;
  *"/commits/v1.4.0 --jq .commit.message") printf 'Snapshot\\n\\nTalos-Source: %s\\n' "$GH_BEFORE" ;;
  *"/statuses?"*) for j in check mod image desktop mobile; do printf 'local-ci/%s\\tsuccess\\tpassed on box (release)\\n' $j; done ;;
  "release view"*) exit 1 ;;
  "release create"*) while [ $# -gt 0 ]; do [ "$1" != --notes-file ] || cp "$2" "$GH_PAGE"; shift; done ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 },
    )
    const page = join(d, 'page.md')
    /** `gh` changes what GitHub says: GH_BEFORE (the commit of the last release), GH_LATEST (its tag), GH_LATEST_ERROR. */
    return (gh: Record<string, string> = {}, ...args: string[]) => {
      const r = spawnSync(
        'bash',
        [
          join(tree, 'apps/desktop/scripts/release-publish.sh'),
          'v1.5.0',
          '--dir',
          out,
          '--ci-repo',
          'owner/private',
          ...args,
        ],
        {
          env: {
            ...env,
            PATH: `${bin}:${process.env.PATH}`,
            GH_BEFORE: before,
            GH_LATEST: 'v1.4.0',
            GH_LATEST_ERROR: '',
            GH_PAGE: page,
            ...gh,
          },
          encoding: 'utf8',
        },
      )
      return { line: `${r.stdout}${r.stderr}`.trim(), page: r.status === 0 ? readFileSync(page, 'utf8') : '' }
    }
  }

  it('puts the highlights on the release page, and keeps to the owner’s own words when given', () => {
    const publish = world()
    const made = publish()
    expect(made.line).toBe('release 1.5.0: ok')
    expect(made.page).toContain(`## What’s new\n\n${releaseHighlights(OLD, NEW)}\n\n`)
    expect(made.page).toMatch(/^Talos 1\.5\.0 for Mac\n/)

    const words = join(dirs.at(-1) as string, 'words.txt')
    writeFileSync(words, 'Faster start.\n')
    const own = publish(undefined, '--summary-file', words)
    expect(own.page).toContain('\n\nFaster start.\n\n')
    expect(own.page).not.toContain('Snooze')
  })
})
