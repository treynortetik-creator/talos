import Foundation
import Testing
@testable import TalosDesktopCore

/// ITEM 1: the Terminals window's list, the pure half.
@Suite("Session switcher model")
struct SessionSwitcherTests {
  func file(_ entries: [String: (state: String, error: String?)]) -> WorkersFile {
    var f = WorkersFile(supervisor: .init(pid: 1, heartbeat_at: "2026-11-05T00:00:00Z", workers_supported: true, main_pane_pid: 2))
    for (id, v) in entries {
      var e = WorkersFile.Entry(threadId: id, cwd: "/home/alex/proj-\(id)")
      e.state = v.state
      if let code = v.error { e.error = .init(code: code, detail: "boom", at: "2026-11-05T00:00:00Z") }
      f.threads[id] = e
    }
    return f
  }
  let running = SessionSwitcher.MainFacts(state: .running, hasScreen: true)

  @Test func listsMainFirstThenEveryThreadByNameWithItsBadge() {
    let f = file([
      "b": ("busy", nil), "a": ("live", nil), "c": ("parked", nil), "d": ("stopping", nil), "e": ("failed", "crash_loop"),
      "g": ("parking", nil),
    ])
    let es = SessionSwitcher.entries(main: running, workers: f, names: ["a": "Zeta", "b": "alpha", "c": "Mid", "d": "Dee", "e": "Eve"])
    #expect(es.map(\.title) == ["Main", "alpha", "Dee", "Eve", "g", "Mid", "Zeta"])
    let byId = Dictionary(uniqueKeysWithValues: es.map { ($0.id, $0.badge) })
    #expect(byId["main"] == .live)
    #expect(byId["b"] == .working)
    #expect(byId["a"] == .idle)
    #expect(byId["c"] == .parked)
    #expect(byId["d"] == .stopping)
    #expect(byId["g"] == .stopping)
    #expect(byId["e"] == .failed)
    #expect(es.map(\.badge.text).contains("Needs you") == false)
  }

  /// R1-7: the session an entry attaches to is derived from the thread id; the `tmux` field in workers.json is never used.
  @Test func theSessionNameComesFromTheIdNeverFromTheFile() throws {
    var f = file(["trip": ("live", nil), "garden": ("live", nil)])
    f.threads["trip"]?.tmux = "agent"  // a file that points trip at main's session
    f.threads["garden"]?.tmux = "bad name; rm -rf"
    let es = SessionSwitcher.entries(main: running, workers: f)
    let trip = try #require(es.first { $0.id == "trip" })
    let garden = try #require(es.first { $0.id == "garden" })
    #expect(trip.tmuxSession == "t-trip")
    #expect(garden.tmuxSession == "t-garden")
    #expect(SessionSwitcher.attachArgv(for: trip, tmux: "/t", socket: "s", configPath: "/c")?.last == "=t-trip")
    #expect(ThreadSessions.rows(from: f).first { $0.threadId == "trip" }?.tmuxSession == "t-trip")
    #expect(SessionSwitcher.content(for: trip, workers: f) == .attach(session: "t-trip"))
  }

  /// The switch targets the picked entry's own session by exact name, on the Talos socket, never another thread's.
  @Test func theSwitchActionTargetsTheRightTmuxSession() throws {
    let f = file(["trip": ("live", nil), "garden": ("busy", nil), "p": ("parked", nil)])
    let es = SessionSwitcher.entries(main: running, workers: f)
    func argv(_ id: String) -> [String]? {
      SessionSwitcher.attachArgv(for: es.first { $0.id == id }!, tmux: "/opt/tmux", socket: "talos-test-1", configPath: "/c/tmux.conf")
    }
    let trip = try #require(argv("trip"))
    #expect(trip.starts(with: ["/opt/tmux", "-L", "talos-test-1", "-f", "/c/tmux.conf"]))
    #expect(trip.suffix(3) == ["attach-session", "-t", "=t-trip"])
    #expect(try #require(argv("garden")).last == "=t-garden")
    #expect(try #require(argv("main")).last == "=agent")
    #expect(argv("p") == nil, "a parked thread has nothing to attach to")
  }

  // MARK: Main on the SDK has no terminal

  @Test func sdkMainRunningIsLiveWithNoTerminalToAttachEvenIfAScreenIsReported() {
    let e = SessionSwitcher.mainEntry(.init(state: .running, hasScreen: true, onSdk: true))
    #expect(e.badge == .live)
    #expect(e.canAttach == false)
    #expect(e.detail.contains("no terminal"))
    #expect(SessionSwitcher.content(for: e, workers: nil) == .note(e.detail))
  }

  @Test func eachControlThatWasDroppedSaysWhichOne() {
    #expect(WorkerNotice.controlDroppedLine(action: "restart")?.contains("did not restart this thread's session") == true)
    #expect(WorkerNotice.controlDroppedLine(action: "fresh")?.contains("did not start a fresh conversation") == true)
    #expect(WorkerNotice.controlDroppedLine(action: "resume")?.contains("did not resume this thread's session") == true)
  }
}
