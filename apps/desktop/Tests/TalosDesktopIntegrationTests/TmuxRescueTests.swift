import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

/// #1827 (A): on Dante's Mac the owner's tmux failed its start-up probe (not a time-out) just after the swap while Talos's own tmux server, with
/// Main's pane in it, was running. The app dropped to its own terminal, the attach look said "not running" for good, and the cold start found Main's
/// own claude holding the channels: Blocked. A failed owner's tmux is now kept while our server runs, and every failure is in the log.
@Suite("tmux probe failure with our own server running", .serialized)
struct TmuxRescueTests {
  private func path() -> String { NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString.prefix(8)).log" }
  private func fail(timedOut: Bool = false) -> TmuxHealth.Check { TmuxHealth.Check(works: false, reason: "exit status 1", fresh: true, timedOut: timedOut) }

  @Test func aNonTimeoutFailureOfTheOwnersTmuxIsKeptWhileOurServerRunsAndIsLogged() throws {
    let log = path()
    let kept = TmuxRescue.apply(fail(), tmux: "/opt/homebrew/bin/tmux", bundledDir: "/Applications/Talos.app/Contents/Resources/bin", ownServerRuns: true, auditPath: log)
    #expect(kept)
    let text = try String(contentsOfFile: log, encoding: .utf8)
    #expect(text.contains("tmux_probe_failed reason=exit_status_1 timed_out=0 own_server=1 kept=1"), Comment(rawValue: text))
  }

}
