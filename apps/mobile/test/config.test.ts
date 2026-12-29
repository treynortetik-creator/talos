// gate-reads: apps/mobile/*
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildConfig, relayOrigin } from '../capacitor.config'
import { swiftBody, withoutComments } from './swift-source'

const ROOT = new URL('..', import.meta.url)

describe('capacitor config', () => {
  it('takes the relay origin only from TALOS_RELAY_URL', () => {
    const cfg = buildConfig({ TALOS_RELAY_URL: 'https://relay.example.test' })
    expect(cfg.ios?.handleApplicationNotifications).toBe(false)
    expect(cfg.server?.url).toBe('https://relay.example.test')
    expect(cfg.server?.cleartext).toBeUndefined()
    expect(cfg.server?.errorPath).toBe('offline.html')
    expect(cfg.server?.allowNavigation).toEqual(['relay.example.test'])
  })

  it('rejects http (except loopback), credentials and garbage', () => {
    expect(() => relayOrigin('http://relay.example.test')).toThrow()
    expect(() => relayOrigin(`https://user:pw${'@'}relay.example.test`)).toThrow()
    expect(() => relayOrigin('not a url')).toThrow()
    expect(() => relayOrigin('javascript:alert(1)')).toThrow()
    expect(relayOrigin('http://localhost:8787')).toBe('http://localhost:8787')
    expect(() => relayOrigin('https://relay.example.test/x')).toThrow()
    expect(() => relayOrigin('https://relay.example.test/?q=1')).toThrow()
    expect(buildConfig({ TALOS_RELAY_URL: 'http://localhost:8787', TALOS_DEV_CLEARTEXT: '1' }).server?.cleartext).toBe(
      true,
    )
  })

  it('does not allow exceptions to App Transport Security', () => {
    const plist = readFileSync(new URL('ios/App/App/Info.plist', ROOT), 'utf8')
    expect(plist).not.toMatch(/NSAllowsArbitraryLoads|NSExceptionDomains|NSAllowsArbitraryLoadsInWebContent/)
  })

  it('share extension: no URL scheme, keychain group from the team prefix, no relay taken from JS', () => {
    const yml = readFileSync(new URL('ios/App/project.yml', ROOT), 'utf8')
    expect(yml).not.toMatch(/CFBundleURLTypes/)
    expect(yml).toMatch(/keychain-access-groups: \["\$\(AppIdentifierPrefix\)app\.talos\.shared"\]/)
    expect(yml).not.toMatch(/DEVELOPMENT_TEAM|aps-environment/)
    const plugin = readFileSync(new URL('ios/App/App/Plugins/TalosShare.swift', ROOT), 'utf8')
    expect(plugin).toMatch(/TalosPluginGate\.allows\(bridge\)/)
    expect(plugin).not.toMatch(/getString\("relay"\)|getString\("url"\)/)
    expect(plugin).not.toMatch(/@objc func (getToken|readToken|token)\b/)
    const store = readFileSync(new URL('ios/TalosShareShared/KeychainTokenStore.swift', ROOT), 'utf8')
    expect(store).not.toMatch(/print\(|NSLog|os_log|CAPLog/)
  })

  it('every method the page can call on the push plugin opens with the gate', () => {
    const plugin = withoutComments(readFileSync(new URL('ios/App/App/Plugins/TalosPush.swift', ROOT), 'utf8'))
    const names = [...plugin.matchAll(/CAPPluginMethod\(name: "(\w+)"/g)].map((m) => m[1])
    expect(names).toContain('clearDelivered')
    for (const n of names) {
      // the first statement, so nothing runs before the gate says yes
      expect(swiftBody(plugin, `@objc func ${n}(`), n).toMatch(
        /^\s*guard TalosPluginGate\.allows\(bridge\) else \{ return call\.reject\(/,
      )
    }
  })

  it('sign-out and text off take opened words off the screen: clearGrant removes only notifications the extension marked', () => {
    const plugin = withoutComments(readFileSync(new URL('ios/App/App/Plugins/TalosPush.swift', ROOT), 'utf8'))
    const body = swiftBody(plugin, '@objc func clearGrant(')
    // the keys go first, then the marked notifications, picked by the tested matcher (PushCoreTests)
    expect(body).toMatch(
      /NativeKeyStore\.clearAll\(keyId: keyId\)\s*removeDelivered\(\s*pick: \{ delivered in\s*PushCore\.identifiersShowingText\(/,
    )
  })
})
