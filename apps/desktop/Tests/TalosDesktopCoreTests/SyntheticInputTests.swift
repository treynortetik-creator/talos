import CoreGraphics
import Foundation
import Testing

@testable import TalosDesktopCore

struct FixedScreenAllowList: ScreenAllowListProvider {
  let apps: [ScreenAllowedApp]
  init(_ apps: [ScreenAllowedApp]) { self.apps = apps }
  func allowedApps() -> [ScreenAllowedApp] { apps }
}

@Suite("Synthetic input: the origin of an event")
struct SyntheticInputClassifyTests {
  private func origin(
    pid: Int64? = 0, state: Int64? = SyntheticInput.hidSystemStateId, user: Int64? = 0, inFlight: Bool = false
  ) -> SyntheticInput.Origin {
    SyntheticInput.classify(sourcePid: pid, sourceStateId: state, userData: user, postedByThisProcessNow: inFlight)
  }

  @Test func onlyTheHardwareWithNothingOfOursInFlightIsTheOwner() {
    #expect(origin() == .human, "the mouse, trackpad or keyboard")
    #expect(origin(state: Int64(CGEventSourceStateID.hidSystemState.rawValue)) == .human, "macOS's own id for the hardware")
    #expect(origin(pid: 4242) == .synthetic, "another program's event, from the hardware state")
    #expect(origin(pid: Int64(getpid())) == .synthetic, "this process's own post")
    #expect(origin(user: 7) == .synthetic, "carries a token of ours, whatever else it says")
    #expect(origin(state: Int64(CGEventSourceStateID.combinedSessionState.rawValue)) == .synthetic)
    #expect(origin(state: Int64(CGEventSourceStateID.privateState.rawValue)) == .synthetic)
    #expect(origin(state: -1) == .synthetic)
    #expect(origin(inFlight: true) == .synthetic, "one of our events still awaits its answer: this one could be it")
  }
}

@Suite("Synthetic input: the answers to an agent's events")
struct SyntheticInputFlightTests {
  @Test func eventsAreInFlightUntilAnsweredNotForAFixedSpan() {
    let f = SyntheticInput.Flight()
    #expect(!f.active)
    let t = f.begin()
    #expect(f.active, "being posted")
    f.expect(t, answers: 2)
    f.end()
    #expect(f.active, "posted, not yet answered")
    f.handled(t)
    #expect(f.active, "two answers were owed")
    f.handled(t)
    #expect(!f.active)
    // a request that gave up lets go of its tokens
    let u = f.begin()
    f.expect(u, answers: 1)
    f.end()
    f.forget([u])
    #expect(!f.active)
    f.end()  // an end without a begin never goes below zero
    _ = f.begin()
    #expect(f.active)
  }
}

final class FakeCardWindow: @unchecked Sendable {
  let approve = CGPoint(x: 100, y: 100)
  let elsewhere = CGPoint(x: 300, y: 200)
  let terminal = CGPoint(x: 50, y: 250)
  let flight: SyntheticInput.Flight
  private let lock = NSLock()
  private var _answered = 0
  private var _typedInTerminal = 0
  var focusOnApprove = false
  var focusInTerminal = false
  var answered: Int { lock.withLock { _answered } }
  var typedInTerminal: Int { lock.withLock { _typedInTerminal } }
  init(flight: SyntheticInput.Flight) { self.flight = flight }

  func deliver(_ e: ScreenInputEvent, token: Int64, fromPid pid: Int64) {
    let origin = SyntheticInput.classify(
      sourcePid: pid, sourceStateId: SyntheticInput.hidSystemStateId, userData: token, postedByThisProcessNow: flight.active)
    let onApprove: Bool, inTerminal: Bool
    func isKey(_ c: ScreenKeyCombo) -> Bool { [36, 49, 76].contains(c.keyCode) }
    switch e {
    case .click(let p, _, _):
      onApprove = p == approve
      inTerminal = p == terminal
    case .key(let k):
      onApprove = focusOnApprove && isKey(k)
      inTerminal = focusInTerminal
    case .keys(let ks):
      onApprove = focusOnApprove && ks.contains(where: isKey)
      inTerminal = focusInTerminal
    case .text(let s):
      onApprove = focusOnApprove && (s.contains("\n") || s.contains("\r") || s.contains(" "))
      inTerminal = focusInTerminal
    case .scroll:
      onApprove = false
      inTerminal = false
    }
    if origin == .synthetic, onApprove || inTerminal {
      flight.drop(token)
    } else if origin == .human {
      lock.withLock {
        if onApprove { _answered += 1 }
        if inTerminal { _typedInTerminal += 1 }
      }
    } else if inTerminal {
      lock.withLock { _typedInTerminal += 1 }  // can't happen: a synthetic event in a terminal is dropped above
    }
    if token != 0 { for _ in 0..<e.answers { flight.handled(token) } }
  }
}

@Suite("Synthetic input: an agent in Talos never answers a card")
struct SyntheticInputGuardTests {
  static let talosAllowed: Set<String> = [ScreenCore.talosBundleID]

  func rig(focusOnApprove: Bool = false, focusInTerminal: Bool = false)
    -> (ScreenCore, FakeCardWindow, FakeInput)
  {
    let flight = SyntheticInput.Flight(ownPid: Fx.talos.pid)
    let win = FakeCardWindow(flight: flight)
    win.focusOnApprove = focusOnApprove
    win.focusInTerminal = focusInTerminal
    let input = FakeInput()
    input.after = { [unowned input] n in win.deliver(input.posted[n - 1], token: input.tokens[n - 1], fromPid: Int64(getpid())) }
    let apps = FakeApps(front: Fx.talos)
    apps.under = { _ in Fx.talos }
    return (Fx.core(input: input, apps: apps, flight: flight), win, input)
  }

