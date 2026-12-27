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
    let opened = [false, true, true].map { g.shouldOpen(enabled: $0) }
    #expect(opened == [false, true, false], "the launch is not used up by the refusal")
  }

  @Test func notOnAFirstRunAndNotOnARescueRelaunch() {
    var g = LaunchWindowGate()
    let opened = [g.shouldOpen(enabled: true, setUp: false), g.shouldOpen(enabled: true, rescueRelaunch: true), g.shouldOpen(enabled: true)]
    #expect(opened == [false, false, true])
  }

  @Test func aCopyWarnsUnlessFileVaultSaysTheDriveHasAPassword() {  // `Encryption` alone is only the Mac's chip
    #expect(AgentCopy.volume(["Encryption": true]) == .drive(password: nil) && AgentCopy.volume(["FileVault": false]) == .drive(password: false))
  }

  @Test func foldersMacOSAsksAboutCountInTheTickButHaveNoSizeYet() {
    let p = AgentCopy.projects(#"{"projects":["A","B"],"bytes":5,"counted":true,"unread":["/h/Documents/A"]}"#)!
    #expect(p.suggested && AgentCopy.takeProjects(p).hasSuffix("(2 folders)") && AgentCopy.projectNames(p).contains("macOS may ask"))
  }
}
