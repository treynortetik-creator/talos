import AppKit
import SwiftUI
import TalosDesktopCore

/// The menu bar menu's Advanced submenu: the engineer items (the agent's own screen, the commands to copy, taking over a running
/// agent, the problem report). Technical words are allowed here and nowhere else in the menu (`MacWordsGuardTests`).
struct AdvancedMenuItems: View {
  @ObservedObject var model: SupervisorController
  var openWindow: (String) -> Void
  /// A test draws the submenu's items as a plain list (a picture of the open submenu); the real menu uses the submenu.
  var asList = false
  /// The threads the bridge runs on the SDK, as the runner's file says (StatusCoordinator), and what "Open terminal" does for one.
  var sdk = SdkMenu.Snapshot()
  @ObservedObject var helper = SuperviseAgentHost.shared

  var body: some View {
    if asList { items } else { Menu(MacWords.advancedMenu) { items } }
  }

  @ViewBuilder private var items: some View {
    Group {
      if let runtime = model.status.mainRuntime { Text(MainRuntimeChoice.menuLine(runtime, advanced: true)) }
      Button(MacWords.showAgentScreen) {
        if model.mainOnSdk {
          SdkTerminalAction.openMain(model: model)  // Main has no pane while the bridge runs it
        } else {
          TerminalWindowController.shared.attach(model: model)
          TerminalWindowController.shared.show()
        }
      }
      Button(MacWords.copyTerminalCommand) { model.copyTerminalCommand() }.disabled(!model.configured)
      if model.hostKind == .tmux { Button(MacWords.copyAttachCommand) { model.copyAttachCommand() } }
      if !sdk.rows.isEmpty {
        Divider()
        ForEach(sdk.rows, id: \.id) { row in
          Menu(row.title) {
            Button(SdkMenu.openTerminalTitle) { SdkTerminalAction.open(row.id, model: model) }.disabled(!row.canOpenTerminal)
          }
        }
        if let note = sdk.note { Text(note) }
      }
      Divider()
      if model.configured { Text(SuperviseAgent.advancedLine(helper.state)) }
      Button(MacWords.takeOver) { SettingsRouter.openAdopt(model: model) { openWindow($0) } }
      Button(OnboardingCopy.menuUseFolder) {
        openWindow("advanced-setup")
        NSApp.activate(ignoringOtherApps: true)
      }
      Divider()
      Button(MacWords.showProblemReport) { TalosApp.openLog(model: model) }
    }
  }
}
