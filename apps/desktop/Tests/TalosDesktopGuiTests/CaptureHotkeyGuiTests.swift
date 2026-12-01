import AppKit
import Foundation
import Testing
import TalosDesktopCore
import WebKit

@testable import TalosDesktop

private struct Permitted: ScreenPermissionProbe {
  var screen = true
  func screenRecording() -> Bool { screen }
  func accessibility() -> Bool { false }
}

private struct Picked: RegionPicking {
  let answer: RegionPick
  func pick() async -> RegionPick { answer }
}

/// The screenshot hotkey against a real web view: the page is handed `capture_drop` through `talosNative.receive` and answers
/// `capture_ack` through the real message handler. The picker and the permission are fakes, no window is shown and no alert is
/// raised. Needs TALOS_GUI_TESTS=1.
@MainActor
@Suite("Screenshot hotkey in the window", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CaptureHotkeyGuiTests {
  /// A 1×1 PNG.
  static let pixel = Data(
    base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")!

  static func page(ok: Bool) -> String {
    """
    <html><body><script>window.__got = []; window.talosNative = { receive: function (j) {
      var m = JSON.parse(j); window.__got.push(m.type + ' ' + m.thread_id + ' ' + m.width);
      var a = { type: 'capture_ack', req: m.req, ok: \(ok) }; if (!a.ok) a.reason = 'no_thread';
      window.webkit.messageHandlers.talos.postMessage(a); return true } };</script></body></html>
    """
  }

  private func rig(ok: Bool) async throws -> (web: WebController, view: WKWebView) {
    cannotTakeTheKeyboard()
    let web = WebController()
    web.configure(relay: RelayOrigin("https://relay.example.com")!)
    web.prepare()
    let view = try #require(web.webView)
    view.loadHTMLString(Self.page(ok: ok), baseURL: URL(string: "https://relay.example.com/")!)
    var ran = false
    for _ in 0..<200 where !ran {
      try? await Task.sleep(nanoseconds: 50_000_000)
      ran = (try? await view.evaluateJavaScript("Array.isArray(window.__got)")) as? Bool == true
    }
    try #require(ran, "the test page never ran")
    web.nativeMessage(.ready(signedIn: true, features: ["capture-drop"]))
    return (web, view)
  }

  @Test(arguments: [true, false]) func aPressHandsThePictureToThePageAndHearsItsAnswer(ok: Bool) async throws {
    let r = try await rig(ok: ok)
    defer { r.web.nativeMessage(.ready(signedIn: false, features: [])) }
    let c = CaptureCoordinator(web: r.web, permissions: Permitted(), picker: Picked(answer: .image(Self.pixel)))
    var reveals = 0
    var alerts: [String] = []
    var answers: [Bool] = []
    c.reveal = { reveals += 1 }
    c.alert = { alerts.append($0) }
    let heard = r.web.onCaptureAck
    r.web.onCaptureAck = { req, ok, reason in
      heard?(req, ok, reason)
      answers.append(ok)
    }
    await c.pressForTest()
    for _ in 0..<200 where answers.isEmpty || (!ok && alerts.isEmpty) { try? await Task.sleep(nanoseconds: 50_000_000) }
    let got = try await r.view.evaluateJavaScript("window.__got.join(',')") as? String
    #expect(got == "capture_drop null 1")
    #expect(answers == [ok] && reveals == 1)
    #expect(alerts == (ok ? [] : ["Talos found no thread to put the screenshot in. Open a thread and try again."]))
  }

  @Test func withoutThePermissionThePressShowsTheGrantAndPrivacyAndAccess() async {
    let c = CaptureCoordinator(web: WebController(), permissions: Permitted(screen: false), picker: Picked(answer: .cancelled))
    var steps: [String] = []
    c.grant = { steps.append("grant") }
    c.openAccess = { steps.append("settings") }
    await c.pressForTest()
    #expect(steps == ["grant", "settings"] && c.wantsScreenRecording)
  }
}
