import AppKit
import Foundation
import Testing
import SwiftTerm
import TalosDesktopCore
@testable import TalosDesktop
import TalosTestSupport

final class KeyWindowSpy: NSWindow {
  var asked: [NSResponder?] = []
  override var isKeyWindow: Bool { true }
  override func makeFirstResponder(_ r: NSResponder?) -> Bool {
    asked.append(r)
    return true
  }
}

@MainActor
@Suite("Embedded terminal", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct EmbeddedTerminalGuiTests {
  final class Facts {
    var host: EmbeddedTerminal.Host = .none
    var configured = true
    var live = false
    var sessionExists = false
    var source: EmbeddedTerminal.Source {
      .init(host: { self.host }, configured: { self.configured }, hasLiveChild: { self.live }, sessionExists: { self.sessionExists })
    }
  }

  func scratch() -> String {
    let d = (TestTemp.base as NSString).appendingPathComponent("talos-emb-\(UUID().uuidString.prefix(8))")
    try? FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    return d
  }

  func waitFor(_ cond: () -> Bool, seconds: Double = 8) async {
    let end = Date().addingTimeInterval(seconds)
    while !cond(), Date() < end { try? await Task.sleep(nanoseconds: 50_000_000) }
  }

  func viewerCommand(_ pidFile: String) -> [String] { ["/bin/sh", "-c", "echo $$ > '\(pidFile)'; exec /bin/sleep 60"] }

  func pid(_ file: String) -> Int32? { (try? String(contentsOfFile: file, encoding: .utf8)).flatMap { Int32($0.trimmingCharacters(in: .whitespacesAndNewlines)) } }

  func alive(_ pid: Int32) -> Bool { kill(pid, 0) == 0 }

  func open(_ t: EmbeddedTerminal, in host: NSView, frame: CGRect = CGRect(x: 240, y: 0, width: 700, height: 600)) { t.show(in: host, frame: frame) }

  @Test func movingItKeepsTheSameViewerAndClosingEndsOnlyOurViewer() async {
    let dir = scratch()
    let facts = Facts()
    facts.host = .tmux(attach: viewerCommand(dir + "/pid"))
    facts.sessionExists = true
    let t = EmbeddedTerminal()
    t.source = facts.source
    let host = NSView(frame: CGRect(x: 0, y: 0, width: 1000, height: 700))
    open(t, in: host)
    await waitFor { pid(dir + "/pid") != nil }
    let viewerPid = pid(dir + "/pid")
    #expect(viewerPid != nil)
    open(t, in: host, frame: CGRect(x: 68, y: 0, width: 900, height: 600))
    #expect(t.container.frame == CGRect(x: 68, y: 0, width: 900, height: 600), "a resize moves the view")
    #expect(t.container.superview === host)
    #expect(pid(dir + "/pid") == viewerPid, "and does not start another viewer")
    t.close()
    #expect(t.container.superview == nil)
    #expect(!t.isOpen)
    if let viewerPid { await waitFor { !alive(viewerPid) }; #expect(!alive(viewerPid), "our own attach child ended") }
  }

  func spyWindow(holding host: NSView) -> KeyWindowSpy {
    let w = KeyWindowSpy(contentRect: host.frame, styleMask: [.titled], backing: .buffered, defer: true)
    w.contentView = host
    return w
  }

  @Test func aRoomTheMessageAsksForNeverTakesTheKeyboardEvenInTheKeyWindow() {
    let facts = Facts()
    facts.host = .tmux(attach: ["/bin/sleep", "60"])
    facts.sessionExists = true
    let t = EmbeddedTerminal()
    t.source = facts.source
    let host = NSView(frame: CGRect(x: 0, y: 0, width: 1000, height: 700))
    let window = spyWindow(holding: host)
    open(t, in: host)
    #expect(t.hasViewerForTest)
    t.tick()
    open(t, in: host, frame: CGRect(x: 68, y: 0, width: 900, height: 600))
    #expect(window.asked.isEmpty, "a page that could move the owner's typing into the agent could type for them")
    t.close()
  }
}
