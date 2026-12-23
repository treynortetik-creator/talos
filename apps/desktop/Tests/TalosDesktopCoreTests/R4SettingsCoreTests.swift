import Foundation
import Testing
@testable import TalosDesktopCore

/// R4: the Mac half of D48 (notification permission), D62 (Open Log) and D63 (the Keep awake setting).
@Suite("R4 settings and Mac app, core")
struct R4SettingsCoreTests {

  // D63: the setting is off by default, survives a round trip, and an old desktop.json without it still loads.
  @Test func keepAwakeIsOffByDefaultAndRoundTrips() throws {
    #expect(DesktopConfig.defaults.keepAwakeOnAC == false)
    var c = DesktopConfig.defaults
    c.keepAwakeOnAC = true
    let back = try DesktopConfig.decode(try c.encoded())
    #expect(back.keepAwakeOnAC)
    let text = String(decoding: try c.encoded(), as: UTF8.self)
    #expect(text.contains("\"keep_awake_on_ac\" : true"))
  }

}

// "Open the Talos window at launch" (2026-11-02): the owner launched Talos and saw no window.
@Suite("Open the Talos window at launch")
struct OpenWindowAtLaunchTests {
  @Test func onByDefaultAndRoundTrips() throws {
    #expect(DesktopConfig.defaults.openWindowAtLaunch)
    var c = DesktopConfig.defaults
    c.openWindowAtLaunch = false
    let back = try DesktopConfig.decode(try c.encoded())
    #expect(!back.openWindowAtLaunch)
    #expect(String(decoding: try c.encoded(), as: UTF8.self).contains("\"open_window_at_launch\" : false"))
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

}

// "Unstick the agent" (2026-11-19): the stuck-Main watchdog presses Esc and sends the message again, unless switched off.
@Suite("Unstick the agent setting")
struct UnstickMainSettingTests {

}
