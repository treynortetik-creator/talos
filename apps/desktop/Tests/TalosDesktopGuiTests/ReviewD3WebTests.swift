import AppKit
import Foundation
import Testing
import WebKit
import TalosDesktopCore
@testable import TalosDesktop

let talosPost = "window.webkit.messageHandlers.talos.postMessage"

/// D3 review. A real WKWebView against a real HTTP server on loopback: real redirects, real CSP headers, real origins.
/// Needs TALOS_GUI_TESTS=1. Nothing is shown and nothing touches a live session.
extension GuiSerial {
@MainActor
@Suite("Review D3: web window", .serialized, .enabled(if: guiTestsEnabled))
struct ReviewD3WebTests {
  final class Box: @unchecked Sendable {
    var got: [WebToNative] = []
    var opened: [URL] = []
  }

  func make(_ relay: FakeRelay) -> (WebController, Box) {
    cannotTakeTheKeyboard()
    let c = WebController()
    let b = Box()
    c.openExternal = { b.opened.append($0) }
    c.testHook = { b.got.append($0) }
    c.configure(relay: relay.relay)
    c.prepare()
    return (c, b)
  }

  /// Spec 5.3 and WP-D3 acceptance. The builder's test uses `loadHTMLString(baseURL: nil)`, which the policy cancels before
  /// any script runs, so it passes without the gate ever being reached (see the next test).
  @Test func aCspSandboxedTopLevelPageIsDropped() async throws {
    let relay = try FakeRelay { r in
      switch r.path {
      case "/": return .init(body: "<html>app</html>")
      case "/sandboxed":
        return .init(
          headers: ["Content-Security-Policy": "sandbox allow-scripts"],
          body: "<img src='/ran.png'><script>\(talosPost)({type:'badge',count:9})</script>")
      default: return .init(body: "")
      }
    }
    defer { relay.stop() }
    let (c, b) = make(relay)
    let wv = try #require(c.webView)
    #expect(await pumpUntil(3) { relay.saw("/") })
    wv.load(URLRequest(url: URL(string: relay.origin + "/sandboxed")!))
    #expect(await pumpUntil(3) { relay.saw("/ran.png") }, "control: the sandboxed page really ran")
    await pump(0.5)
    #expect(b.got.isEmpty, "a sandboxed document reached native: \(b.got)")
  }

  /// The real shape of an agent page: sandboxed iframe, CSP sandbox header. Everything it tries must go nowhere.
  @Test func anAgentPageInItsIframeReachesNothing() async throws {
    let agent = """
      <img src='/ran-in-frame.png'><script>
      try { \(talosPost)({type:'open_external',url:'https://evil.example/own'}) } catch (e) {}
      try { parent.webkit.messageHandlers.talos.postMessage({type:'open_external',url:'https://evil.example/parent'}) } catch (e) {}
      try { top.webkit.messageHandlers.talos.postMessage({type:'open_external',url:'https://evil.example/top'}) } catch (e) {}
      try { window.open('https://evil.example/popup') } catch (e) {}
      try { top.location = 'https://evil.example/top-nav' } catch (e) {}
      setTimeout(function () { location.href = 'https://evil.example/self-nav' }, 100)
      </script>
      """
    let relay = try FakeRelay { r in
      switch r.path {
      case "/": return .init(body: "<html><iframe sandbox='allow-scripts' src='/media/x/page'></iframe></html>")
      case "/media/x/page": return .init(headers: ["Content-Security-Policy": "sandbox allow-scripts"], body: agent)
      default: return .init(body: "")
      }
    }
    defer { relay.stop() }
    let (c, b) = make(relay)
    _ = try #require(c.webView)
    #expect(await pumpUntil(3) { relay.saw("/ran-in-frame.png") }, "control: the agent script ran")
    await pump(0.5)
    #expect(b.got.isEmpty, "agent reached native: \(b.got)")
    #expect(b.opened.isEmpty, "agent opened the browser: \(b.opened)")
  }

  /// 5.2 step 5 says what a shell keeps; the relay already has `POST /api/auth/logout`. Deleting only the local cookie
  /// leaves the session row alive on the relay until its TTL, sliding included.
  @Test func signOutEndsTheSessionOnTheRelayToo() async throws {
    let relay = try FakeRelay { r in
      r.path == "/api/auth/logout" ? .init(status: 204) : .init(body: "<html>app</html>")
    }
    defer { relay.stop() }
    let (c, _) = make(relay)
    let wv = try #require(c.webView)
    #expect(await pumpUntil(3) { relay.saw("/") })
    let cookie = HTTPCookie(properties: [
      .name: "__Host-talos_s", .value: "tok", .domain: "127.0.0.1", .path: "/", .secure: "TRUE",
    ])!
    await wv.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
    await c.signOut()
    _ = await pumpUntil(3) { relay.saw(method: "POST", "/api/auth/logout") }
    let left = await wv.configuration.websiteDataStore.httpCookieStore.allCookies().filter { $0.name == "__Host-talos_s" }
    #expect(left.isEmpty, "the local cookie goes")
    #expect(relay.saw(method: "POST", "/api/auth/logout"), "the relay was never told; its session row is still live")
  }