  @Test func nothingAnAgentSendsReachesATerminal() {
    let (core, win, _) = rig(focusInTerminal: true)
    for r: ScreenInputRequest in [.click(win.terminal), .key("return"), .key("y"), .type("y"), .type("rm -rf ~\n")] {
      #expect(throws: ScreenRefusal.protectedPrompt, "\(r)") { try core.perform(r, allowedBundleIDs: Self.talosAllowed) }
    }
    #expect(win.typedInTerminal == 0)
    // and the owner's own keys do reach it
    win.deliver(.key(try! ScreenKeyCombo.parse("y")), token: 0, fromPid: 0)
    #expect(win.typedInTerminal == 1)
  }

  @Test func theOwnersClickWhileOneOfOursStillAwaitsItsAnswerIsRefusedAndTheNextOneAnswers() {
    let flight = SyntheticInput.Flight()
    let win = FakeCardWindow(flight: flight)
    let t = flight.begin()
    flight.expect(t, answers: 1)
    flight.end()
    win.deliver(.click(win.approve, button: .left, count: 1), token: 0, fromPid: 0)
    #expect(win.answered == 0 && flight.strayDrops == 1, "fail closed while an event of ours is awaiting its answer")
    flight.handled(t)
    win.deliver(.click(win.approve, button: .left, count: 1), token: 0, fromPid: 0)
    #expect(win.answered == 1)
  }

  @Test(arguments: [
    #"{"op":"click","x":100,"y":100}"#, #"{"op":"key","keys":"return"}"#, #"{"op":"key","keys":"space"}"#, #"{"op":"type","text":"\n"}"#,
  ])
  func everyScreenToolRefusesAtTheSameButton(json: String) async throws {
    let request = try #require(try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
    let (core, win, _) = rig(focusOnApprove: true)
    let talos = ScreenAllowedApp(bundleID: ScreenCore.talosBundleID, name: "Talos")
    let p = ScreenProtocol(service: core, allowList: FixedScreenAllowList([talos]), signing: FakeSigning())
    let line = try JSONSerialization.data(withJSONObject: request.merging(["v": 1, "id": "1"]) { a, _ in a })
    let a = try #require(try JSONSerialization.jsonObject(with: await p.answer(line)) as? [String: Any])
    #expect(a["ok"] as? Bool == false)
    let e = a["error"] as? [String: Any]
    #expect(e?["code"] as? String == "protected_prompt", "\(a)")
    #expect(win.answered == 0)
  }
}

@Suite("Talos on the allowed list like any app")
struct TalosAllowedLikeAnyAppTests {
  nonisolated(unsafe) static let talosApp: [String: Any] = [
    "bundle_id": "app.talos.desktop", "team_id": "ABCDE12345",
    "requirement": "anchor apple generic and identifier \"app.talos.desktop\" and certificate leaf[subject.OU] = ABCDE12345",
    "name": "Talos", "signer": "developer",
  ]

  @Test func aProgramClaimingTalosIdWithAnotherSignatureGetsNothing() throws {
    let signing = FakeSigning()
    signing.refusePIDs = [777]
    let entry = ScreenAllowedApp(bundleID: ScreenCore.talosBundleID, teamID: "ABCDE12345", designatedRequirement: "x", name: "Talos")
    let input = FakeInput()
    let apps = FakeApps(front: Fx.talos)
    apps.under = { _ in Fx.talos }
    let core = Fx.core(input: input, apps: apps)
    #expect(throws: ScreenRefusal.appNotAllowed(app: ScreenCore.talosBundleID, subject: .running(pid: 777))) {
      try core.perform(.type("x"), allowed: ScreenAllowed(apps: [entry], signing: signing))
    }
    #expect(input.posted.isEmpty)
    signing.refusePIDs = []
    #expect(try core.perform(.type("x"), allowed: ScreenAllowed(apps: [entry], signing: signing)) == 1)
  }

  @Test func aSecretWindowIsNeverInAnAgentScreenshot() async throws {
    let secret = ScreenWindow(id: 41, ownerBundleID: ScreenCore.talosBundleID, ownerPID: 777, frame: CGRect(x: 60, y: 60, width: 150, height: 100))
    let other = ScreenWindow(id: 40, ownerBundleID: ScreenCore.talosBundleID, ownerPID: 777, frame: CGRect(x: 220, y: 60, width: 100, height: 100))
    let content = ScreenContent(displays: [Fx.display], windows: [secret, other, Fx.notesWindow, Fx.wallpaper], mainDisplayID: 1)
    var colours = Fx.colours
    colours[41] = .magenta
    colours[40] = .allowed
    var core = Fx.core(capture: FakeCapture(content, colours: colours))
    let talos: Set<String> = ["com.example.notes", ScreenCore.talosBundleID]
    let before = try await core.agentCapture(allowedBundleIDs: talos)
    #expect(before.hiddenWindows == 0)
    core.secretWindows = { [41] }
    let shot = try await core.agentCapture(allowedBundleIDs: talos)
    #expect(shot.hiddenWindows == 1, "the secret window is a gap")
    await #expect(throws: ScreenRefusal.windowNotFound(41)) {
      _ = try await core.agentCapture(allowedBundleIDs: talos, area: .window(41))
    }
    let ok = try await core.agentCapture(allowedBundleIDs: talos, area: .window(40))
    #expect(ok.shownApps == [ScreenCore.talosBundleID])
    // the registry the app writes to
    ScreenSecretWindows.set(4242, hidden: true)
    #expect(ScreenSecretWindows.current.contains(4242))
    ScreenSecretWindows.set(4242, hidden: false)
    #expect(!ScreenSecretWindows.current.contains(4242))
  }
}
