import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Space before Apple's install")
struct ToolsSpaceTests {
  @Test func theVmCaseIsShortAndNamesWhatIsFree() {
    // the clean-VM run on macOS 26: 19.16 GB free was refused by Apple
    #expect(ToolsSpace.shortfall(available: 19_160_000_000, required: ToolsSpace.required(macOS: 26)) == 19_160_000_000)
    #expect(ToolsSpace.shortfall(available: 0) == 0)
  }

  @Test func enoughOrUnreadableNeverBlocks() {
    #expect(ToolsSpace.shortfall(available: ToolsSpace.requiredBytes) == nil)
    #expect(ToolsSpace.shortfall(available: 80_000_000_000) == nil)
    #expect(ToolsSpace.shortfall(available: nil) == nil)  // a figure that can't be read is not a refusal
  }

  @Test func macOS15NeedsLessThanMacOS26() {
    // #1417: 16.1 GB free on macOS 15, and Apple's installer went on
    #expect(ToolsSpace.shortfall(available: 16_100_000_000, required: ToolsSpace.required(macOS: 15)) == nil)
    #expect(ToolsSpace.shortfall(available: 16_100_000_000, required: ToolsSpace.required(macOS: 26)) == 16_100_000_000)
  }
}
