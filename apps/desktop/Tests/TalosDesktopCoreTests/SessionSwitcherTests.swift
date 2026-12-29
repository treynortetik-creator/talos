import Foundation
import Testing
@testable import TalosDesktopCore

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
}
