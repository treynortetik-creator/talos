import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("ReviewD5 hotkey")
struct ReviewD5HotkeyTests {
  @Test(arguments: ["cmd+opt+esc", "cmd+c", "ctrl+c", "opt+e"])
  func everydayKeysCannotBeBoundSystemWide(_ text: String) {
    #expect(throws: HotkeySpec.ParseError.self) { try HotkeySpec.parse(text) }
  }
}
