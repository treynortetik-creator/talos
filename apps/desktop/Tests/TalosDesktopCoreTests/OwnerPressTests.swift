import Foundation
import Testing

@testable import TalosDesktopCore

/// #1487: what counts as the owner's own press of a button (the proof that lets Restart lift the owner's Stop).
@Suite("Owner press")
struct OwnerPressTests {
  private let hid = PopupClickCheck.hidSystemStateId
  private let now = 5_000.0

  private func mint(
    _ kind: OwnerPress.Kind? = .leftMouseUp, age: Double = 0.1, pid: Int64 = 0, state: Int64? = nil, inFlight: Bool = false,
    window: Int = 0, place: OwnerPress.Place = .statusMenu
  ) -> OwnerPress.Proof? {
    OwnerPress.mint(
      kind: kind, age: age, sourcePid: pid, sourceStateId: state ?? hid, eventsOfOursInFlight: inFlight, eventWindow: window, place: place,
      now: now)
  }

  @Test func aRealHardwareClickIsAProof() {
    #expect(mint(.leftMouseUp) != nil)
    #expect(mint(.leftMouseDown) != nil)
    #expect(mint(.returnKeyDown) != nil)
    #expect(mint(.spaceKeyDown) != nil)
  }

  @Test func anEventOurOwnProcessPostedIsNoProof() {
    #expect(mint(pid: 4242) == nil, "a posted event carries the poster's pid, ours included")
    #expect(mint(inFlight: true) == nil, "an event of ours may still be on its way")
  }

  @Test func anEventFromAnotherProgramOrNoCGEventIsNoProof() {
    #expect(mint(pid: 777) == nil)
    #expect(mint(pid: -1, state: -1) == nil, "no CGEvent: an Accessibility press or an AppleScript click, so fail closed")
    #expect(mint(state: 0) == nil, "not the hardware's source state")
  }

  @Test func aWindowButtonCountsOnlyAnEventOfItsOwnWindow() {
    #expect(mint(window: 12, place: .window(12)) != nil)
    #expect(mint(window: 31, place: .window(12)) == nil, "a real click in another Talos window")
    #expect(mint(window: 0, place: .window(12)) == nil, "no window of ours")
    #expect(mint(window: 0, place: .window(0)) == nil, "a window not drawn yet matches nothing")
    #expect(mint(window: -1, place: .window(-1)) == nil)
  }

  @Test func aProofCountsOnlyUnderTwoSecondsAndNeverFromTheFuture() throws {
    let p = try #require(mint())
    #expect(OwnerPress.isFresh(p, now: now + 1.9))
    #expect(!OwnerPress.isFresh(p, now: now + 2.0))
    #expect(!OwnerPress.isFresh(p, now: now - 1), "a clock that moved back")
    #expect(!OwnerPress.isFresh(nil, now: now))
  }

  @Test func theStartRunsWithoutTheSessionMarkers() {
    let env = ["CLAUDECODE": "1", "TALOS_APP_WORKER_THREAD": "t", "TALOS_SESSION_ROLE": "worker", "PATH": "/usr/bin", "HOME": "/home/alex"]
    #expect(OwnerPress.childEnv(env) == ["PATH": "/usr/bin", "HOME": "/home/alex"])
  }
}
