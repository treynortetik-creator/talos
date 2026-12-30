import Foundation
import SwiftTerm
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// D2 review: the viewer's real pty into a real tmux server on the Rig's private socket, under the app's real tmux.conf.
private final class Viewer: LocalProcessDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var _exit: Int32??
  var exited: Bool { lock.withLock { _exit != nil } }
  func processTerminated(_ source: LocalProcess, exitCode: Int32?) { lock.withLock { _exit = .some(exitCode) } }
  func dataReceived(slice: ArraySlice<UInt8>) {}
  func getWindowSize() -> winsize { winsize(ws_row: 40, ws_col: 120, ws_xpixel: 0, ws_ypixel: 0) }
}

private func attach(_ r: Rig, _ d: Viewer) -> LocalProcess {
  let argv = TmuxCommands(tmux: Rig.tmuxPath!, socket: r.socket, configPath: Rig.tmuxConf).attach()
  var env = r.loginEnv
  env["TMUX"] = nil
  env["TERM"] = "xterm-256color"
  let p = LocalProcess(delegate: d, dispatchQueue: DispatchQueue(label: "rv-viewer"))
  p.startProcess(executable: argv[0], args: Array(argv.dropFirst()), environment: env.keys.sorted().map { "\($0)=\(env[$0] ?? "")" })
  return p
}

private func tmux(_ r: Rig, _ a: String...) -> String {
  ProcessRunner.run([Rig.tmuxPath!, "-L", r.socket, "-f", Rig.tmuxConf] + a, env: r.loginEnv).out
}

private func sgr(_ button: Int, _ x: Int, _ y: Int, press: Bool = true) -> ArraySlice<UInt8> {
  Array("\u{1B}[<\(button);\(x);\(y)\(press ? "M" : "m")".utf8)[...]
}

@Suite("Review D2: viewer (real tmux, private socket)", .serialized, .enabled(if: Rig.hasTmux))
struct ReviewD2ViewerTests {

  /// A middle click (SwiftTerm forwards otherMouseDown) pastes tmux's buffer into the agent as typed input. A double-click
  /// fills that buffer, so the text needs no setup; a Return in it answers whatever is on screen.
  @Test func aMiddleClickTypesNothingIntoTheAgent() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog.sh", configure: { $0.autoConfirmRestart = false })
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.screenContains(DialogMatcher.Strings.devTitle) })
    #expect(r.wait(5) { r.sup.status.needsYou == .confirmColdStart })
    let d = Viewer()
    let v = attach(r, d)
    defer { v.terminate() }
    #expect(r.wait(5) { v.running })
    #expect(r.wait(10) { !tmux(r, "list-clients").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }, "the viewer attached")
    _ = tmux(r, "set-buffer", "--", "anything\r")
    #expect(v.typeDirectly(sgr(1, 10, 10)))
    usleep(60_000)
    #expect(v.typeDirectly(sgr(1, 10, 10, press: false)))
    usleep(1_000_000)  // timing-ok: a negative window, nothing may come in it
    #expect(r.config.session.confirmedAt == nil, "a pasted Return answered the dev-channel dialog")
    #expect(r.screenContains(DialogMatcher.Strings.devTitle), "the dialog is still up")
  }

  /// A restart Enter that tmux definitely failed to deliver (an overloaded server: exit 1) is not "the one Enter": it does
  /// not count, the dialog stays up, and the next tick sends it again. Before the fix `send` returned nothing, the supervisor
  /// counted it as pressed, and the restart ended at `auto_confirm_no_notice` (stopped).
  @Test func aRestartEnterThatFailedIsSentAgain() throws {
    var t = Supervisor.Timings()
    t.tick = 0.2
    t.agentsPoll = 0.5
    let r = try Rig(.tmux, scenario: "crash-after.sh", env: ["FAKE_CRASH_ON_FILE": "1"], timings: t)
    defer { r.teardown() }
    let flag = r.root + "/fail-next-send"
    let shim = r.root + "/tmux-failsend"
    try """
    #!/bin/bash
    for a in "$@"; do
      if [ "$a" = if-shell ] && [ -f '\(flag)' ]; then rm -f '\(flag)'; echo "error connecting to the socket (Resource temporarily unavailable)" >&2; exit 1; fi
    done
    exec '\(Rig.tmuxPath!)' "$@"
    """.write(toFile: shim, atomically: true, encoding: .utf8)
    chmod(shim, 0o755)
    r.tmuxBin = shim
    r.makeSupervisor()  // not started yet: same socket and config, now talking to tmux through the shim
    try coldStartConfirmed(r)  // its Enter is the supervisor's too; start 1 crashes only when the file below says so
    FileManager.default.createFile(atPath: flag, contents: nil)  // the restart's first Enter fails
    FileManager.default.createFile(atPath: r.stateDir + "/crash-now", contents: Data())  // now start 1 crashes
    #expect(r.wait(30) { r.starts.count >= 2 })
    #expect(r.wait(20) { r.audit.contains("auto_confirm_send_failed") }, "the shim never fired: \(r.audit)")
    #expect(r.wait(20) { isRunning(r.phase()) && r.sup.status.needsYou == nil }, "\(r.phase()) \(String(describing: r.sup.status.needsYou))")
    #expect(r.starts.count == 2, "\(r.starts.count) starts")
    #expect(r.autoConfirms == 2, "the cold start's Enter and the retried one were recorded: \(r.audit)")
  }
}
