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

  @Test func withNoServerOfOursItIsNotKeptButStillLogged() throws {
    let log = path()
    #expect(!TmuxRescue.apply(fail(), tmux: "/opt/homebrew/bin/tmux", bundledDir: nil, ownServerRuns: false, auditPath: log))
    #expect(try String(contentsOfFile: log, encoding: .utf8).contains("kept=0"))
  }

  @Test func theBundledTmuxCrashingIsNotKeptAndKeepsItsOwnLine() throws {
    let log = path()
    let dir = "/Applications/Talos.app/Contents/Resources/bin"
    #expect(!TmuxRescue.apply(fail(), tmux: dir + "/tmux", bundledDir: dir, ownServerRuns: true, auditPath: log), "the SDK move stands")
    #expect(!FileManager.default.fileExists(atPath: log), "TmuxFallback.audit writes that one")
    #expect(TmuxRescue.keeps(fail(timedOut: true), bundled: true, ownServerRuns: true), "a time-out stays kept, as before")
  }

  @Test func aWorkingTmuxIsNeverTouched() {
    #expect(!TmuxRescue.apply(TmuxHealth.Check(works: true, fresh: true), tmux: "/opt/homebrew/bin/tmux", bundledDir: nil, ownServerRuns: true, auditPath: path()))
  }
}
