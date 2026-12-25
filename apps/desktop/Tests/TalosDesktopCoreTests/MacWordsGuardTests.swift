import Foundation
import Testing

@testable import TalosDesktopCore

/// The Mac's own screens: every door to signing out asks first, and the two screen permissions read as one row.
@Suite("Mac words guard")
struct MacWordsGuardTests {
  static var desktop: URL {
    URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  }
  static var sources: URL { desktop.appendingPathComponent("Sources/TalosDesktop") }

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
