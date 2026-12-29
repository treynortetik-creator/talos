import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

extension Rig {

  /// A cold start whose dialog is refused: the question is raised, nothing is pressed, and the dialog is still there a while later.
  func expectHeldAtNeedsYou(
    sourceLocation: SourceLocation = #_sourceLocation
  ) {
    let cap: Double = kind == .tmux ? 30 : 10
    #expect(wait(cap) { screenContains(DialogMatcher.Strings.devTitle) }, "dialog shown", sourceLocation: sourceLocation)
    let question = Supervisor.NeedsYou.confirmColdStart
    #expect(
      wait(20) { sup.tickNow(); return sup.status.needsYou == question },
      "needsYou \(String(describing: sup.status.needsYou)), audit: \(audit)", sourceLocation: sourceLocation)
    for _ in 0..<3 {
      usleep(150_000)
      sup.tickNow()
    }
    #expect(screenContains(DialogMatcher.Strings.devTitle), "no keypress: the dialog is still up", sourceLocation: sourceLocation)
    #expect(phase() == .starting, "\(phase())", sourceLocation: sourceLocation)
  }
}

@Suite("Main accepts the development-channels warning")
struct DevChannelsAcceptTests {
  // MARK: accepted

  @Test(arguments: bothHosts)
  func theExactScreenOnAColdStartIsAccepted(kind: HostKind) throws {
    let r = try Rig(kind, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.start()
    let cap: Double = kind == .tmux ? 30 : 10
    #expect(r.wait(cap) { r.sup.tickNow(); return isRunning(r.phase()) }, "running with no human Enter: \(r.phase()), audit: \(r.audit)")
    #expect(r.sup.status.needsYou == nil)
    // an auto-accept never stores the launch fingerprint (only the owner's own Enter does): it stays what the rig stored before the start
    #expect(r.config.confirmedLaunch == r.seededLaunch, "\(String(describing: r.config.confirmedLaunch))")
  }

  /// tmux, except that `list-clients` fails: the clients cannot be read, which counts as typing.
  @Test(.enabled(if: Rig.hasTmux))
  func clientsThatCannotBeReadCountAsTyping() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let shim = r.root + "/tmux-clients-shim"
    try """
    #!/bin/bash
    for a in "$@"; do
      if [ "$a" = list-clients ]; then echo 'list-clients: broken' >&2; exit 1; fi
    done
    exec '\(Rig.tmuxPath!)' "$@"
    """.write(toFile: shim, atomically: true, encoding: .utf8)
    chmod(shim, 0o755)
    r.tmuxBin = shim
    r.makeSupervisor()
    r.start()
    r.expectHeldAtNeedsYou()
  }

  /// tmux, except that once the supervisor has looked at the clients (its decision), the pane reads as another screen: the Enter is not sent.
  @Test(.enabled(if: Rig.hasTmux))
  func aScreenThatChangedBetweenTheDecisionAndTheEnterGetsNoEnter() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let shim = r.root + "/tmux-changed-shim"
    let flag = r.root + "/changed"
    let seen = r.root + "/dialog-seen"
    let sends = r.root + "/sends"
    // Armed only once a capture has shown the dialog: a `list-clients` before that (the restart check's first write) is not the decision
    // for it, and the fake claude may not have drawn it yet. The first `list-clients` after that is the decision; the pane then reads as another screen.
    try """
    #!/bin/bash
    for a in "$@"; do
      case "$a" in
        list-clients) [ -e '\(seen)' ] && : > '\(flag)' ;;
        send-keys) echo x >> '\(sends)' ;;
        capture-pane)
          if [ -e '\(flag)' ]; then printf ' > working\\n'; exit 0; fi
          out=$('\(Rig.tmuxPath!)' "$@"); rc=$?
          printf '%s\\n' "$out"
          case "$out" in *'WARNING: Loading development channels'*) : > '\(seen)' ;; esac
          exit $rc ;;
      esac
    done
    exec '\(Rig.tmuxPath!)' "$@"
    """.write(toFile: shim, atomically: true, encoding: .utf8)
    chmod(shim, 0o755)
    r.tmuxBin = shim
    r.makeSupervisor()
    r.start()
    #expect(r.wait(30) { r.sup.tickNow(); return r.audit.contains("auto_confirm_refused kind=cold reason=screenChanged") }, "audit: \(r.audit)")
    for _ in 0..<5 { r.sup.tickNow() }
    #expect(!FileManager.default.fileExists(atPath: sends), "no key was sent")
    #expect(r.autoConfirms == 0, "audit: \(r.audit)")
    // the dialog is still there on the real pane
    let real = ProcessRunner.run([Rig.tmuxPath!, "-L", r.socket, "capture-pane", "-p", "-t", "=agent:"], env: r.loginEnv).out
    #expect(real.contains(DialogMatcher.Strings.devTitle), "\(real)")
  }
}
