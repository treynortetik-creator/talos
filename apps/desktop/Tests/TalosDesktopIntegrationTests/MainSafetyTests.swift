import Foundation
import TalosDesktopCore
import Testing
import TalosTestSupport

@testable import TalosSupervisor

/// Main on the MCP server approval and on the Bypass Permissions disclaimer (pane-prompts rows 2 and 4), against `main-safety.sh`, which draws the real
/// captures and logs every key. Both are SAFETY questions: they become a Talos popup with the screen's own rows as buttons, nothing presses them by
/// itself, and only a click (the popup button's action, behind `NeedsYouPopupView.isRealClick`) reaches `popupAnswerMain`. The key goes through the key
/// gate, one arrow at a time from a fresh read.
@Suite("Main's safety questions are a popup", .serialized, .enabled(if: Rig.hasTmux))
struct MainSafetyTests {
  private func make(_ kind: String, quiet: Double? = nil, sticky: Bool = false) throws -> (Rig, KeyLog) {
    let keys = KeyLog()
    var t = Rig.defaultTimings()
    if let quiet { t.devDialogClientQuiet = quiet }
    var env = ["FAKE_DLG_KEYLOG": keys.path, "FAKE_SAFETY": kind]
    if sticky { env["FAKE_SAFETY_STICKY"] = "1" }
    let r = try Rig(.tmux, scenario: "main-safety.sh", env: env, timings: t)
    return (r, keys)
  }

  /// A tmux client attached to Main's pane, as an owner at the keys is (it is a client that `list-clients` reports).
  /// `pinWindow`: false only to show what an attach does to the window without the pin (the control test).
  private func attachClient(_ r: Rig, pinWindow: Bool = true) throws -> Process {
    // The window keeps its size when a client of another size attaches. By default tmux fits the window to its clients, and the fake
    // Main draws once and never again on a resize, so an attach used to crop the dialog away under the app's feet: its offer ended
    // and the click came back "not offered" before it ever reached the typing check this test is about.
    if pinWindow {
      #expect(Rig.pinWindowSize(socket: r.socket, session: "agent"), "control: the window is pinned to its size")
    }
    let client = Process()
    client.executableURL = URL(fileURLWithPath: "/usr/bin/script")
    client.arguments = ["-q", "/dev/null", Rig.tmuxPath!, "-L", r.socket, "-f", Rig.tmuxConf, "attach-session", "-t", "=agent"]
    client.environment = ["TERM": "xterm-256color", "PATH": "/usr/bin:/bin", "HOME": r.home]
    client.standardInput = Pipe()
    client.standardOutput = FileHandle.nullDevice
    client.standardError = FileHandle.nullDevice
    try client.run()
    let listed = {
      !ProcessRunner.run([Rig.tmuxPath!, "-L", r.socket, "list-clients", "-t", "=agent", "-F", "#{client_activity}"], env: ["PATH": "/usr/bin:/bin"]).out
        .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    #expect(r.wait(10) { listed() }, "control: the client attached")
    return client
  }

  private func click(_ r: Rig, _ item: NeedsYouPopupItem, _ choice: Int, label: String? = nil) -> PopupAnswerResult? {
    let box = ResultBox()
    r.sup.popupAnswerMain(dialogId: item.dialog.id, action: .choose(choice, label: label ?? item.dialog.options[choice])) { box.value = $0 }
    _ = r.wait(10) { box.value != nil }
    return box.value
  }

  @Test func theMcpQuestionIsAPopupAndAClickOnAllowIsTwoArrowsAndOneEnterOfferedOnce() throws {
    let (r, keys) = try make("mcp")
    defer { r.teardown(); keys.remove() }
    r.start()
    #expect(r.wait(25) { r.sup.safetyPopupItem() != nil }, "audit: \(r.audit)")
    let item = try #require(r.sup.safetyPopupItem())
    #expect(item.thread == Supervisor.mainPopupThread)
    r.sup.tickNow()
    #expect(keys.keys.isEmpty, "nothing is pressed on the question by itself: \(keys.keys)")
    #expect(!r.allEvents.contains(.openTerminal))
    // a click that names another label (the offer or the screen changed) presses nothing
    #expect(click(r, item, 0, label: "Use all of them") == .nothing(.screenChanged))
    #expect(keys.keys.isEmpty)
    #expect(click(r, item, 0) == .pressed(choice: 0, label: "Use this MCP server"), "audit: \(r.audit)")
    _ = r.wait(5) { keys.keys.count >= 3 }
    #expect(keys.keys == ["UP", "UP", "ENTER"], "\(keys.keys)")
    // the same offer answered again presses nothing
    #expect(click(r, item, 2) == .nothing(.notOffered))
    #expect(keys.keys == ["UP", "UP", "ENTER"], "\(keys.keys)")
  }

  @Test func exitOnTheFolderTrustStopsMainAsTheOwnersOwnStop() throws {
    let (r, keys) = try make("trust")
    defer { r.teardown(); keys.remove() }
    r.start()
    #expect(r.wait(25) { r.sup.safetyPopupItem() != nil }, "audit: \(r.audit)")
    let item = try #require(r.sup.safetyPopupItem())
    #expect(click(r, item, 0) == .pressed(choice: 0, label: "No, exit"))
    #expect(r.wait(20) { if case .stopped = r.phase() { return true } else { return false } }, "\(r.phase())")
    #expect(r.phase() != .stopped(.crashLoop) && !r.audit.contains("restart_failed"), Comment(rawValue: r.audit))
  }

  @Test func aClickWhileATmuxClientIsTypingPressesNothing() throws {
    let (r, keys) = try make("bypass", quiet: 600)
    defer { r.teardown(); keys.remove() }
    r.start()
    #expect(r.wait(25) { r.sup.safetyPopupItem() != nil })
    let item = try #require(r.sup.safetyPopupItem())
    let client = try attachClient(r)
    defer {
      if client.isRunning { client.terminate() }
      client.waitUntilExit()
    }
    #expect(click(r, item, 1) == .nothing(.typing))
    #expect(keys.keys.isEmpty)
  }
}
