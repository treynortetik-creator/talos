import AppKit
import TalosDesktopCore

/// "Turn your schedules on again?": asked once, at the first start after "Remove Talos from this Mac", when schedules were on then. Yes does
/// what "Turn on" in Schedules does; after Not now they stay off, and Schedules says so. Nothing else turns them on.
@MainActor
enum SchedulesAgain {
  /// The question, and whether the scheduler is back already. A test replaces them.
  static var ask: (NSAlert) -> NSApplication.ModalResponse = { NSApplication.shared.activate(ignoringOtherApps: true); return $0.runModal() }
  static var timerIsBack: () -> Bool = {
    FileManager.default.fileExists(atPath: NSHomeDirectory() + "/Library/LaunchAgents/io.github.chronos.tick.plist")
  }
  /// The windows of the start come first.
  static let after: TimeInterval = 2

  static func question() -> NSAlert {
    RemoveTalos.alert(MacWords.schedulesAgainTitle, MacWords.schedulesAgainBody, [MacWords.schedulesAgainYes, MacWords.schedulesAgainNo])
  }
  static func failed(hasRelay: Bool = WebController.shared.hasRelay) -> NSAlert {
    RemoveTalos.alert(MacWords.schedulesFailedTitle, hasRelay ? MacWords.schedulesFailedBody : MacWords.schedulesFailedAlone, ["OK"])
  }

  /// True when it is to be asked now. The note goes first, so it is never asked at another start.
  static func due(home: String) -> Bool {
    let note = home + "/" + SuperviseAgent.askSchedulesFile
    guard FileManager.default.fileExists(atPath: note), (try? FileManager.default.removeItem(atPath: note)) != nil else { return false }
    return !timerIsBack()
  }

  static func askIfDue(config: DesktopConfig, home: String) {
    guard due(home: home) else { return }
    // a timer, not a main-queue block: while the question is open the agent's start goes on (#1865)
    _ = Timer.scheduledTimer(withTimeInterval: after, repeats: false) { _ in
      MainActor.assumeIsolated {
        guard ask(question()) == .alertFirstButtonReturn else { return }
        Task { @MainActor in
          if await !SuperviseAgentHost.shared.turnSchedulesOn(config: config, home: home) { _ = ask(failed()) }
        }
      }
    }
  }
}
