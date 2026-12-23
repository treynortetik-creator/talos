import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import WebKit
@testable import TalosDesktop
import TalosTestSupport

/// The Terminal screen's tabs in the Talos window: the embedded terminal follows the session the page names, on a private tmux
/// server (the shim `ReviewD2TerminalTests` uses), and the list and Resume reach the page. `-L talos` and the owner's workers
/// are never reached. Needs TALOS_GUI_TESTS=1.
extension GuiSerial {
@MainActor
@Suite("Terminal screen tabs (window)", .serialized, .scratchWorld, .enabled(if: guiTestsEnabled && FileManager.default.isExecutableFile(atPath: TmuxWorld.realTmux)))
struct TerminalTabsGuiTests {
  let room = TerminalViewRect(x: 240, y: 0, width: 900, height: 700)

  func file(_ states: [String: String]) -> WorkersFile {
    var f = WorkersFile(supervisor: .init(pid: 1, heartbeat_at: "2026-11-05T00:00:00Z", workers_supported: true, main_pane_pid: 2))
    for (id, st) in states {
      var e = WorkersFile.Entry(threadId: id, cwd: "/home/alex/proj-\(id)")
      e.state = st
      f.threads[id] = e
    }
    return f
  }

  func threadSession(_ w: TmuxWorld, _ id: String) {
    let script = w.dir + "/\(id).sh"
    writeScript(script, "#!/bin/bash\nstty raw -echo\nprintf 'THREAD \(id) READY\\r\\n'\nexec cat >> '\(w.dir)/\(id).keys'\n")
    _ = w.tmux("new-session", "-d", "-s", "t-\(id)", "-x", "120", "-y", "40", "--", "/bin/bash", script)
  }

  func attachedSession(_ w: TmuxWorld) -> String { w.tmux("list-clients", "-F", "#{client_session}").trimmingCharacters(in: .whitespacesAndNewlines) }

  func switcher(_ w: TmuxWorld, workers: @escaping () -> WorkersFile, resumed: SpyBox? = nil) -> TerminalWindowController.SwitcherSource {
    .init(
      workers: workers, needsYou: { [:] }, names: { ["trip": "OC Test", "garden": "Garden", "p": "Parked one"] },
      attach: { SessionSwitcher.attachArgv(for: $0, tmux: TmuxWorld.root + "/bin/tmux", socket: w.sock, configPath: TmuxWorld.conf) },
      resume: { id in resumed?.resumed.append(id); return .asked })
  }

