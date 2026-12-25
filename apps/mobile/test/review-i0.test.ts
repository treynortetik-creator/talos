// gate-reads: apps/mobile/*
// Regression tests for the iOS shell. Source-level checks: the Swift side needs a simulator to run.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { swiftBody, withoutComments } from './swift-source'

const ROOT = new URL('..', import.meta.url)
const read = (p: string) => readFileSync(new URL(p, ROOT), 'utf8')
const gate = () => {
  const src = withoutComments(
    read('ios/App/App/TalosBridgeViewController.swift') + read('ios/App/App/WebViewGuards.swift'),
  )
  const start = src.indexOf('final class NavigationGate')
  expect(start, 'NavigationGate exists').toBeGreaterThan(-1)
  return src.slice(start)
}

describe('I14: native paths the bridge wrapper does not cover', () => {
  // Capacitor 8.5.3 WebViewDelegationHandler.swift:271-305 answers prompt() payloads {"type":"CapacitorCookies.get"},
  // {"type":"CapacitorCookies.set","domain":…,"action":"<Set-Cookie>"} natively, for ANY frame, with no plugin-enabled
  // check. NavigationGate forwards that selector untouched (forwardingTarget), so it bypasses GuardedMessageHandler.
  it('NavigationGate answers the prompt() side channel itself: only the trusted frame reaches Capacitor, every other frame gets the cancelled answer', () => {
    const src = gate()
    const body = swiftBody(src, 'runJavaScriptTextInputPanelWithPrompt prompt')
    expect(body).toMatch(
      /guard !BridgeGuard\.blocksPrompt\(prompt\), promptChannelAllowed\(frame, webView\),[^\n]*\n\s*else \{ return completionHandler\(nil\) \}/,
    )
    // the forward to Capacitor comes only after that guard
    expect(body.indexOf('promptChannelAllowed(frame')).toBeGreaterThan(-1)
    expect(body.indexOf('promptChannelAllowed(frame')).toBeLessThan(body.indexOf('ui.webView?('))
    // and the decision is the same one the bridge uses (BridgeGuard, covered by WebViewDecisionTests)
    expect(swiftBody(src, 'func promptChannelAllowed')).toMatch(/guardian\.allowsPromptChannel\(/)
  })

  // Capacitor 8.5.3 WebViewDelegationHandler.swift:50-58 grants camera/mic capture to every origin and frame
  // (decisionHandler(.grant)). The shell declares no microphone key any more and the gate always refuses camera and
  // microphone (voice input archived, docs/archived/voice.md); motion is decided by the trusted frame.
  it('NavigationGate decides media-capture and motion permission itself and never hands it to Capacitor', () => {
    const src = gate()
    const expected: Record<string, RegExp> = {
      requestMediaCapturePermissionFor: /decisionHandler\(\.deny\)/,
      requestDeviceOrientationAndMotionPermissionFor:
        /decisionHandler\(devicePermission\(frame, webView\) == \.grant \? \.grant : \.deny\)/,
    }
    for (const [marker, decision] of Object.entries(expected)) {
      const body = swiftBody(src, marker)
      expect(body, marker).toMatch(decision)
      expect(body, marker).not.toMatch(/inner|\bui\b/)
    }
    expect(swiftBody(src, 'requestMediaCapturePermissionFor')).not.toMatch(/\.grant/)
    expect(swiftBody(src, 'func devicePermission')).toMatch(/guardian\.devicePermission\(/)
  })
})

describe('Info.plist covers what the web app actually uses', () => {
  it('has no ATS exception', () => {
    const plist = read('ios/App/App/Info.plist')
    expect(plist).not.toMatch(/NSAllowsArbitraryLoads|NSExceptionDomains|NSAllowsArbitraryLoadsInWebContent/)
  })
})
