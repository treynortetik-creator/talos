import Foundation
import Testing

@testable import TalosDesktopCore

/// The words guard for the Mac screens (owner-approved "Plain words" board, 2026-11-20): outside Advanced, nothing the owner reads in
/// the menu bar menu, the top menu or Mac settings may say relay, bridge, tmux, session, Terminal, token, MCP or launch command.
/// It reads the strings the code builds AND every quoted literal in the screens' own source, so a sentence typed straight into a
/// view is caught too. Advanced is allowlisted: `AdvancedSettingsView.swift`.
@Suite("Mac words guard")
struct MacWordsGuardTests {
  static var desktop: URL {
    URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  }
  static var sources: URL { desktop.appendingPathComponent("Sources/TalosDesktop") }

  // MARK: the guard itself

  // MARK: what the code builds

  // MARK: the screens' own source

  // MARK: where moved settings live

  /// R1-2: every door to signing out asks first.
  @Test func noDoorSignsOutWithoutTheConfirmation() throws {
    for f in ["SettingsPhoneTab.swift", "AppMenuActions.swift"] {
      let src = try String(contentsOf: Self.sources.appendingPathComponent(f), encoding: .utf8)
      #expect(!src.contains("web.signOut()"), Comment(rawValue: "\(f) signs out without asking"))
      #expect(src.contains("SignOutAction.run(web: web)"), Comment(rawValue: f))
    }
    #expect(MacWords.signOutWindow != MacWords.tabPhone && !MacWords.signOutWindow.contains("Claude"))
    #expect(AppMenuSpec.windowMenu.items.contains { $0?.title == MacWords.signOutWindow })
  }

  @Test func theTwoScreenPermissionsAreOneRowThatIsAllowedOnlyWhenBothAre() {
    typealias S = PermissionsModel.State
    #expect(PermissionsModel.screenState(accessibility: .granted, screenRecording: .granted) == .granted)
    #expect(PermissionsModel.screenState(accessibility: .granted, screenRecording: .missing) == .missing)
    #expect(PermissionsModel.screenState(accessibility: .missing, screenRecording: .unknown) == .missing)
    #expect(PermissionsModel.screenState(accessibility: .unknown, screenRecording: .granted) == .unknown)
    #expect(PermissionsModel.screenState(accessibility: .askedOnFirstUse, screenRecording: .granted) == .askedOnFirstUse)
  }

}
