import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// Main's host poll asks tmux about its pane once a second. When the thread-session supervisor has read every pane a moment ago (one
/// `list-panes -a`), that table answers and the host launches nothing. Anything the host or the supervisor sends that is not a read drops
/// the table. Scripted tmux: nothing here starts a real one.
@Suite("tmux host: the shared pane table", .serialized)
struct TmuxPaneTableSharedTests {
  final class Calls: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [[String]] = []
    func add(_ argv: [String]) { lock.withLock { all.append(argv) } }
    func count(_ word: String) -> Int { lock.withLock { all.filter { $0.contains(word) }.count } }
  }

  static func ok(_ out: String) -> RunResult { RunResult(status: 0, stdout: Data(out.utf8), stderr: Data(), timedOut: false) }
  static let own = "\(getpid())"

  private func host(_ calls: Calls, pid: Int32 = getpid(), screen: String = "") -> TmuxPtyHost {
    let dir = NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString.prefix(8))"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    return TmuxPtyHost(
      commands: TmuxCommands(tmux: "/usr/bin/true", socket: "talos-test-\(getpid())-shared\(UInt32.random(in: 0..<UInt32.max))", configPath: "/dev/null"),
      launchDir: dir, baseEnv: [:], pollInterval: 60,
      runner: { argv, _, _ in
        calls.add(argv)
        if argv.contains("show-option") || argv.contains("show-options") { return Self.ok("%1") }
        if argv.contains("display-message") { return Self.ok("\(pid)|0|||1700000000|1700000000|%1") }
        if argv.contains("capture-pane") { return Self.ok(screen) }
        return Self.ok("")
      },
      sendSignal: { _, _ in })
  }

  /// The supervisor's table: what `list-panes -a` printed, as it would be kept.
  private func publish(_ h: TmuxPtyHost, _ rows: [String]) {
    _ = h.paneTable.read(maxAge: 0) { Self.ok(rows.joined(separator: "\n") + "\n") }
  }

  private func row(_ session: String, _ pane: String, pid: Int32 = getpid()) -> String {
    "\(pane)|\(pid)|0|||1700000000|1700000000|0|1|1|\(session)"
  }

  /// Main's session is `agent`, its pane `%1`.
  @Test func aFreshTableAnswersTheHostsPaneReadWithoutALaunch() {
    let calls = Calls()
    let h = host(calls)
    _ = h.attachState()  // finds the pane id (`%1`) the way the app does
    let before = calls.count("display-message")
    publish(h, [row("t-alpha", "%7", pid: 1), row("agent", "%1", pid: 4242)])
    guard case .state(let s) = h.readPane(sharedAge: 5) else {
      Issue.record("no state")
      return
    }
    #expect(s.pid == 4242)
    #expect(calls.count("display-message") == before, "the host asked tmux although a table had just been read")
  }

  @Test func noTableOrAnOldOneMeansTheHostAsksForItself() {
    let calls = Calls()
    let h = host(calls)
    _ = h.attachState()
    let before = calls.count("display-message")
    _ = h.readPane(sharedAge: 5)  // none read yet
    #expect(calls.count("display-message") == before + 1)
    publish(h, [row("agent", "%1", pid: 4242)])
    Thread.sleep(forTimeInterval: 0.15)
    _ = h.readPane(sharedAge: 0.05)  // older than the host takes
    #expect(calls.count("display-message") == before + 2)
  }

  @Test func aSendDropsTheTable() {
    let calls = Calls()
    let h = host(calls)
    _ = h.attachState()
    publish(h, [row("agent", "%1", pid: 4242)])
    h.send(keys: [13])  // a key to the pane: what the table said before it is no longer true
    let before = calls.count("display-message")
    guard case .state(let s) = h.readPane(sharedAge: 5) else {
      Issue.record("no state")
      return
    }
    #expect(s.pid == getpid(), "the answer came from the table that the send had made old")
    #expect(calls.count("display-message") == before + 1)
  }

  @Test func theWorkersSideDropsItTooWhenItSendsAnything() {
    let calls = Calls()
    let h = host(calls)
    _ = h.attachState()
    publish(h, [row("agent", "%1", pid: 4242)])
    h.paneTable.invalidate()
    #expect(h.paneTable.peek(maxAge: 5) == nil)
  }

  @Test func aTableWithoutTheHostsPaneSaysGoneAndAnUnreadableRowSaysNothing() {
    let calls = Calls()
    let h = host(calls)
    _ = h.attachState()
    publish(h, [row("t-alpha", "%7")])
    if case .gone = h.readPane(sharedAge: 5) {} else { Issue.record("the pane is not in the table: gone, as `display-message -t %1` says") }
    publish(h, ["%1||0|||1700000000|1700000000|0|1|1|agent"])
    if case .unknown = h.readPane(sharedAge: 5) {} else { Issue.record("a row that does not read said something") }
  }

  @Test func aFailedTableIsNeverTakenForAnAnswer() {
    let calls = Calls()
    let h = host(calls)
    _ = h.attachState()
    _ = h.paneTable.read(maxAge: 0) { RunResult(status: 1, stdout: Data(), stderr: Data("no server running".utf8), timedOut: false) }
    let before = calls.count("display-message")
    _ = h.readPane(sharedAge: 5)
    #expect(calls.count("display-message") == before + 1, "a failed read was used as if it were a table")
  }

  /// The supervisor's `list-panes` began after the host announced its respawn and tmux answered it before the respawn ran: that table
  /// has Main's old pane in it. It is not kept once the respawn has finished.
  @Test func aTableReadWhileTheHostsOwnWriteRanIsNotKept() {
    let started = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    let socket = "talos-test-\(getpid())-m1\(UInt32.random(in: 0..<UInt32.max))"
    let dir = NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString.prefix(8))"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let h = TmuxPtyHost(
      commands: TmuxCommands(tmux: "/usr/bin/true", socket: socket, configPath: "/dev/null"),
      launchDir: dir, baseEnv: [:], pollInterval: 60,
      runner: { argv, _, _ in
        if argv.contains("respawn-pane") {
          started.signal()
          release.wait()
        }
        return Self.ok("")
      },
      sendSignal: { _, _ in })
    let done = DispatchSemaphore(value: 0)
    DispatchQueue.global().async {
      _ = h.tmux(["/usr/bin/true", "-L", socket, "-f", "/dev/null", "respawn-pane", "-k"])
      done.signal()
    }
    started.wait()
    publish(h, [row("agent", "%1", pid: 4242)])  // answered before the respawn ran
    release.signal()
    done.wait()
    #expect(h.paneTable.peek(maxAge: 5) == nil, "a table read while the write ran was kept after it")
  }

  final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var t = 5000.0
    var now: Double { lock.withLock { t } }
    func advance(_ s: Double) { lock.withLock { t += s } }
  }

  /// The screen the supervisor last read is kept for an exit report for a few seconds, by a clock the wall clock being set cannot move.
  @Test func theLastScreenIsAgedOnTheUptimeClock() {
    let clock = Clock()
    let h = host(Calls(), screen: "line one\nline two\n")
    h.uptime = { clock.now }
    _ = h.attachState()
    #expect(h.visibleRows() != nil)
    #expect(h.recentRows(maxAge: 2) != nil)
    clock.advance(100)
    #expect(h.recentRows(maxAge: 2) == nil, "a screen read 100 s ago was taken for a recent one")
  }
}
