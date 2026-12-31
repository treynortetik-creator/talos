import AppKit
import TalosDesktopCore

/// "Remove Talos from this Mac…" (Settings, This Mac, Setup): asked first; then the agent, the threads, the background helper and the scheduler
/// stop and leave the login items, and Talos quits and shows itself in Finder for the Trash. It clears the draft transfer file. The agent's folder, notes,
/// messages and schedules stay, and are shown in Finder too when the person ticks that.
@MainActor
final class RemoveTalos: ObservableObject {
  static let shared = RemoveTalos()

  @Published private(set) var isRunning = false

  enum Outcome: Sendable {
    case off
    /// All of this Talos is off; the background helper is another Talos folder's and stays on.
    case foreignHelper
    case stillOn
  }

  private func finish(_ show: [URL]) {
    if !show.isEmpty { NSWorkspace.shared.activateFileViewerSelecting(show) }
    RelaunchGuard.shared.deliberateQuit()
    NSApp.terminate(nil)
  }

  static func question(serverHere: Bool = false, ownServer: Bool = false) -> NSAlert {
    let moved = MovedAwayController.shared.moved != nil && serverHere
    var body = MacWords.removeBody
    if moved { body += "\n\n" + MovedAway.removeServer }
    if ownServer { body += "\n\n" + MacWords.removeOwnServer }
    // after a move the server works for the other Mac: nothing here may say to delete it
    if MovedAwayController.shared.moved == nil, WebController.shared.onRailway { body += "\n\n" + MacWords.removeRailway }
    let a = alert(MacWords.removeTitle, body, [MacWords.removeButton, "Cancel"])
    a.buttons[0].hasDestructiveAction = true
    return a
  }

  static func afterwards() -> NSAlert {
    let a = alert(MacWords.removedTitle, MovedAwayController.shared.moved == nil ? MacWords.removedBody : MacWords.removedMovedBody, [MacWords.removedButton])
    a.showsSuppressionButton = true
    a.suppressionButton?.title = MacWords.removedShowRest
    return a
  }

  /// The agent is stopped by then, so going on as if nothing happened is no choice: again, or quit.
  static func notDone() -> NSAlert {
    alert(MacWords.removeFailedTitle, MacWords.removeFailedBody, [OnboardingCopy.tryAgain, "Quit Talos"])
  }

  /// Trying again does not help: that helper is not this Talos's to stop.
  static func foreignHelper() -> NSAlert { alert(MacWords.removeFailedTitle, MacWords.removeForeignBody, [MacWords.removedButton]) }
  static func updating() -> NSAlert { alert(MacWords.removeUpdatingTitle, MacWords.removeUpdatingBody, ["OK"]) }

  static func alert(_ title: String, _ body: String, _ buttons: [String]) -> NSAlert {
    let a = NSAlert()
    a.messageText = title
    a.informativeText = body
    for b in buttons { a.addButton(withTitle: b) }
    return a
  }

  func run(model: SupervisorController) {
    guard !isRunning, Self.question(serverHere: Self.serverHere(model), ownServer: Self.ownServer(model)).runModal() == .alertFirstButtonReturn else { return }
    isRunning = true
    Task {
      // an update would bring back what is taken off here: none starts from now on, and one that is going in is not cut
      if let updater = model.autoUpdater, await Task.detached(operation: { !updater.holdForRemoval() }).value {
        isRunning = false
        _ = Self.updating().runModal()
        return
      }
      var outcome = await Self.leave(model)
      while outcome == .stillOn {
        guard Self.notDone().runModal() == .alertFirstButtonReturn else { return finish([]) }
        outcome = await Self.leave(model)
      }
      if outcome == .foreignHelper {
        _ = Self.foreignHelper().runModal()
        return finish([Bundle.main.bundleURL])
      }
      let a = Self.afterwards()
      _ = a.runModal()
      finish([Bundle.main.bundleURL] + (a.suppressionButton?.state == .on ? Self.kept(model) : []))
    }
  }

  /// A Talos server of this Talos on this Mac: the start file that `offOthers` (launchd-off-all.ts) takes away.
  private static func serverHere(_ model: SupervisorController) -> Bool {
    let plist = try? String(contentsOfFile: NSHomeDirectory() + "/Library/LaunchAgents/com.talos.relay-local.plist", encoding: .utf8)
    return plist?.contains("<string>\(model.workersHome)/relay-local/data</string>") == true
  }

  /// The server inside this app runs for this Talos (own-server.ts wrote its start file).
  private static func ownServer(_ model: SupervisorController) -> Bool {
    let plist = try? String(contentsOfFile: NSHomeDirectory() + "/Library/LaunchAgents/com.talos.own-server.plist", encoding: .utf8)
    return plist?.contains("<string>\(model.workersHome)/own-server/data</string>") == true
  }

  /// What stays on the Mac, as far as it is there.
  private static func kept(_ model: SupervisorController) -> [URL] {
    let home = NSHomeDirectory()
    return [model.configNow.expandedAgentDir(home: home), model.workersHome, home + "/.config/chronos"]
      .filter { FileManager.default.fileExists(atPath: $0) }.map { URL(fileURLWithPath: $0) }
  }

  private static func leave(_ model: SupervisorController) async -> Outcome {
    let home = PathUtil.expandTilde(model.workersHome, home: NSHomeDirectory())
    await ServerDraftFile.store.clear(home: home)
    let login = LoginItemController.shared.set(false)
    let out = await stopEverything(model, moved: false)
    if !login { DesktopLog.setup("remove Talos: Talos is still in the login items") }
    return login ? out : .stillOn
  }

  /// The agent and the threads first, by the way every quit stops them; then what starts at login. `moved`: the agent is on another Mac now,
  /// which may work with a Talos server on this one, so that stays on until the person removes Talos here.
  static func stopEverything(_ model: SupervisorController, moved: Bool) async -> Outcome {
    if let quit = QuitCoordinator.shared.hooks {
      quit.stop()
      let until = quit.uptime() + quit.limit
      while !quit.isStopped() {
        guard quit.uptime() < until else {
          DesktopLog.setup("remove Talos: the agent or a thread did not stop")
          return .stillOn
        }
        try? await Task.sleep(nanoseconds: 200_000_000)
      }
    }
    guard model.configured else { return .off }
    return await SuperviseAgentHost.shared.turnOff(config: model.configNow, home: model.workersHome, moved: moved)
  }
}
