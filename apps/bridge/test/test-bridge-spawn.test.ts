import { describe, expect, test } from 'bun:test'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { bridgeChildEnv } from '@talos-app/testkit'

const REPO = resolve(import.meta.dir, '..', '..', '..')
const BRIDGE = ['bun', 'run', join(REPO, 'apps', 'bridge', 'src', 'server.ts')]

describe('bridgeChildEnv', () => {
  test('a caller that asks for the real home as HOME is refused', () => {
    expect(() => bridgeChildEnv(BRIDGE, { HOME: userInfo().homedir })).toThrow(/real home/)
  })
})
