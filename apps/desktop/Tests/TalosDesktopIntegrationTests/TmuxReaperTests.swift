import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// A test run that is killed before its teardown must not leave its tmux servers behind (`TmuxReaper`). The "run" here is a
/// `sleep` of the test's own, and the servers carry its pid in their socket names, as a run's own do.
@Suite("A killed test run leaves no tmux server", .serialized, .enabled(if: Rig.hasTmux))
struct TmuxReaperTests {
  private func tmux(_ socket: String, _ a: [String]) -> RunResult {
    ProcessRunner.run([Rig.tmuxPath!, "-L", socket, "-f", Rig.tmuxConf] + a, env: ["PATH": "/usr/bin:/bin"], timeout: 30)
  }

  @Test func theServersOfARunThatIsGoneAreEndedAndNoOtherRunsAre() throws {
    let run = Process()
    run.executableURL = URL(fileURLWithPath: "/bin/sleep")
    run.arguments = ["300"]
    try run.run()
    defer { if run.isRunning { run.terminate() } }
    let tag = UInt32.random(in: 0...UInt32.max)
    let theirs = ["talos-test-\(run.processIdentifier)-\(tag)", "talos-test-rv-\(run.processIdentifier)-\(tag)"]
    let other = "talos-test-\(getpid())-reaper\(tag)"
    TmuxReaper.watchThisRun()
    defer {
      for s in theirs + [other] {
        _ = tmux(s, ["kill-server"])
        unlink(Rig.tmuxSocketPath(s))
      }
    }
    // a pane that has ended stays (`remain-on-exit` in the app's tmux.conf), so nothing but a kill ends these servers
    for s in theirs + [other] { #expect(tmux(s, ["new-session", "-d", "-s", "agent", "--", "/bin/sh", "-c", "exit 0"]).ok) }
    #expect(TmuxReaper.start(watching: run.processIdentifier))
    for s in theirs { #expect(tmux(s, ["has-session", "-t", "=agent"]).ok, "control: \(s) is up while its run is") }
    run.terminate()
    run.waitUntilExit()
    for s in theirs {
      let gone = waitUntil(timeout: 30, observe: { FileManager.default.fileExists(atPath: Rig.tmuxSocketPath(s)) }) { !$0 }
      #expect(gone.ok, "\(s) outlived its run: \(gone)")
      #expect(!tmux(s, ["has-session", "-t", "=agent"]).ok)
    }
    #expect(tmux(other, ["has-session", "-t", "=agent"]).ok, "another run's server was ended")
  }
}
