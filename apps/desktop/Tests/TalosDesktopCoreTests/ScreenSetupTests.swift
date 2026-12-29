import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

final class FakeGrants: ScreenGrantActions, @unchecked Sendable {
  private let lock = NSLock()
  private var _screen = 0
  private var _ax = 0
  var answer = false
  var screenAsks: Int { lock.withLock { _screen } }
  var axAsks: Int { lock.withLock { _ax } }
  func requestScreenRecording() -> Bool {
    lock.withLock { _screen += 1 }
    return answer
  }
  func requestAccessibility() -> Bool {
    lock.withLock { _ax += 1 }
    return answer
  }
}

final class FlipPermissions: ScreenPermissionProbe, @unchecked Sendable {
  var screen: Bool
  var ax: Bool
  init(screen: Bool, ax: Bool) {
    self.screen = screen
    self.ax = ax
  }
  func screenRecording() -> Bool { screen }
  func accessibility() -> Bool { ax }
}

@Suite("Screen setup: the Permissions rows")
struct ScreenSetupModelTests {
  @Test func testingPermissionsNeverExposesWindowsOrPostsInput() async {
    let cap = FakeCapture(Fx.content(), colours: Fx.colours)
    let input = FakeInput()
    let result = await Fx.core(capture: cap, input: input).liveTest(signing: FakeSigning())
    #expect(result == ScreenLiveTest(see: .working, control: .working))
    guard case .display(_, let only?) = cap.plans.first?.source else {
      Issue.record("Unfiltered capture")
      return
    }
    #expect(only.map(\.id) == [Fx.wallpaper.id])
    #expect(input.posted.isEmpty)
  }

  func model(
    _ p: FlipPermissions, _ g: FakeGrants = FakeGrants(), test: ScreenLiveTest = .init(see: .working, control: .working),
    serving: String? = nil
  ) -> ScreenSetupModel {
    ScreenSetupModel(permissions: p, grants: g, test: { test }, serving: { serving })
  }

  @Test func grantAsksMacOSOnlyWhenPressedAndScreenRecordingNeedsAReopen() async {
    let g = FakeGrants()
    let p = FlipPermissions(screen: false, ax: false)
    let m = model(p, g)
    _ = m.rows
    await m.runTest()
    #expect(g.screenAsks == 0 && g.axAsks == 0, "looking and testing never ask macOS")
    m.grant(.screenRecording)
    #expect(g.screenAsks == 1 && g.axAsks == 0)
    #expect(m.showReopen, "macOS counts Screen Recording only after Talos reopens")
    m.grant(.accessibility)
    #expect(g.axAsks == 1)
    g.answer = true
    let m2 = model(p, g)
    m2.grant(.screenRecording)
    #expect(!m2.showReopen)
  }
}
