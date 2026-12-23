// gate-reads: apps/mobile/* assets/brand/talos-icon-1024.png
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { swiftBody, withoutComments } from './swift-source'

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const REPO = fileURLToPath(new URL('../../../', import.meta.url)) // not .pathname: that keeps %20 and, on Windows, a /C:
const APP = 'ios/App/App'

describe('D3: offline page retry is native', () => {
  it('the view controller intercepts the same scheme the page links to, and retries on tap, network return and foreground', () => {
    const swift = read('ios/BridgeGuard/Sources/BridgeGuard/ShellPolicy.swift')
    expect(swift).toContain('retryScheme = "talos-retry"')
    const vc = withoutComments(read(`${APP}/TalosBridgeViewController.swift`) + read(`${APP}/WebViewGuards.swift`))
    // a tap is decided by BridgeGuard.allowsRetry (ShellPolicyTests), acted on, and never loaded
    expect(swiftBody(vc, 'decidePolicyFor navigationAction')).toMatch(
      /if let url = navigationAction\.request\.url, BridgeGuard\.isRetryURL\(url\) \{\s*if guardian\.allowsRetry\(url: url, isMainFrame: navigationAction\.sourceFrame\.isMainFrame, currentURL: webView\.url\) \{\s*retry\(\)\s*\}\s*decisionHandler\(\.cancel\)\s*return/,
    )
    expect(vc).toMatch(/retry: \{ \[weak self\] in self\?\.retryIfNeeded\(tapped: true\) \}/)
    // network return (only a satisfied path) and coming to the front both go through the same retry
    const triggers = swiftBody(vc, 'private func startRetryTriggers')
    // coming to the front: the offline page or a blank view is retried first; the page is then checked either way
    // (WebViewRevival), and brought back only when it is dead or stuck
    expect(triggers).toMatch(
      /UIApplication\.didBecomeActiveNotification[\s\S]*?self\?\.retryIfNeeded\(\)\s*self\?\.revival\?\.appDidForeground\(\)/,
    )
    // leaving the front voids a check that is waiting for an answer
    expect(triggers).toMatch(
      /willResignActiveNotification, UIApplication\.didEnterBackgroundNotification[\s\S]*?revival\?\.cancel\(\)/,
    )
    expect(triggers).toMatch(
      /let satisfied = path\.status == \.satisfied\s*DispatchQueue\.main\.async \{\s*self\?\.pathGate\.update\(satisfied: satisfied\)\s*guard satisfied else \{ return \}\s*self\?\.retryIfNeeded\(\)\s*self\?\.runAttest\(\.network\)\s*\}/,
    )
    expect(triggers).toMatch(/monitor\.start\(queue:/)
    // Capacitor's reload for a terminated web process still runs: the shell forwards the callback after resetting audio
    expect(swiftBody(vc, 'func webViewWebContentProcessDidTerminate')).toMatch(
      /pageDidReset\(\)\s*\(inner as\? WKNavigationDelegate\)\?\.webViewWebContentProcessDidTerminate\?\(webView\)/,
    )
    // the retry reloads only when the web view is not on a relay page (needsRetry, ShellPolicyTests)
    expect(swiftBody(vc, 'private func retryIfNeeded')).toMatch(
      /tapped \|\| showingFallback,\s*guardian\.needsRetry\(currentURL: webView\.url\)/,
    )
  })
})

describe('D6: files go through the download path', () => {
  const viewer = read(`${APP}/MediaViewerController.swift`)
  it('lives in its own file, still bridge-less', () => {
    expect(viewer).toContain('WKUserContentController()')
    expect(viewer).not.toContain('name: "bridge"')
  })
})

describe('the media viewer closes with an X, never a swipe (the owner, 2026-11-14)', () => {
  // A card (the default) closes on a swipe down, which fought every scroll of a long HTML page. Over full screen has no
  // swipe either and, unlike full screen, keeps the shell's web view in the window (a live call, the stuck-page rebuild).
  it('is presented over full screen, so no swipe closes it and the shell stays in the window', () => {
    const vc = withoutComments(read(`${APP}/TalosBridgeViewController.swift`) + read(`${APP}/WebViewGuards.swift`))
    expect(vc).toMatch(
      /UINavigationController\(rootViewController: viewer\)[\s\S]{0,400}?modalPresentationStyle = \.overFullScreen/,
    )
    expect(vc).toContain('modalPresentationCapturesStatusBarAppearance = true')
    expect(vc).not.toMatch(/modalPresentationStyle = \.fullScreen\b/)
  })
})

describe('D52: TestFlight script and doc', () => {
  const script = readFileSync(`${REPO}scripts/testflight.sh`, 'utf8')
  const doc = readFileSync(`${REPO}docs/ios.md`, 'utf8')
  // These two run the bash script and read its mode bits: POSIX only (Windows has no exec bit and no bash of its own).
  const posixOnly = it.skipIf(process.platform === 'win32')
  posixOnly('script is executable and passes bash -n', () => {
    expect(statSync(`${REPO}scripts/testflight.sh`).mode & 0o111).toBeGreaterThan(0)
    execFileSync('bash', ['-n', `${REPO}scripts/testflight.sh`])
  })
  it('reads credentials from the environment only', () => {
    for (const v of ['ASC_KEY_PATH', 'ASC_KEY_ID', 'ASC_ISSUER_ID']) {
      expect(script).toContain(v)
      expect(doc).toContain(v)
    }
    expect(script).not.toMatch(/\.p8['"]?\s*$/m)
    expect(script).toMatch(/CURRENT_PROJECT_VERSION=/)
    expect(script).toContain('worktree add --detach')
  })
  posixOnly('refuses to run without credentials, and says which are missing, before touching anything', () => {
    let out = ''
    let code = 0
    try {
      execFileSync('bash', [`${REPO}scripts/testflight.sh`], {
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
        stdio: 'pipe',
      })
    } catch (e) {
      const err = e as { status: number; stderr: Buffer }
      code = err.status
      out = err.stderr.toString()
    }
    expect(code).not.toBe(0)
    expect(out).toContain('ASC_KEY_PATH')
    expect(out).toContain('ASC_KEY_ID')
    expect(out).toContain('ASC_ISSUER_ID')
  })
})
