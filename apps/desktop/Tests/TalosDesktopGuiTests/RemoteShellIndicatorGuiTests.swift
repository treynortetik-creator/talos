import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop

private final class CountingAssertions: SleepAssertions {
  var live: Set<UInt32> = []
  var takes = 0
  var badReleases = 0
  func take(reason: String) -> UInt32? {
    takes += 1
    let id = UInt32(500 + takes)
    live.insert(id)
    return id
  }
  func release(_ id: UInt32) { if live.remove(id) == nil { badReleases += 1 } }
}

/// The remote shell's indicator and controller (the window the owner sees, and what closes it). Real NSPanels are made, never put on screen.
/// Runs only with TALOS_GUI_TESTS=1.
@Suite("Remote shell indicator", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct RemoteShellIndicatorGuiTests {
  private func shown(usesMenuBar: Bool = false) -> (RemoteShellIndicator, RemoteShellPanel, NSButton) {
    _ = NSApplication.shared
    let i = RemoteShellIndicator(usesMenuBar: usesMenuBar)
    i.orderFront = { _ in }
    i.show(device: "Alex's phone", since: Date(timeIntervalSince1970: 1_000))
    return (i, i.panel!, i.closeButton!)
  }

  private func mouse(_ type: NSEvent.EventType, on b: NSButton, pid: Int64 = 0, state: Int64 = PopupClickCheck.hidSystemStateId) throws -> NSEvent {
    let p = b.convert(NSPoint(x: b.bounds.midX, y: b.bounds.midY), to: nil)
    let e = try #require(
      NSEvent.mouseEvent(
        with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: b.window?.windowNumber ?? 0,
        context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
    let cg = try #require(e.cgEvent)
    cg.setIntegerValueField(.eventSourceUnixProcessID, value: pid)
    cg.setIntegerValueField(.eventSourceStateID, value: state)
    let probe = try #require(NSEvent(cgEvent: cg)).locationInWindow
    cg.location = CGPoint(x: cg.location.x + p.x - probe.x, y: cg.location.y - (p.y - probe.y))
    return try #require(NSEvent(cgEvent: cg))
  }

  @Test func theWindowIsOutOfScreenCaptureOnEverySpaceAndTakesNoKey() throws {
    let (i, p, _) = shown()
    defer { i.hide() }
    #expect(p.sharingType == .none)
    #expect(p.collectionBehavior.contains(.canJoinAllSpaces))
    #expect(p.styleMask.contains(.nonactivatingPanel) && p.isFloatingPanel && p.level == .floating)
    #expect(!p.canBecomeKey && !p.canBecomeMain && !p.hidesOnDeactivate)
    #expect(p.defaultButtonCell == nil, "Return closes nothing")
    #expect(SyntheticInputGuard.isPromptWindow(p), "a synthetic event aimed at it is dropped")
    #expect(ScreenSecretWindows.current.contains(UInt32(p.windowNumber)), "the screen helper never captures it")
    #expect(!ActivationPolicyController.counts(p), "no Dock icon for it")
  }

  @Test func theWordsNameTheDeviceAndTheMinutesAndTheBadgeAddsClose() throws {
    var clock = Date(timeIntervalSince1970: 1_000)
    _ = NSApplication.shared
    let i = RemoteShellIndicator(usesMenuBar: false)
    i.orderFront = { _ in }
    i.now = { clock }
    i.show(device: "Alex's phone", since: clock)
    defer { i.hide() }
    #expect(i.label?.stringValue == "Remote shell open \u{00B7} Alex's phone \u{00B7} 0 min")
    clock = clock.addingTimeInterval(7 * 60 + 5)
    i.refresh()
    #expect(i.label?.stringValue == "Remote shell open \u{00B7} Alex's phone \u{00B7} 7 min")
    #expect(RemoteShellIndicator.badge(device: "Alex's phone", minutes: 7) == "Remote shell open \u{00B7} Alex's phone \u{00B7} 7 min \u{00B7} Close")
    #expect(i.closeButton?.title == "Close" && i.closeButton?.keyEquivalent == "")
  }

  @Test func aRealClickClosesOnceAndAnythingElseClosesNothing() throws {
    let (i, _, b) = shown()
    defer { i.hide() }
    var closes = 0
    i.onClose = { closes += 1 }
    var event: NSEvent?
    i.handlingEvent = { event }
    i.closePressed(b)  // an Accessibility press or AppleScript: no event
    #expect(closes == 0)
    event = try mouse(.leftMouseUp, on: b, pid: 4242)  // a click another program posted
    i.closePressed(b)
    #expect(closes == 0, "a synthetic click refuses")
    event = try mouse(.leftMouseUp, on: b, state: 0)  // posted from the combined session state
    i.closePressed(b)
    #expect(closes == 0)
    event = try mouse(.rightMouseUp, on: b)
    i.closePressed(b)
    #expect(closes == 0)
    event = try mouse(.leftMouseUp, on: b)
    i.closePressed(b)
    #expect(closes == 1, "the owner's own click")
  }

  @Test func hidingTheIndicatorTakesTheWindowAndItsCaptureEntryAway() throws {
    let (i, p, _) = shown()
    let n = UInt32(p.windowNumber)
    #expect(ScreenSecretWindows.current.contains(n))
    i.hide()
    #expect(!i.isShowing && i.panel == nil)
    #expect(!ScreenSecretWindows.current.contains(n))
    i.hide()  // twice is fine
  }

  @Test func theControllerHoldsOneAwakeAssertionWhileOpenAndLetsGoWhenClosed() {
    _ = NSApplication.shared
    let ind = RemoteShellIndicator(usesMenuBar: false)
    ind.orderFront = { _ in }
    let c = RemoteShellController(indicator: ind)
    let a = CountingAssertions()
    c.assertions = a
    let o = RemoteShellHost.Opened(deviceId: "dev-1", deviceName: "Alex's phone")
    c.opened(o)
    c.opened(o)
    #expect(a.takes == 1 && a.live.count == 1 && c.holdsAssertion, "one assertion, not two")
    #expect(ind.isShowing)
    c.closed()
    c.closed()
    #expect(a.live.isEmpty && a.badReleases == 0 && !c.holdsAssertion)
    #expect(!ind.isShowing)
  }

  @Test func theLiveShellIsTheLoginShellInTheHomeFolderWithNoTalosVariables() throws {
    let l = RemoteShellController.liveLaunch()
    #expect(l.execName.hasPrefix("-") && l.execName.dropFirst() == (l.executable as NSString).lastPathComponent, "argv[0] is the shell's name with a leading dash")
    #expect(l.folder == NSHomeDirectory())
    #expect(l.environment.keys.allSatisfy { !$0.hasPrefix("TALOS_") })
  }

  // MARK: a start that fails is tried again slowly, and said once

  /// `follow` is called every second by the app's refresh. A home whose `run` is a file cannot hold the socket, so each start fails the same way.
  private func brokenHome() throws -> String {
    let home = "/tmp/trs-\(UUID().uuidString.prefix(8))"
    try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
    try Data("a file where the folder should be".utf8).write(to: URL(fileURLWithPath: home + "/run"))
    return home
  }

  @Test func aFailedStartIsRetriedWithABackoffThatDoublesToAFiveMinuteCapAndLoggedOnlyWhenItsReasonChanges() throws {
    _ = NSApplication.shared
    let ind = RemoteShellIndicator(usesMenuBar: false)
    ind.orderFront = { _ in }
    let c = RemoteShellController(indicator: ind)
    c.assertions = CountingAssertions()
    var clock = Date(timeIntervalSince1970: 1_000_000)
    var lines: [String] = []
    c.isInstalledApp = { true }
    c.now = { clock }
    c.log = { lines.append($0) }
    let home = try brokenHome()
    defer { try? FileManager.default.removeItem(atPath: home) }

    c.follow(home: home)
    #expect(c.startAttempts == 1 && c.notServingReason != nil && lines.count == 1, "the first try, and said once: \(lines)")
    // every second for a minute: the refresh calls follow each time; the tries are at 0, 1, 3, 7, 15, 31 and 63 seconds
    var tryTimes: [Int] = [0]
    for sec in 1...70 {
      clock = Date(timeIntervalSince1970: 1_000_000 + Double(sec))
      let before = c.startAttempts
      c.follow(home: home)
      if c.startAttempts > before { tryTimes.append(sec) }
    }
    #expect(tryTimes == [0, 1, 3, 7, 15, 31, 63], "each wait is double the last: \(tryTimes)")
    #expect(lines.count == 1, "the same reason is said once, not at every try: \(lines)")
    // the wait stops growing at five minutes
    for _ in 0..<12 { clock = clock.addingTimeInterval(10_000); c.follow(home: home) }
    let before = c.startAttempts
    clock = clock.addingTimeInterval(RemoteShellController.maxRetrySeconds - 1)
    c.follow(home: home)
    #expect(c.startAttempts == before, "not before the cap has passed")
    clock = clock.addingTimeInterval(2)
    c.follow(home: home)
    #expect(c.startAttempts == before + 1, "and then again, at five minutes at most")
    // a different reason is said: the folder is fine now, but a file sits where the socket goes
    try FileManager.default.removeItem(atPath: home + "/run")
    try FileManager.default.createDirectory(atPath: home + "/run", withIntermediateDirectories: false)
    try Data("not a socket".utf8).write(to: URL(fileURLWithPath: home + "/run/shell.sock"))
    clock = clock.addingTimeInterval(RemoteShellController.maxRetrySeconds + 1)
    c.follow(home: home)
    #expect(lines.count == 2 && lines[1] != lines[0], "a new reason is said: \(lines)")
    // a start that works clears the wait: the same app now serves, and moving to another home tries at once
    try FileManager.default.removeItem(atPath: home + "/run/shell.sock")
    clock = clock.addingTimeInterval(RemoteShellController.maxRetrySeconds + 1)
    c.follow(home: home)
    #expect(c.notServingReason == nil && lines.last == "remote shell: listening", "it serves now: \(lines)")
    c.stop()
    let other = try brokenHome()
    defer { try? FileManager.default.removeItem(atPath: other) }
    let n = c.startAttempts
    c.follow(home: other)
    #expect(c.startAttempts == n + 1, "another home is tried at once")
  }
}
