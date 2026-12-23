// gate-reads: apps/mobile/* scripts/ci-local/jobs-swift.sh
// Push-notification regression tests, shell and repo side. Each test pins a bug that was found and fixed. The Swift below imports UIKit, so `swift test` cannot reach it;
// these read the source the same way config.test.ts does. They pin the behaviour named in each finding, not one exact fix.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { withoutComments } from './swift-source'

const ROOT = new URL('..', import.meta.url)
const REPO = fileURLToPath(new URL('../../..', import.meta.url))
const read = (f: string) => readFileSync(new URL(f, ROOT), 'utf8')

describe('I5-L5 git never holds the APNs key', () => {
  it('L5 the AuthKey_XXXXXXXXXX.p8 that docs/IOS-PUSH.md has the owner download is gitignored', () => {
    const r = spawnSync('git', ['check-ignore', '-q', 'apps/mobile/ios/AuthKey_ABCDE12345.p8'], { cwd: REPO })
    expect(r.status).toBe(0)
  })
})

describe('I5-L7 which APNs host the app reports', () => {
  it('L7 env comes from how the build was signed (the provisioning profile), not from the Swift DEBUG flag', () => {
    // A Release configuration signed for development is a sandbox token reported as production: BadDeviceToken, deleted.
    // PushCore.environment is covered by PushCoreTests; here the token that is reported must come from it.
    const plugin = withoutComments(read('ios/App/App/Plugins/TalosPush.swift'))
    expect(plugin).toMatch(/"env": PushCore\.environment\(provisioningProfile: Self\.provisioningProfile\)/)
    expect(plugin).not.toMatch(/#if DEBUG|isDebug/)
  })
})
