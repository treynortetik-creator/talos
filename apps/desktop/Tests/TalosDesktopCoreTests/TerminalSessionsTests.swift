import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Terminal screen tabs")
struct TerminalSessionsTests {
  let rect: [String: Any] = ["x": 240, "y": 0, "width": 880, "height": 780]
  let running = SessionSwitcher.MainFacts(state: .running, hasScreen: true)
  let hostile = ["=agent", "t-trip", "../x", "all", "Trip", "", "a b", "trip\n", "$(id)", "1trip", String(repeating: "x", count: 33)]

  func file(_ entries: [String: (state: String, error: String?)]) -> WorkersFile {
    var f = WorkersFile(supervisor: .init(pid: 1, heartbeat_at: "2026-11-05T00:00:00Z", workers_supported: true, main_pane_pid: 2))
    for (id, v) in entries {
      var e = WorkersFile.Entry(threadId: id, cwd: "/home/alex/proj-\(id)")
      e.state = v.state
      if let code = v.error { e.error = .init(code: code, detail: "it exited at once", at: "2026-11-05T00:00:00Z") }
      f.threads[id] = e
    }
    return f
  }

  // MARK: page -> shell

  @Test func aHostileSessionRefusesTheWholeMessageNotJustTheField() {
    for bad in hostile {
      #expect(WebToNative.decode(["type": "terminal_view", "rect": rect, "session": bad]) == nil, "session \(bad.debugDescription)")
      #expect(WebToNative.decode(["type": "terminal_resume", "thread_id": bad]) == nil, "resume \(bad.debugDescription)")
    }
    for bad in [NSNull(), 7, ["trip"], ["id": "trip"]] as [Any] {
      #expect(WebToNative.decode(["type": "terminal_view", "rect": rect, "session": bad]) == nil)
    }
    #expect(WebToNative.decode(["type": "terminal_resume", "thread_id": "main"]) != nil, "decodes: whether it may resume is the list's call")
    #expect(WebToNative.decode(["type": "terminal_resume"]) == nil)
    #expect(WebToNative.decode(["type": "terminal_resume", "thread_id": "trip", "keys": "ls"]) == nil)
  }

  // MARK: shell -> page

  @Test func aThreadCalledMainIsLeftOutSoItCanNeverStandInForMain() {
    let f = file(["main": ("live", nil), "trip": ("live", nil)])
    let items = TerminalSessions.items(entries: SessionSwitcher.entries(main: running, workers: f), workers: f)
    #expect(items.map(\.id) == ["main", "trip"])
    #expect(items[0].name == "Main")
  }

  @Test func textFromAFileIsCleanedAndCappedBeforeItReachesThePage() {
    var f = file(["f": ("failed", "boom")])
    f.threads["f"]?.error = .init(code: "boom", detail: "\u{1B}[2Jbad\n" + String(repeating: "é", count: 900), at: "2026-11-05T00:00:00Z")
    let items = TerminalSessions.items(entries: SessionSwitcher.entries(main: running, workers: f), workers: f)
    let d = items.first { $0.id == "f" }!.detail
    #expect(!d.contains("\u{1B}") && !d.contains("\n"))
    #expect(d.utf16.count <= 600)
    #expect(NativeToWeb.validated(.terminalSessions(items)) != nil, "what we build passes our own check of the page's rules")
  }

  // MARK: which session a tab means

  @Test func theTargetIsTheListsSessionNeverAnythingThePageSent() {
    let f = file(["trip": ("live", nil), "p": ("parked", nil), "x": ("failed", "boom")])
    let es = SessionSwitcher.entries(main: running, workers: f)
    func target(_ id: String) -> TerminalSessions.ThreadTarget {
      TerminalSessions.threadTarget(id, entries: es, workers: f) {
        SessionSwitcher.attachArgv(for: $0, tmux: "/opt/tmux", socket: "talos-test-9", configPath: "/c/tmux.conf")
      }
    }
    guard case .attach(let argv) = target("trip") else { Issue.record("a live thread attaches"); return }
    #expect(argv.suffix(3) == ["attach-session", "-t", "=t-trip"])
    #expect(argv.starts(with: ["/opt/tmux", "-L", "talos-test-9"]))
    if case .note(let n) = target("p") { #expect(n.contains("arked")) } else { Issue.record("a parked thread has no pane") }
    if case .note = target("x") {} else { Issue.record("a failed thread has no pane") }
    // a thread that happens to be called "agent" is t-agent: the page's word never becomes Main's session
    let g = file(["agent": ("live", nil)])
    let ge = SessionSwitcher.entries(main: running, workers: g)
    guard case .attach(let a) = TerminalSessions.threadTarget("agent", entries: ge, workers: g, attach: { SessionSwitcher.attachArgv(for: $0, tmux: "/t", socket: "s", configPath: "/c") }) else {
      Issue.record("a thread called agent attaches")
      return
    }
    #expect(a.last == "=t-agent")
    #expect(target("ghost") == .gone)
    #expect(target("main") == .gone, "Main has its own path")
    #expect(target("=agent") == .gone)
    #expect(TerminalSessions.threadTarget("trip", entries: nil, workers: nil) { _ in nil } == .gone)
    if case .note = TerminalSessions.threadTarget("trip", entries: es, workers: f, attach: { _ in nil }) {} else { Issue.record("no tmux argv = a line, not a crash") }
  }

  @Test func resumeIsHonouredOnlyForAThreadTheListShowsAsResumable() {
    let f = file(["trip": ("live", nil), "p": ("parked", nil), "o": ("off", nil), "x": ("failed", "boom"), "b": ("busy", nil)])
    let es = SessionSwitcher.entries(main: running, workers: f)
    func may(_ id: String) -> Bool { TerminalSessions.mayResume(id, entries: es, workers: f) }
    #expect(may("p") && may("o"))
    #expect(!may("trip") && !may("x") && !may("b"), "a running or failed session is never woken from the page")
    #expect(!may("main") && !may("ghost"))
    for bad in hostile { #expect(!may(bad), "\(bad)") }
  }
}
