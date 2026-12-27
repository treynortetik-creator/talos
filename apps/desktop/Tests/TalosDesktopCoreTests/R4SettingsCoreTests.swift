import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Open the Talos window at launch")
struct OpenWindowAtLaunchTests {
  @Test func theOwnersSettingsSurviveARoundTrip() throws {
    var c = DesktopConfig.defaults
    c.keepAwakeOnAC.toggle()
    c.openWindowAtLaunch.toggle()
    let back = try DesktopConfig.decode(try c.encoded())
    #expect(back.keepAwakeOnAC == c.keepAwakeOnAC && back.openWindowAtLaunch == c.openWindowAtLaunch)
  }

  @Test func aChoiceMadeBeforeSetupIsHeldAndApplied() {
    var off = DesktopConfig.defaults
    off.openWindowAtLaunch = false
    #expect(PreSetup.snapshot(of: off).applied(to: .defaults).openWindowAtLaunch == false)
    #expect(PreSetup().applied(to: off).openWindowAtLaunch == false, "nothing held leaves it as it is")
  }

  @Test func opensOncePerLaunchWithTheSettingOn() {
    var g = LaunchWindowGate()
    let off = g.shouldOpen(enabled: false)
    let first = g.shouldOpen(enabled: true)
    let second = g.shouldOpen(enabled: true)
    var fresh = LaunchWindowGate()
    let next = fresh.shouldOpen(enabled: true)
    #expect(!off, "turned off")
    #expect(first, "the launch was not used up by the refusals")
    #expect(!second, "once per launch")
    #expect(next, "the next launch is a new gate")
  }

  @Test func notOnAFirstRunAndNotOnARescueRelaunch() {
    var g = LaunchWindowGate()
    let firstRun = g.shouldOpen(enabled: true, setUp: false)
    let rescue = g.shouldOpen(enabled: true, rescueRelaunch: true)
    let normal = g.shouldOpen(enabled: true, setUp: true, rescueRelaunch: false)
    #expect(!firstRun && !rescue && normal)
  }

  @Test func aCopyWarnsUnlessFileVaultSaysTheDriveHasAPassword() {  // `Encryption` alone is only the Mac's chip
    #expect(AgentCopy.volume(["Encryption": true]) == .drive(password: nil) && AgentCopy.volume(["FileVault": false]) == .drive(password: false))
  }
}
