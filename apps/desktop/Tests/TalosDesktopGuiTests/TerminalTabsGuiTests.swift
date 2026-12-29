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

  func switcher(_ w: TmuxWorld, workers: @escaping () -> WorkersFile) -> TerminalWindowController.SwitcherSource {
    .init(
      workers: workers, needsYou: { [:] }, names: { ["trip": "OC Test", "garden": "Garden", "p": "Parked one"] },
      attach: { SessionSwitcher.attachArgv(for: $0, tmux: TmuxWorld.root + "/bin/tmux", socket: w.sock, configPath: TmuxWorld.conf) },
      resume: { _ in .asked })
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
}
}
