import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport
import WebKit

@testable import TalosDesktop

/// A Run for the terminal pane, end to end with real ptys: the page vouches (`run_witness`) with the owner's own click, the bridge's
/// `pane_run` arrives, and the script reaches the owner's shell exactly once, as the script and Enter. Every way that must NOT write is
/// driven through the same real path and the shell's input is read back (empty), beside a control that proves the check can see input.
/// The window is the real `WebNSWindow` with events made the way `SyntheticInputGuiTests` makes them; the clock is a fake one. Needs
/// TALOS_GUI_TESTS=1.
@MainActor
@Suite("Shell pane run", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct ShellPaneRunGuiTests {
  typealias Rig = ShellPaneGuiTests.Rig
  static let A = "m_01HZZZZZZZZZZZZZZZZZZZZZZA"
  static let B = "m_01HZZZZZZZZZZZZZZZZZZZZZZB"
  static let SCRIPT = "echo hello\nls -la\n"

  /// A rig whose window is the real Talos window class, the channel and the window on one fake clock.
  @MainActor
  final class World {
    let r: Rig
    let w: WebNSWindow
    var t: Double = 1000
    /// Whether the window is key for the click stamp; a test flips it between a press and its release.
    var keyNow = true
    let hasEditor: Bool
    /// - editor: the stand-in shell turns on bracketed paste and ignores Ctrl+C, as a shell at its prompt does (the default one never does)
    /// - zshrc: a real zsh's startup file, to make its prompt late
    init(zsh: Bool = false, key: Bool = true, editor: Bool = true, zshrc: String? = nil) {
      _ = NSApplication.shared
      hasEditor = editor
      w = WebNSWindow(contentRect: CGRect(x: 0, y: 0, width: 1400, height: 900), styleMask: [.titled], backing: .buffered, defer: true)
      w.isReleasedWhenClosed = false
      r = Rig(window: w)
      if !zsh && editor {
        let path = r.dir + "/editor.sh"
        let body = """
          d='\(r.dir)'
          pwd -P > "$d/pwd.$$"
          env > "$d/env.$$"
          : > "$d/in.$$"
          trap '' INT
          printf '\\033[?2004h'
          echo $$ > "$d/up.$$"
          exec /bin/cat >> "$d/in.$$"
          """
        try? body.write(toFile: path, atomically: true, encoding: .utf8)
        r.pane.source.args = [path]
      }
      if zsh {
        let zdot = r.folder(for: "zdot")
        if let zshrc { try? zshrc.write(toFile: zdot + "/.zshrc", atomically: true, encoding: .utf8) }
        r.shell = .init(executable: "/bin/zsh", execName: "-zsh")
        r.pane.source.args = []
        r.pane.source.environment = { ShellPane.environment(from: ["PATH": "/usr/bin:/bin", "HOME": zdot, "ZDOTDIR": zdot]) }
      }
      w.setActivationClockForTest { [unowned self] in self.t }
      r.c.runChannel.setClockForTest { [unowned self] in self.t }
      if key {
        r.c.runChannel.setKeyCheckForTest { _ in true }
        w.setActivationKeyForTest { [unowned self] in self.keyNow }
      }
      r.signIn()
    }
    /// Opens the pane and waits until the shell is up and, when it has a line editor, at its prompt (bracketed paste on).
    func openPane(_ thread: String = "trip") async {
      r.page(r.slot(thread))
      if !zshLike { await wait { self.r.up(thread) } }
      if zshLike || hasEditor { await wait { self.pasteMode(thread) } }
    }
    func pasteMode(_ thread: String = "trip") -> Bool { r.pane.viewsForTest(thread).first?.terminalStateSnapshot().bracketedPasteMode == true }
    /// A person types into the shell (what AppKit hands the view for a typed line).
    func type(_ text: String) { r.pane.viewsForTest("trip").first?.send(txt: text) }
    func fileText(_ name: String) -> String? { try? String(contentsOfFile: r.dir + "/" + name, encoding: .utf8) }
    var zshLike: Bool { r.shell.executable.hasSuffix("zsh") }
    func end() { r.end() }

    func humanClick() throws {
      w.sendEvent(try guiMouse(.leftMouseDown, in: w))
      w.sendEvent(try guiMouse(.leftMouseUp, in: w))
    }
    func syntheticClick() throws {
      w.sendEvent(try guiMouse(.leftMouseDown, in: w, pid: Int64(getpid()), token: 7))
      w.sendEvent(try guiMouse(.leftMouseUp, in: w, pid: Int64(getpid()), token: 7))
    }
    /// The refusals the page was told of, in order (`run_result`).
    var told: [NativeToWeb] { r.sent.filter { if case .runResult = $0 { return true } else { return false } } }
    func witness(_ id: String = A, thread: String = "trip", script: String = SCRIPT) {
      r.page(#"{"type":"run_witness","thread_id":"\#(thread)","client_msg_id":"\#(id)","script_sha256":"\#(PaneRun.sha256Hex(script))"}"#)
    }
    func run(_ id: String = A, thread: String = "trip", script: String = SCRIPT) async -> PaneRunAnswer {
      await r.c.runChannel.run(PaneRunRequest(threadId: thread, script: script, clientMsgId: id))
    }
    func wait(_ cond: @escaping () -> Bool, seconds: Double = 10) async {
      let end = Date().addingTimeInterval(seconds)
      while !cond(), Date() < end { try? await Task.sleep(nanoseconds: 50_000_000) }
    }
    /// Puts the Run's budget clock on a count of its own reads (one read, one second), so a Run that is going to be refused gives up after
    /// a few ticks instead of the real 1.5 or 5 seconds. Undone by `unhurry`; never on around a Run that should write.
    func hurry() {
      var n = 0.0
      r.c.runChannel.setBudgetClockForTest { n += 1; return n }
    }
    func unhurry() { r.c.runChannel.setBudgetClockForTest(Monotonic.now) }
    /// A Run that is going to be refused.
    func refused(_ id: String = A, thread: String = "trip", script: String = SCRIPT) async -> PaneRunAnswer {
      hurry()
      defer { unhurry() }
      return await run(id, thread: thread, script: script)
    }
    /// Nothing may have been read by any shell in this world.
    func quiet() async -> Bool {
      try? await Task.sleep(nanoseconds: 150_000_000)
      return r.allInput().isEmpty
    }
  }

  // MARK: what does not count

  @Test func aSyntheticClickWithinTwoSecondsDoesNotCount() async throws {
    let x = World()
    defer { x.end() }
    await x.openPane()
    try x.syntheticClick()
    for e in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
      x.w.sendEvent(try guiMouse(e, in: x.w, pid: 4242))  // another process's event
      x.w.sendEvent(try guiMouse(e, in: x.w, state: 0))  // not the hardware state
    }
    x.w.sendEvent(try guiKey(.keyDown, in: x.w, pid: Int64(getpid()), token: 9))  // a synthetic Return
    x.witness()
    #expect(await x.refused() == .noWitness)
    #expect(await x.quiet())
  }

  @Test func theClickThatOnlyBringsTheWindowToTheFrontDoesNotCount() async throws {
    let x = World()
    defer { x.end() }
    await x.openPane()
    x.keyNow = false  // the press lands while another window is key
    x.w.sendEvent(try guiMouse(.leftMouseDown, in: x.w))
    x.keyNow = true  // and the window is key by the time it is released
    x.w.sendEvent(try guiMouse(.leftMouseUp, in: x.w))
    x.witness()
    #expect(await x.refused() == .noWitness)
    #expect(await x.quiet())
    try x.humanClick()  // the next click, in a window that is key, does
    x.witness(Self.B)
    #expect(await x.run(Self.B) == .done)
  }

  @Test func aReturnOrAClickInTheNativeShellPaneIsNotAPersonPressingRun() async throws {
    let x = World()
    defer { x.end() }
    await x.openPane()
    let view = try #require(x.r.pane.viewsForTest("trip").first)
    // a person's Return, delivered to the terminal view that holds the keyboard
    x.w.makeFirstResponder(view)
    x.w.sendEvent(try guiKey(.keyDown, in: x.w, chars: "\r", code: 36))
    x.w.sendEvent(try guiKey(.keyDown, in: x.w, chars: " ", code: 49))
    x.witness()
    #expect(await x.refused() == .noWitness, "a key typed into a shell stamps nothing")
    // a person's click on the terminal itself (and on the strip over it)
    let c = x.r.pane.container
    let inPane = x.r.wv.convert(NSPoint(x: c.frame.midX, y: c.frame.midY), to: nil)
    x.w.sendEvent(try guiMouse(.leftMouseDown, in: x.w, at: inPane))
    x.w.sendEvent(try guiMouse(.leftMouseUp, in: x.w, at: inPane))
    x.witness(Self.B)
    #expect(await x.refused(Self.B) == .noWitness, "a click in the shell pane stamps nothing")
    // the control: with the page holding the keyboard, the same Return counts
    x.w.makeFirstResponder(x.r.wv)
    x.w.sendEvent(try guiKey(.keyDown, in: x.w, chars: "\r", code: 36))
    x.witness("m_01HZZZZZZZZZZZZZZZZZZZZZZC")
    #expect(await x.run("m_01HZZZZZZZZZZZZZZZZZZZZZZC") == .done)
  }

  @Test func aShellInReadIsBusyAndNothingIsTypedAtIt() async throws {
    let x = World(zsh: true)
    defer { x.end() }
    await x.openPane()
    x.type("read -r x\n")  // a builtin: the shell itself holds the terminal, but not at its line editor
    await x.wait { !x.pasteMode() }  // the line was taken: `read` has the terminal now
    let script = "echo PASTED > '\(x.r.dir)/bad.out'\n"
    try x.humanClick()
    x.witness(script: script)
    #expect(await x.refused(script: script) == .busy)
    #expect(x.told.last == .runResult(clientMsgId: Self.A, ok: false, reason: .paneBusy))
    // what `read` gets is only what the person types next
    x.type("typed by a person\n")
    x.type("print -r -- \"$x\" > '\(x.r.dir)/x.out'\n")
    await x.wait { x.fileText("x.out") != nil }
    #expect(x.fileText("x.out") == "typed by a person\n", "read got \(String(describing: x.fileText("x.out")))")
    #expect(x.fileText("bad.out") == nil)
  }

  @Test func twoRunsForOneShellAreSerializedAndEachIsWholeInTheShellsInput() async throws {
    let x = World()
    defer { x.end() }
    await x.openPane()
    let s1 = "echo one\n", s2 = "echo two\n"
    let b = "m_01HZZZZZZZZZZZZZZZZZZZZZZB"
    try x.humanClick()
    x.witness(Self.A, script: s1)
    try x.humanClick()
    x.witness(b, script: s2)
    async let first = x.run(Self.A, script: s1)
    async let second = x.run(b, script: s2)
    let (r1, r2) = await (first, second)
    #expect(r1 == .done && r2 == .done)
    #expect(x.r.pane.maxRunsInFlightForTest == 1, "two runScript calls were in the shell at once")
    let paste = { (s: String) in "\u{1b}[200~\(s.dropLast())\u{1b}[201~\n" }
    await x.wait { x.r.allInput().count == paste(s1).count + paste(s2).count }
    #expect([paste(s1) + paste(s2), paste(s2) + paste(s1)].contains(x.r.allInput()), "interleaved: \(x.r.allInput().debugDescription)")
  }

  // MARK: off reaches the live thing

  @Test func signOutAndANewDocumentTakeWhatThePageVouchedForWithThem() async throws {
    let x = World()
    defer { x.end() }
    await x.openPane()
    try x.humanClick()
    x.witness()
    x.r.c.forgetShellPaneSlot()  // a new document
    #expect(await x.refused() == .noWitness)
    try x.humanClick()
    x.witness(Self.B)
    x.r.c.endShellPanes()  // sign out
    #expect(await x.run(Self.B) == .noPane, "signing out bars every run")
    #expect(await x.quiet())
    x.t += 0.1
    try x.humanClick()
    x.witness(Self.A)
    #expect(await x.run(Self.A) == .noPane, "no pane opens again until a new page has loaded")
  }

  // MARK: every entry point, through the real channel

  private func socketAnswer(_ p: ScreenProtocol, _ o: [String: Any]) async throws -> [String: Any] {
    let d = await p.answer(try JSONSerialization.data(withJSONObject: o))
    return try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any])
  }

  @Test func throughTheSocketOnlyAWitnessedPaneRunReachesTheShellAndNoOtherMessageDoes() async throws {
    let x = World()
    defer { x.end() }
    await x.openPane()
    let p = ScreenProtocol(
      service: FakeGuiScreenService(), allowList: EmptyScreenAllowList(), signing: FakeGuiSigning(), paneRun: x.r.c.runChannel)
    // an unwitnessed pane_run, and every other op the socket has, with text that would run if it got through
    let pane: [String: Any] = ["v": 1, "id": "r1", "op": "pane_run", "thread_id": "trip", "script": Self.SCRIPT, "client_msg_id": Self.A]
    x.hurry()
    let refused = try await socketAnswer(p, pane)
    x.unhurry()
    #expect(refused["ok"] as? Bool == false)
    #expect((refused["error"] as? [String: Any])?["code"] as? String == "no_witness")
    for op in ["type", "key", "click", "scroll", "apps", "shot", "open_app", "ask_info", "allow", "pane_status", "pane_runs"] {
      _ = try await socketAnswer(p, ["v": 1, "op": op, "text": "touch pwned\n", "keys": "return", "x": 5, "y": 5, "script": Self.SCRIPT])
    }
    #expect(await x.quiet())
    // the same socket, with the owner's click and the page's witness: it runs
    try x.humanClick()
    x.witness()
    let done = try await socketAnswer(p, pane)
    #expect(done["ok"] as? Bool == true)
    let want = "\u{1b}[200~echo hello\nls -la\u{1b}[201~\n"
    await x.wait { x.r.allInput() == want }
    #expect(x.r.allInput() == want)
  }
}

/// A screen service that does nothing and refuses everything: the socket's other ops are driven, and none of them can type anywhere.
final class FakeGuiScreenService: ScreenService, @unchecked Sendable {
  func shot(area: ScreenArea, allowed: ScreenAllowed) async throws(ScreenRefusal) -> ScreenShot { throw .badRequest("fake") }
  func input(_ request: ScreenInputRequest, allowed: ScreenAllowed) throws(ScreenRefusal) -> Int { throw .badRequest("fake") }
  func listApps() -> [ScreenApp] { [] }
  func open(bundleID: String, allowed: ScreenAllowed) async throws(ScreenRefusal) { throw .badRequest("fake") }
}

final class FakeGuiSigning: ScreenCodeSigning, @unchecked Sendable {
  func isApple(pid: Int32, identifier: String) -> Bool { false }
  func lookup(pid: Int32) -> ScreenCodeLookup { .gone }
  func lookup(appPath: String) -> ScreenCodeLookup { .gone }
  func matches(pid: Int32, app: ScreenAllowedApp) -> Bool { false }
  func matches(appPath: String, app: ScreenAllowedApp) -> Bool { false }
}