  /// Sign out keeps the device key; Forget wipes it, on a live page holding an open IndexedDB connection.
  @Test func signOutKeepsIndexedDBAndTheWipeRemovesIt() async throws {
    let relay = try FakeRelay { _ in .init(body: "<html>app</html>") }
    defer { relay.stop() }
    let (c, _) = make(relay)
    let wv = try #require(c.webView)
    func pageRequests() -> Int { relay.log.filter { $0.path == "/" }.count }
    #expect(await pumpUntil(3) { relay.saw("/") })
    _ = await pumpUntil(5) { !wv.isLoading }
    let setup = """
      return await new Promise((res, rej) => {
        const o = indexedDB.open('talos-rv', 1)
        o.onupgradeneeded = () => o.result.createObjectStore('k')
        o.onerror = () => rej(o.error)
        o.onsuccess = () => {
          window.__db = o.result
          const t = o.result.transaction('k', 'readwrite')
          t.objectStore('k').put('device-key', 'dk')
          t.oncomplete = () => res('ok')
        }
      })
      """
    let read = """
      return await new Promise((res, rej) => {
        const o = indexedDB.open('talos-rv', 1)
        o.onupgradeneeded = () => o.result.createObjectStore('k')
        o.onerror = () => rej(o.error)
        o.onsuccess = () => {
          const g = o.result.transaction('k').objectStore('k').get('dk')
          g.onsuccess = () => { const v = g.result; o.result.close(); res(v === undefined ? 'gone' : v) }
        }
      })
      """
    let wrote = try await wv.callAsyncJavaScript(setup, contentWorld: .page) as? String
    #expect(wrote == "ok")
    var loads = pageRequests()
    await c.signOut()
    _ = await pumpUntil(5) { pageRequests() > loads && !wv.isLoading }  // the page is loaded again
    let kept = try await wv.callAsyncJavaScript(read, contentWorld: .page) as? String
    #expect(kept == "device-key")
    loads = pageRequests()
    await c.wipeSiteData()
    _ = await pumpUntil(5) { pageRequests() > loads && !wv.isLoading }
    let after = try await wv.callAsyncJavaScript(read, contentWorld: .page) as? String
    #expect(after == "gone", "the device key survived Forget: \(after ?? "nil")")
  }

  // MARK: Forget this Mac

  struct Forget {
    var devices: String
    var devicesExit: Int32 = 0
  }

  func forgetRun(_ home: String, _ f: Forget, relay: FakeRelay) async throws -> (revoked: [String], note: String) {
    let log = home + "/calls.log"
    writeScript(home + "/talos-app", """
      #!/bin/bash
      echo "$*" >> '\(log)'
      if [ "$1" = devices ] && [ -z "$2" ]; then
        cat '\(home)/devices.txt'
        exit \(f.devicesExit)
      fi
      exit 0
      """)
    try f.devices.write(toFile: home + "/devices.txt", atomically: true, encoding: .utf8)
    AlertSpy.install()
    let (c, _) = make(relay)
    #expect(await pumpUntil(3) { relay.saw("/") })
    await pump(0.3)
    var cfg = DesktopConfig.defaults
    cfg.talosAppCommand = [home + "/talos-app"]
    c.forgetThisMac(config: cfg)
    #expect(await pumpUntil(15) { AlertSpy.seen.count >= 2 }, "alerts: \(AlertSpy.seen)")
    let calls = (try? String(contentsOfFile: log, encoding: .utf8)) ?? ""
    let revoked = calls.split(separator: "\n").filter { $0.hasPrefix("devices revoke ") }.map { String($0.dropFirst(15)) }
    return (revoked, AlertSpy.seen.last ?? "")
  }

  nonisolated static let this = "d_" + String(repeating: "a", count: 20)
  nonisolated static let other = "d_" + String(repeating: "b", count: 20)
  /// `/api/me` already tells the page which device this web view is.
  func relayKnowing(_ id: String) throws -> FakeRelay {
    try FakeRelay { r in
      r.path == "/api/me"
        ? .init(headers: ["Content-Type": "application/json"], body: "{\"device_id\":\"\(id)\",\"device_pinned\":true}")
        : .init(body: "<html>app</html>")
    }
  }

  /// A dev build next to the installed app has its own WebKit store and key, and both pair as "Mac app"; so does a
  /// reinstall. Forget in one must not revoke the other, and must find its own after a rename: the name is device-supplied text, not an identity.
  @Test func forgetRevokesThisMacByIdEvenRenamedAndNotAnotherMacApp() async throws {
    try await withScratchHome { home in
      let relay = try relayKnowing(Self.this)
      defer { relay.stop() }
      let r = try await forgetRun(
        home,
        Forget(devices: """
          \(Self.this)  pinned   Studio Mac  [a b c d]  2026-10-30T12:00:00.000Z
          \(Self.other)  pinned   Mac app  [e f g h]  2026-10-30T13:00:00.000Z

          """), relay: relay)
      #expect(r.revoked == [Self.this], "revoked \(r.revoked)")
    }
  }
}
}
