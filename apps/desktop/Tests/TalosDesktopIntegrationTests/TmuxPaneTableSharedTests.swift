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

  static func ok(_ out: String) -> RunResult { RunResult(status: 0, stdout: Data(out.utf8), stderr: Data(), timedOut: false) }

  /// The supervisor's table: what `list-panes -a` printed, as it would be kept.
  private func publish(_ h: TmuxPtyHost, _ rows: [String]) {
    _ = h.paneTable.read(maxAge: 0) { Self.ok(rows.joined(separator: "\n") + "\n") }
  }

  private func row(_ session: String, _ pane: String, pid: Int32 = getpid()) -> String {
    "\(pane)|\(pid)|0|||1700000000|1700000000|0|1|1|\(session)"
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
}
