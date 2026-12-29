import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Mac words guard")
struct MacWordsGuardTests {
  @Test func theTwoScreenPermissionsAreOneRowThatIsAllowedOnlyWhenBothAre() {
    #expect(PermissionsModel.screenState(accessibility: .granted, screenRecording: .granted) == .granted)
    #expect(PermissionsModel.screenState(accessibility: .granted, screenRecording: .missing) == .missing)
    #expect(PermissionsModel.screenState(accessibility: .missing, screenRecording: .unknown) == .missing)
    #expect(PermissionsModel.screenState(accessibility: .unknown, screenRecording: .granted) == .unknown)
    #expect(PermissionsModel.screenState(accessibility: .askedOnFirstUse, screenRecording: .granted) == .askedOnFirstUse)
  }
}
