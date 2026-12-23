import Foundation
import Testing

@testable import TalosDesktopCore

/// The menu's line for thread sessions is judged by what the worker manager says about the thread now, never by Main's phase or
/// Main's question (`SupervisorNotice.isStale` hides every "needs you" line while Main is not waiting).
@Suite("Thread session menu notices")
struct ThreadNoticesTests {
  let names = ["t_sales": "Sales", "t_ops": "Ops"]

  @Test func aWaitingThreadIsShownByNameWithThePromptItShowsNow() {
    var n = ThreadNotices()
    n.set(.waiting, thread: "t_sales")
    let line = n.line(waiting: ["t_sales": "trust this folder"], failed: [], names: names)
    #expect(line == "Talos needs you at the Mac: the Sales agent is waiting on a 'trust this folder' prompt. Choose Mac Permissions & Startup → Advanced → Show my agent's screen.")
    #expect(!line.contains("t_sales"), "the name, not the id")
    // Main's rule would hide exactly this line while Main runs with nothing waiting: it must never be applied to it
    #expect(SupervisorNotice.isStale(line, phase: .running, needsYou: false), "control: Main's rule calls it stale")
  }

  @Test func theLineGoesOnceTheThreadNoLongerWaits() {
    var n = ThreadNotices()
    n.set(.waiting, thread: "t_sales")
    #expect(n.line(waiting: [:], failed: [], names: names).isEmpty, "answered: nothing is said")
    // and it comes back with the prompt as it is now if the thread waits again before a new event
    #expect(n.line(waiting: ["t_sales": "sign in"], failed: [], names: names).contains("'sign in'"))
  }

  @Test func everyFailureCodeHasItsOwnPlainLine() {
    let codes = ["crash_loop", "start_failed", "needs_mac", "resume_missing", "folder_claimed", "mode_escalation_denied"]
    var seen = Set<String>()
    for code in codes {
      var n = ThreadNotices()
      n.set(.failed(code: code), thread: "t_sales")
      let line = n.line(waiting: [:], failed: ["t_sales"], names: names)
      #expect(line.hasPrefix("The Sales agent"), "\(code): \(line)")
      #expect(line.hasSuffix("Choose Mac Permissions & Startup → Advanced → Show my agent's screen for the reason."), "\(code)")
      #expect(!line.contains(code), "the code is ours, not the owner's word")
      seen.insert(line)
    }
    #expect(seen.count == codes.count, "one line per code")
    #expect(ThreadNotices.failedLine(name: "Sales", code: "crash_loop").contains("kept stopping"))
    #expect(ThreadNotices.failedLine(name: "Sales", code: "start_failed").contains("didn't start"))
    #expect(ThreadNotices.failedLine(name: "Sales", code: "needs_mac").contains("only this Mac can answer"))
  }

}

/// desktop.json can name another Talos home after the app opened. The worker manager moves only when nothing of ours runs from the
/// old one; otherwise the owner is told a restart is needed.
@Suite("Talos home change")
struct TalosHomeChangeTests {

  @Test func aNewHomeMovesTheWorkersOnlyWhenNoneMayBeRunning() {
    #expect(TalosHomeChange.plan(built: "/home/alex/.config/talos/app", wanted: "/home/alex/th", workersMayRun: false) == .move)
    #expect(TalosHomeChange.plan(built: "/home/alex/.config/talos/app", wanted: "/home/alex/th", workersMayRun: true) == .restartNeeded)
  }

}
