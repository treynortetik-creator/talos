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

  /// The control for the test above: the same fake screen, unfiltered, does show the colour, so its absence there is the filter.
  @Test func theOwnersCaptureIsUnfilteredAndShowsEveryWindow() async throws {
    let cap = FakeCapture(Fx.content(), colours: Fx.colours)
    let shot = try await Fx.core(capture: cap).ownerCapture(mode: .full)
    let seen = try colours(of: shot)
    #expect(seen.contains(.magenta))
    #expect(seen.contains(.allowed))
    #expect(shot.shownApps == nil)
    #expect(cap.plans == [CapturePlan(source: .display(1, only: nil), crop: nil)])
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

  @Test func aDrawingFailureIsAnErrorNotAnEmptyPicture() async {
    let cap = FakeCapture(Fx.content(), colours: Fx.colours)
    cap.drawError = Boom(text: "display asleep")
    await #expect(throws: ScreenRefusal.captureFailed("display asleep")) {
      try await Fx.core(capture: cap).agentCapture(allowedBundleIDs: allowed)
    }
    await #expect(throws: ScreenRefusal.captureFailed("display asleep")) { try await Fx.core(capture: cap).ownerCapture(mode: .full) }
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

  @Test func aRegionIsCroppedAndStillFiltered() async throws {
    let cap = FakeCapture(Fx.content(), colours: Fx.colours)
    // Mostly the ungranted window, with a strip of the allowed one
    let shot = try await Fx.core(capture: cap).agentCapture(allowedBundleIDs: allowed, area: .region(CGRect(x: 160, y: 110, width: 100, height: 80)))
    #expect(shot.width == 100 && shot.height == 80)
    #expect(shot.area == CGRect(x: 160, y: 110, width: 100, height: 80))
    let seen = try colours(of: shot)
    #expect(!seen.contains { near($0, .magenta) })
    #expect(seen.contains(.allowed))
    #expect(cap.plans.first?.crop == CGRect(x: 160, y: 110, width: 100, height: 80))
  }

  @Test func aWindowThatOpensAfterTheListIsNotDrawn() async throws {
    let cap = FakeCapture(Fx.content(), colours: Fx.colours)
    cap.betweenListAndDraw = { c in
      var s = c.content
      s.windows.insert(ScreenWindow(id: 40, ownerBundleID: "com.example.late", ownerPID: 503, frame: Fx.display.frame), at: 0)
      c.content = s
      c.setColour(40, .magenta)
    }
    let shot = try await Fx.core(capture: cap).agentCapture(allowedBundleIDs: allowed)
    #expect(!(try colours(of: shot)).contains { near($0, .magenta) })
  }

  /// Window ids are numbers: one that now belongs to another app is not the window that was allowed.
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

  @Test func onlyMacOSItselfCountsAsTheDesktop() async throws {
    let widget = ScreenWindow(id: 50, ownerBundleID: "com.example.widget", ownerPID: 504, frame: CGRect(x: 0, y: 0, width: 50, height: 50), layer: -2_147_483_600)
    let noID = ScreenWindow(id: 51, ownerBundleID: nil, ownerPID: 505, frame: CGRect(x: 300, y: 0, width: 50, height: 50), layer: -2_147_483_600)
    #expect(!widget.isDesktop)
    #expect(!noID.isDesktop)
    #expect(Fx.wallpaper.isDesktop)
    #expect(ScreenWindow(id: 52, ownerBundleID: "com.apple.finder", ownerPID: 91, frame: .zero, layer: -2_147_483_603).isDesktop)
    // A Finder browser window is an app window, not desktop
    #expect(!ScreenWindow(id: 53, ownerBundleID: "com.apple.finder", ownerPID: 91, frame: .zero, layer: 0).isDesktop)
    var c = Fx.content()
    c.windows.insert(contentsOf: [widget, noID], at: 0)
    let cap = FakeCapture(c, colours: Fx.colours.merging([50: .magenta, 51: .magenta]) { a, _ in a })
    let shot = try await Fx.core(capture: cap).agentCapture(allowedBundleIDs: allowed)
    #expect(!(try colours(of: shot)).contains { near($0, .magenta) })
    #expect(shot.hiddenWindows == 3)
  }

  @Test func theAllowListMatchesWholeIdsAndBlanksAllowNothing() async throws {
    var c = Fx.content()
    c.windows.insert(ScreenWindow(id: 60, ownerBundleID: nil, ownerPID: 506, frame: CGRect(x: 0, y: 200, width: 100, height: 100)), at: 0)
    let cap = FakeCapture(c, colours: Fx.colours.merging([60: .magenta]) { a, _ in a })
    let core = Fx.core(capture: cap)
    for list: Set<String> in [["", " "], ["COM.EXAMPLE.SECRET"], ["com.example"], ["com.example.secret.helper"]] {
      let shot = try await core.agentCapture(allowedBundleIDs: list)
      #expect(!(try colours(of: shot)).contains { near($0, .magenta) }, "allow list \(list)")
      #expect(shot.shownApps == [])
    }
    let spaced = try await core.agentCapture(allowedBundleIDs: [" com.example.notes "])
    #expect(spaced.shownApps == ["com.example.notes"])
  }

}

@Suite("Screen PNG")
struct ScreenPNGTests {
  func image(_ w: Int, _ h: Int) throws -> CGImage {
    let ctx = try bitmap(w, h)
    ctx.setFillColor(CGColor(srgbRed: 1, green: 0, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    return try #require(ctx.makeImage())
  }

}
