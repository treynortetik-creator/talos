import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Open the Talos window at launch")
struct OpenWindowAtLaunchTests {
  @Test func aChoiceMadeBeforeSetupIsHeldAndApplied() {
    var off = DesktopConfig.defaults
    off.openWindowAtLaunch = false
    #expect(PreSetup.snapshot(of: off).applied(to: .defaults).openWindowAtLaunch == false)
    #expect(PreSetup().applied(to: off).openWindowAtLaunch == false, "nothing held leaves it as it is")
  }

  @Test func aCopyWarnsUnlessFileVaultSaysTheDriveHasAPassword() {  // `Encryption` alone is only the Mac's chip
    #expect(AgentCopy.volume(["Encryption": true]) == .drive(password: nil) && AgentCopy.volume(["FileVault": false]) == .drive(password: false))
  }
}
