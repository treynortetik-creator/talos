import CoreGraphics
import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Screen capture: the agent sees only allowed apps")
struct ScreenCaptureTests {
  let allowed: Set<String> = ["com.example.notes"]

  @Test func anUngrantedWindowInFrontIsAGapAndTheAllowedOneAndTheDesktopShow() async throws {
    let cap = FakeCapture(Fx.content(), colours: Fx.colours)
    let shot = try await Fx.core(capture: cap).agentCapture(allowedBundleIDs: allowed)
    let seen = try colours(of: shot)
    #expect(!seen.contains { near($0, .magenta) }, "an ungranted app's window showed: \(seen)")
    #expect(seen.contains(.allowed))
    #expect(seen.contains(.wallpaper))
    #expect(shot.shownApps == ["com.example.notes"])
    #expect(shot.hiddenWindows == 1)
    #expect(shot.area == Fx.display.frame)
    // The allow list, not a block list: the plan names exactly the allowed window and the desktop picture
    #expect(cap.plans == [CapturePlan(source: .display(1, only: [PlannedWindow(Fx.notesWindow), PlannedWindow(Fx.wallpaper)]), crop: nil)])
  }

  @Test func whenTheWindowListCannotBeReadItRefusesAndNeverFallsBackToTheWholeScreen() async {
    let cap = FakeCapture(Fx.content(), colours: Fx.colours)
    cap.listError = Boom(text: "the stream service is not available")
    await #expect(throws: ScreenRefusal.filterUnavailable("the stream service is not available")) {
      try await Fx.core(capture: cap).agentCapture(allowedBundleIDs: allowed)
    }
    #expect(cap.plans.isEmpty, "nothing may be drawn once filtering failed")
    #expect(ScreenRefusal.filterUnavailable("x").reason.contains("took no screenshot"))
  }

  @Test func withoutScreenRecordingItRefusesBeforeAskingMacOSForAnything() async {
    let cap = FakeCapture(Fx.content(), colours: Fx.colours)
    let core = Fx.core(capture: cap, permissions: FakePermissions(screen: false))
    await #expect(throws: ScreenRefusal.screenRecordingNotGranted) { try await core.agentCapture(allowedBundleIDs: allowed) }
    await #expect(throws: ScreenRefusal.screenRecordingNotGranted) { try await core.ownerCapture(mode: .full) }
    // Listing windows is what makes macOS raise its prompt: never reached
    #expect(cap.contentCalls == 0)
  }

  @Test func oneWindowOfAnUngrantedAppIsRefusedAndOfAnAllowedAppIsShown() async throws {
    let cap = FakeCapture(Fx.content(), colours: Fx.colours)
    let core = Fx.core(capture: cap)
    await #expect(throws: ScreenRefusal.appNotAllowed(app: "com.example.secret", subject: .running(pid: 502))) {
      try await core.agentCapture(allowedBundleIDs: allowed, area: .window(30))
    }
    #expect(cap.plans.isEmpty)
    let shot = try await core.agentCapture(allowedBundleIDs: allowed, area: .window(20))
    #expect(try colours(of: shot) == [.allowed])
    #expect(shot.area == Fx.notesWindow.frame)
    await #expect(throws: ScreenRefusal.windowNotFound(99)) { try await core.agentCapture(allowedBundleIDs: allowed, area: .window(99)) }
    // The desktop picture is shown behind allowed windows but is not a window an agent may ask for by itself
    await #expect(throws: ScreenRefusal.appNotAllowed(app: "com.apple.dock", subject: .running(pid: 90))) {
      try await core.agentCapture(allowedBundleIDs: allowed, area: .window(10))
    }
  }

  @Test func aWindowIdNowOwnedByAnotherAppIsNotDrawn() async throws {
    let cap = FakeCapture(Fx.content(), colours: Fx.colours)
    cap.betweenListAndDraw = { c in
      var s = c.content
      s.windows = s.windows.map { w in
        w.id == 20 ? ScreenWindow(id: 20, ownerBundleID: "com.example.secret", ownerPID: 502, frame: w.frame) : w
      }
      c.content = s
      c.setColour(20, .magenta)
    }
    let shot = try await Fx.core(capture: cap).agentCapture(allowedBundleIDs: allowed)
    #expect(!(try colours(of: shot)).contains { near($0, .magenta) })
    // The same app name on a new process is a new owner too
    #expect(!PlannedWindow(Fx.notesWindow).matches(ScreenWindow(id: 20, ownerBundleID: "com.example.notes", ownerPID: 9999, frame: .zero)))
  }
}
