import Testing

@testable import TalosDesktopCore

@Test func quickMessageSendsToSetupOrSaysNoServerUntilItCanBeWritten() {
  #expect(ComposeGate.resolve(hasServer: false, signedIn: true, page: .signedIn) == .noServer)
  #expect(ComposeGate.resolve(setUpNeeded: true, hasServer: true, signedIn: false, page: .loading) == .notSetUp)
  #expect(ComposeGate.resolve(setUpNeeded: true, hasServer: true, signedIn: true, page: .loading) == nil)
}
