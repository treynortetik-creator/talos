import Foundation
import Testing

@testable import TalosDesktopCore

/// What the Mac app's windows do for someone who has not finished setup.
@Suite("Before setup")
struct BeforeSetupTests {
  @Test func quickMessageSendsToSetupUnlessItCanAlreadyBeWritten() {
    func gate(server: Bool, signedIn: Bool) -> ComposeGate? {
      ComposeGate.resolve(setUpNeeded: true, hasServer: server, signedIn: signedIn, page: .loading)
    }
    #expect(gate(server: false, signedIn: false) == .notSetUp)
    #expect(gate(server: true, signedIn: false) == .notSetUp)
    #expect(gate(server: true, signedIn: true) == nil)
  }
}