  /// A signed-in page in a web view that is in no window; the terminal is the real one reading the real (private) tmux.
  func page() -> (WebController, WKWebView) {
    let c = WebController()
    let wv = WKWebView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800), configuration: WKWebViewConfiguration())
    c.useWebViewForTest(wv, windowVisible: true)
    c.nativeMessage(.ready(signedIn: true, features: [WebController.tabsFeature]))
    return (c, wv)
  }

  @Test func theEmbeddedViewFollowsTheSessionThePageNamesAndNoSessionIsEverDetachedOrTyped() async throws {
    let w = try TmuxWorld()
    defer { w.close(); TerminalWindowController.shared.switcherSourceOverride = nil }
    threadSession(w, "trip")
    threadSession(w, "garden")
    let f = file(["trip": "live", "garden": "live"])
    TerminalWindowController.shared.switcherSourceOverride = switcher(w, workers: { f })
    let (c, _) = page()
    defer { c.terminal.close() }
    c.nativeMessage(.terminalView(room, session: "main"))
    #expect(await w.until(5) { w.clients == 1 && attachedSession(w) == "agent" })
    c.nativeMessage(.terminalView(room, session: "trip"))
    #expect(await w.until(5) { w.clients == 1 && attachedSession(w) == "t-trip" }, "on \(attachedSession(w)), clients \(w.clients)")
    c.nativeMessage(.terminalView(room, session: "garden"))
    #expect(await w.until(5) { w.clients == 1 && attachedSession(w) == "t-garden" })
    c.nativeMessage(.terminalView(room, session: "main"))
    #expect(await w.until(5) { w.clients == 1 && attachedSession(w) == "agent" })
    let live = w.tmux("list-sessions", "-F", "#{session_name}").split(separator: "\n").sorted()
    #expect(live == ["agent", "t-garden", "t-trip"], "switching ended only our own clients")
    await w.run(0.5)
    #expect(w.keys.isEmpty, "nothing was typed into Main: \(w.keys.debugDescription)")
    for id in ["trip", "garden"] {
      let typed = (try? String(contentsOfFile: w.dir + "/\(id).keys", encoding: .isoLatin1)) ?? ""
      #expect(typed.isEmpty, "nothing was typed into \(id): \(typed.debugDescription)")
    }
  }

  @Test func resumeGoesThroughTheTerminalsWindowsRequestAndTellsThePageWhatHappened() {
    let f = file(["trip": "live", "p": "parked", "o": "off", "x": "failed"])
    let (c, _) = page()
    var asked: [String] = []
    c.terminalSessionSource = .init(
      snapshot: { (SessionSwitcher.entries(main: .init(state: .running, hasScreen: true), workers: f), f) },
      resume: { asked.append($0); return $0 == "o" ? .parkPending : .asked })
    var told: [(String, TerminalSessions.ResumeOutcome)] = []
    c.deliveredForTest = { if case .terminalResumeResult(let t, let o) = $0 { told.append((t, o)) } }
    c.nativeMessage(.terminalResume(threadId: "p"))
    c.nativeMessage(.terminalResume(threadId: "o"))
    #expect(asked == ["p", "o"])
    #expect(told.map(\.0) == ["p", "o"] && told.map(\.1) == [.asked, .parkPending])
    // refused: a running or failed session, Main, a thread that is not there. The page hears "failed", nothing is asked.
    for id in ["trip", "x", "main", "ghost"] { c.nativeMessage(.terminalResume(threadId: id)) }
    #expect(asked == ["p", "o"], "a press for a session that is not resumable asks nothing")
    #expect(told.suffix(4).map(\.1) == [.failed, .failed, .failed, .failed])
  }

  @Test func aSignedOutPageCannotResumeAnything() {
    let f = file(["p": "parked"])
    let c = WebController()
    c.useWebViewForTest(WKWebView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800)), windowVisible: true)
    var asked: [String] = []
    c.terminalSessionSource = .init(
      snapshot: { (SessionSwitcher.entries(main: .init(state: .running, hasScreen: true), workers: f), f) },
      resume: { asked.append($0); return .asked })
    c.nativeMessage(.ready(signedIn: false, features: [WebController.tabsFeature]))
    c.nativeMessage(.terminalResume(threadId: "p"))
    #expect(asked.isEmpty)
  }

  // MARK: review round 1

  /// A signed-in page whose list comes from `f`, with a real window that holds the web view.
  func tabsPage(_ f: @escaping () -> WorkersFile) -> (WebController, WKWebView, WebNSWindow, [TerminalSessions.Item]) {
    let c = WebController()
    let wv = WKWebView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800), configuration: WKWebViewConfiguration())
    let w = WebNSWindow(contentRect: wv.frame, styleMask: [.titled], backing: .buffered, defer: true)
    w.contentView = wv
    c.useWebViewForTest(wv, windowVisible: true, window: w)
    c.terminalSessionSource = .init(
      snapshot: { (SessionSwitcher.entries(main: .init(state: .running, hasScreen: true), workers: f(), names: ["trip": "OC Test", "garden": "Garden", "p": "Parked one"]), f()) },
      resume: { _ in .asked })
    c.nativeMessage(.ready(signedIn: true, features: [WebController.tabsFeature]))
    return (c, wv, w, [])
  }

  func keyEvent(_ window: NSWindow, chars: String, ignoring: String, code: UInt16, flags: NSEvent.ModifierFlags) -> NSEvent {
    NSEvent.keyEvent(
      with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: window.windowNumber, context: nil,
      characters: chars, charactersIgnoringModifiers: ignoring, isARepeat: false, keyCode: code)!
  }

  @Test func controlDigitInTheNativeTerminalSwitchesTheTabAndNoByteReachesAnySession() async throws {
    // R1-2: Ctrl+3 is ESC and Ctrl+8 is DEL to a terminal: typed into Claude they interrupt a turn or eat a character.
    let w = try TmuxWorld()
    defer { w.close(); TerminalWindowController.shared.switcherSourceOverride = nil }
    threadSession(w, "trip")
    threadSession(w, "garden")
    let f = file(["trip": "live", "garden": "live"])
    TerminalWindowController.shared.switcherSourceOverride = switcher(w, workers: { f })
    let (c, _, win, _) = tabsPage { f }
    var told: [String] = []
    c.deliveredForTest = { if case .terminalSelect(let s) = $0 { told.append(s) } }
    defer { c.terminal.close() }
    c.nativeMessage(.terminalView(room, session: "main"))
    #expect(await w.until(5) { w.clients == 1 && attachedSession(w) == "agent" })
    c.pushTerminalSessions()
    let viewer = try #require(c.terminal.viewerForTest)
    _ = win.makeFirstResponder(viewer)
    #expect(win.firstResponder === viewer)
    await w.run(0.6)
    // control: a Ctrl key that is not ours goes to the session untouched, so the assertions below can fail
    win.sendEvent(keyEvent(win, chars: "\u{01}", ignoring: "a", code: 0, flags: .control))
    #expect(await w.until(3) { w.keys.contains("\u{01}") }, "Ctrl+A reached the pane: \(w.keys.debugDescription)")
    let before = w.keys
    // Ctrl+3 is the third tab (Main, Garden, OC Test): the view switches, the page is told, nothing is typed
    win.sendEvent(keyEvent(win, chars: "\u{1B}", ignoring: "3", code: 20, flags: .control))
    #expect(c.terminal.session == "trip")
    #expect(told == ["trip"])
    win.sendEvent(keyEvent(win, chars: "\u{7F}", ignoring: "8", code: 28, flags: .control))  // no tab 8: still not typed
    #expect(told == ["trip"], "a number with no tab does nothing")
    #expect(await w.until(5) { w.clients == 1 && attachedSession(w) == "t-trip" })
    await w.run(0.8)
    #expect(w.keys == before, "nothing new reached Main: \(w.keys.debugDescription)")
    for id in ["trip", "garden"] {
      let typed = (try? String(contentsOfFile: w.dir + "/\(id).keys", encoding: .isoLatin1)) ?? ""
      #expect(typed.isEmpty, "nothing reached \(id): \(typed.debugDescription)")
    }
    // other chords with the Ctrl key are not ours: Ctrl+Shift+3 and Cmd+3 go on
    #expect(!c.interceptKey(keyEvent(win, chars: "3", ignoring: "3", code: 20, flags: [.control, .shift])))
    #expect(!c.interceptKey(keyEvent(win, chars: "3", ignoring: "3", code: 20, flags: [.command])))
  }

  // MARK: review round 2

  /// Digit-row key codes 1…9 and keypad key codes 1…9 (what the hardware sends, whatever the layout prints on the key).
  let digitRow: [UInt16] = [18, 19, 20, 21, 23, 22, 26, 28, 25]
  let keypad: [UInt16] = [83, 84, 85, 86, 87, 88, 89, 91, 92]

  // MARK: wiring (the installed app showed no tabs)

  @Test func theRealLiveSourceListsTheWorkersOfAnAppWhoseTerminalsWindowWasNeverOpened() async throws {
    // No override anywhere: the controller reads the real SupervisorController (private tmux shim, temp HOME) the way the app does.
    let w = try TmuxWorld()
    defer { w.close(); TerminalWindowController.shared.switcherSourceOverride = nil }
    TerminalWindowController.shared.switcherSourceOverride = nil
    let mgr = try #require(w.model.workers, "the model has a worker manager on tmux")
    let parked = file(["p": "parked"])
    try FileManager.default.createDirectory(atPath: mgr.options.talosHome, withIntermediateDirectories: true)
    try parked.encoded().write(to: URL(fileURLWithPath: mgr.options.talosHome + "/workers.json"))
    mgr.startTicking()
    defer { mgr.detach() }
    await w.run(0.6)
    #expect(mgr.snapshot().threads["p"]?.state == "parked", "the worker file was adopted")
    // a fresh launch: the Terminals window was never opened, so it was never attached to anything
    TerminalWindowController.shared.detachForTest()
    let c = WebController()
    let wv = WKWebView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800), configuration: WKWebViewConfiguration())
    c.useWebViewForTest(wv, windowVisible: true)
    var lists: [[TerminalSessions.Item]] = []
    c.deliveredForTest = { if case .terminalSessions(let i) = $0 { lists.append(i) } }
    defer { c.nativeMessage(.terminalLeave); c.terminal.close() }
    c.nativeMessage(.ready(signedIn: true, features: [WebController.tabsFeature]))
    c.nativeMessage(.terminalView(room, session: "main"))  // the page opened the Terminal screen; terminalSessionSource is the real one
    let end = Date().addingTimeInterval(6)
    while lists.isEmpty, Date() < end { await w.run(0.2) }
    let items = try #require(lists.last, "the page got no terminal_sessions at all")
    #expect(items.map(\.id) == ["main", "p"])
    #expect(items.first { $0.id == "p" }?.panel == "resume")
    // and the embedded view itself attached to Main through the same real source
    #expect(await w.until(6) { w.clients == 1 && attachedSession(w) == "agent" })
  }

  @Test func theDiagnosticLogsOneLineOnlyWhenTheStateChangesAndNeverAThreadNameOrId() throws {
    let logFile = TestTemp.base + "talos-desktop-log-\(UUID().uuidString.prefix(8)).log"
    DesktopLog.pathOverride = logFile
    DesktopLog.resetForTest()
    defer { DesktopLog.pathOverride = nil; try? FileManager.default.removeItem(atPath: logFile) }
    var f: WorkersFile? = nil
    let c = WebController()
    c.useWebViewForTest(WKWebView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800)), windowVisible: true)
    c.terminalSessionSource = .init(
      snapshot: { f.map { (SessionSwitcher.entries(main: .init(state: .running, hasScreen: true), workers: $0, names: ["secretthread": "Secret Name"]), $0) } },
      resume: { _ in .asked })
    func lines() -> [String] { ((try? String(contentsOfFile: logFile, encoding: .utf8)) ?? "").split(separator: "\n").map(String.init) }
    c.pushTerminalSessions()  // page not ready
    c.pushTerminalSessions()
    #expect(lines().count == 1, "the same state twice is one line")
    #expect(lines()[0].hasSuffix("terminal-tabs: pageReady=false signedIn=false feature=false visible=true snapshot=unchecked sent=skip"))
    c.nativeMessage(.ready(signedIn: true, features: [WebController.tabsFeature]))
    c.pushTerminalSessions()  // everything holds but the model is not there
    #expect(lines().last?.hasSuffix("pageReady=true signedIn=true feature=true visible=true snapshot=nil sent=skip") == true)
    f = file(["secretthread": "live"])
    c.pushTerminalSessions()
    #expect(lines().last?.hasSuffix("snapshot=2 entries sent=2") == true)
    let before = lines().count
    c.pushTerminalSessions()  // nothing changed
    #expect(lines().count == before)
    let all = lines().joined(separator: "\n")
    #expect(!all.contains("secretthread") && !all.contains("Secret") && !all.contains("main"), "counts only")
    #expect(lines().allSatisfy { $0.range(of: #"^\d{4}-\d\d-\d\dT[\d:]+Z terminal-tabs: "#, options: .regularExpression) != nil })
  }
}
}
