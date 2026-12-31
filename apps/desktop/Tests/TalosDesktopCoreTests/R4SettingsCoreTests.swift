import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Open the Talos window at launch")
struct OpenWindowAtLaunchTests {
  @Test func aCopyWarnsUnlessFileVaultSaysTheDriveHasAPassword() {  // `Encryption` alone is only the Mac's chip
    #expect(AgentCopy.volume(["Encryption": true]) == .drive(password: nil) && AgentCopy.volume(["FileVault": false]) == .drive(password: false))
  }
}
