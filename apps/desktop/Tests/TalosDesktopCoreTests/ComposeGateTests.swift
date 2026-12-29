import Foundation
import Testing

@testable import TalosDesktopCore

/// Why the Quick message box is not there, and the way out (#2348).
@Suite("Quick message: why it cannot be written yet")
struct ComposeGateTests {
  static let pages: [PageState] = [.loading, .signedIn, .signedOut, .unreachable]

  @Test func withNoServerItIsAlwaysNoServerWhateverThePageSays() {
    for page in Self.pages {
      for signedIn in [false, true] {
        #expect(ComposeGate.resolve(hasServer: false, signedIn: signedIn, page: page) == .noServer, "\(page) \(signedIn)")
      }
    }
  }
}
