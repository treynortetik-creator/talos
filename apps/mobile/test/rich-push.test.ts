// gate-reads: apps/mobile/*
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { swiftBody, withoutComments } from './swift-source'

const ROOT = new URL('../', import.meta.url)
const read = (f: string) => readFileSync(new URL(f, ROOT), 'utf8')

describe('rich notifications: native wiring', () => {
  it('keeps downloaded APNs signing keys out of git', () => {
    const result = spawnSync('git', ['check-ignore', '-q', 'ios/AuthKey_ABCDE12345.p8'], { cwd: ROOT })
    expect(result.status).toBe(0)
  })

  it('push keys stay on this device and the extension never logs or sends them', () => {
    const svc = read('ios/TalosPushExtension/NotificationService.swift')
    const keys = read('ios/TalosPushShared/NativeKeyStore.swift')
    for (const [name, src] of [
      ['service', svc],
      ['keys', keys],
    ] as const) {
      expect(src, name).not.toMatch(/URLSession|URLRequest|print\(|NSLog|os_log|Logger\(/)
    }
    // the keys are device-bound and readable while locked, and live in the shared group only
    expect(keys).toMatch(/kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly/)
    expect(keys).toMatch(/kSecAttrAccessGroup: group/)
  })

  it('checks preview visibility before dispatching a notification approval', () => {
    const plugin = withoutComments(read('ios/App/App/Plugins/TalosPush.swift'))
    const receive = swiftBody(plugin, 'didReceive response: UNNotificationResponse')
    expect(receive).toContain(
      'PushCore.approvalGate(identifier: response.actionIdentifier, previews: settings.showPreviewsSetting)',
    )
    const extension = withoutComments(read('ios/TalosPushExtension/NotificationService.swift'))
    expect(extension).toMatch(
      /if !PushCore\.canApprove\(previews: settings\.showPreviewsSetting\) \{\s*delivered\.categoryIdentifier = reviewCategory/,
    )
  })
})
