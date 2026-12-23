import Foundation
import Testing

@testable import TalosDesktopCore

/// The menu under the Talos head was cut to a few items. Nothing it did may be lost, and nothing that ends something may be in it.
@Suite("Menu: moved, not lost (source check)")
struct MenuMovedTests {
  static func text(_ f: String) throws -> String {
    var u = URL(fileURLWithPath: #filePath)
    for _ in 0..<3 { u.deleteLastPathComponent() }
    return try String(contentsOf: u.appendingPathComponent("Sources/TalosDesktop/" + f), encoding: .utf8)
  }

  /// The menu calls nothing that stops, resets, disconnects or starts over: those live in Settings beside their words.
  @Test func tryAgainAlsoRepeatsTheServerCheck() throws {
    let menu = try String(
      contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().appending(path: "../../Sources/TalosDesktop/StatusMenu.swift"),
      encoding: .utf8)
    let start = try #require(menu.range(of: "case .tryAgain:"))
    let body = menu[start.upperBound...].prefix(80)
    #expect(body.contains("web.retryNow()") && body.contains("status.pollRelay()"), Comment(rawValue: String(body)))
  }

  @Test func theMenuEndsNothingButTheAppItself() throws {
    let menu = try Self.text("StatusMenu.swift")
    for call in [
      "model.stop()", "model.resetAndStart", "model.startAnyway", "stopOthersAndContinue", "startNewConversation", "forgetThisMac",
      "SignOutAction", "model.perform(action",
    ] {
      #expect(!menu.contains(call), Comment(rawValue: call))
    }
    // no submenus: `Menu(` as a word of its own (`quitFromMenu()` is not one)
    #expect(menu.range(of: "(?<![A-Za-z])Menu\\(", options: .regularExpression) == nil)
    // the one card action the menu runs is Start, checked at the press: never whatever the card holds by then
    #expect(menu.components(separatedBy: ".perform(").count == 2)
    #expect(menu.contains("if model.notRunningCard?.action == .start { model.perform(.start) }"))
    // Quit is the one item, and it follows what runs, not what is saved
    #expect(menu.contains("let keeps = model.hostKind == .tmux"))
    #expect(menu.contains("if keeps { model.quitFromMenu() } else { model.stopThenQuit() }"))
  }

  /// The keys the menu shows, each on its item, and a divider above Quit.
  @Test func theMenuShowsItsKeysAndQuitStandsApart() throws {
    let menu = try Self.text("StatusMenu.swift")
    #expect(menu.contains("StatusMenuModel.showsRestart(configured: model.configured, fix: line.fix)"))
    let items = menu.components(separatedBy: "Button(")
    for (title, key) in [("MacWords.openTalos", "t"), ("MacWords.sendQuickMessage", "n"), ("MacWords.settings", ","), ("StatusMenuModel.quitTitle", "q")] {
      let item = items.first { $0.hasPrefix(title) }
      #expect(item?.contains(".keyboardShortcut(\"\(key)\")") == true, Comment(rawValue: title))
    }
    let beforeQuit = try #require(menu.components(separatedBy: "Button(StatusMenuModel.quitTitle").first)
    let afterWindow = try #require(beforeQuit.components(separatedBy: "Button(MacWords.macWindowItem)").last)
    #expect(afterWindow.contains("Divider()"))
  }

  /// Each action that left the menu is called from the Mac window.
  @Test func everyMovedActionHasAHomeInTheWindow() throws {
    let homes: [(String, [String])] = [
      (
        "SettingsAgentTab.swift",
        [
          "model.stop()", "model.start()", "model.startNewConversation()", "model.startSdkMainFromMenu()", "model.perform(action)",
          "model.stopThenQuit()", "model.dismissNotice()", "model.dismissThreadNotice()", "model.canDismissThreadNotice",
          "offersQuitAndStop(keepsAgent: model.hostKind == .tmux, onSdk: model.mainOnSdk)",
          "helper.dismissNotice()", "model.retrySuperviseAgent()", "model.threadNotice", "model.liveNotice", "MainRuntimeChoice.menuLine",
        ]
      ),
      ("AdvancedSettingsView.swift", ["menuUseFolder", "SdkTerminalAction.open(row.id", "MacWords.agentScreenName", "TerminalWindowController.shared.show()", "model.copyAttachCommand()", "model.copyTerminalCommand()", "model.findSessionToAdopt()", "TalosApp.openLog"]),
      ("SettingsGeneralTab.swift", ["HelpRouter.open(", #"openWindow(id: "about")"#, "updates.menuChoice()"]),
      ("SettingsPhoneTab.swift", ["SignInAction.startPhone", "SignInAction.start(model: model)", "SignOutAction.run", "web.forgetThisMac", "openJoin()"]),
      ("CompanionSettingsView.swift", ["companion.endSnooze()", "isOn: $enabled"]),
    ]
    for (file, calls) in homes {
      let t = try Self.text(file)
      for c in calls { #expect(t.contains(c), "\(file) lost \(c)") }
    }
  }

  /// The head menu, the top menu and the character all send "Settings" through the one choice (`SettingsDoor`).
  @Test func everyPlainSettingsDoorGoesThroughTheOneChoice() throws {
    #expect(try Self.text("StatusMenu.swift").contains("Button(MacWords.settings) { SettingsRouter.openSettings(web: web)"))
    #expect(try Self.text("AppMenuActions.swift").contains("case .settings: SettingsRouter.openSettings(web: web, via: open)"))
    #expect(try Self.text("App.swift").contains("openSettings: { SettingsRouter.openSettings"))
  }
}
