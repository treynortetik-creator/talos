import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop

@Suite("Onboarding start and this Mac (live)", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct OnboardingStartLiveGuiTests {
  @Test func copyDetailsPutsARedactedBlockOnThePasteboardAndOpensNothing() {
    let pb = NSPasteboard(name: NSPasteboard.Name("talos-ob-test-\(UUID().uuidString.prefix(8))"))
    OnboardingLive.copyDetails(
      reason: "Talos can't find /Users/alex/.local/bin/claude", step: "Starting Talos", version: "0.1.9", home: "/Users/alex", user: "alex", pasteboard: pb)
    let text = pb.string(forType: .string) ?? ""
    #expect(text.contains("~/.local/bin/claude"))
    #expect(!text.contains("alex") && !text.contains("/Users"))
  }

  /// A scripted supervisor: the phases it will read in turn, the status text it shows, and how many times a start was asked for.
  @MainActor final class Script {
    var phases: [Supervisor.Phase]
    var begins = 0
    var status: Data?
    var unreachable = false
    var clock = Date()
    init(_ p: [Supervisor.Phase]) { phases = p }
    func phase() -> Supervisor.Phase { phases.count > 1 ? phases.removeFirst() : phases[0] }
  }

  func wait(_ sc: Script, needsServer: Bool = false, bound: TimeInterval = 5) async -> String? {
    await OnboardingLive.waitForStart(
      phase: { sc.phase() }, unreachable: { sc.unreachable }, begin: { sc.begins += 1; return true }, whyNot: { "" }, statusData: { sc.status },
      needsServer: needsServer, bound: bound, interval: 0.01)
  }

  @Test func aStartFromAnIdleAgentIsNeverAskedTwice() async {
    let sc = Script([.idle, .idle, .starting, .running])
    #expect(await wait(sc) == nil)
    #expect(sc.begins == 1, "right after Start the phase can still read idle: that is not a dropped start")
  }

  // MARK: #888: a start that failed on the SDK ends the wait with the supervisor's reason

  func stoppedFile(_ reason: String, note: String?, updated: Date, startId: String? = nil) -> Data {
    var o: [String: Any] = ["phase": "stopped", "stopReason": reason, "supervisor": ["pid": 1, "updated": ISO8601DateFormatter().string(from: updated)]]
    if let note { o["note"] = note }
    if let startId { o["startId"] = startId }
    return (try? JSONSerialization.data(withJSONObject: o)) ?? Data()
  }

  /// A wait on the SDK on a fake clock (each look of the phase is half a second): `file` is what the supervisor's status says at each look.
  func waitOnSdkWithFile(_ sc: Script, file: @escaping (Int) -> Data?) async -> (why: String?, seconds: TimeInterval) {
    let start = sc.clock
    nonisolated(unsafe) var looks = 0
    let why = await OnboardingLive.waitForStart(
      phase: { sc.clock = sc.clock.addingTimeInterval(0.5); return sc.phase() }, unreachable: { false }, begin: { sc.begins += 1; return true },
      whyNot: { "" }, statusData: { nil }, needsServer: false, bound: 120, interval: 0.001, now: { sc.clock }, mainOnSdk: { true }, sdkUp: { false },
      supervisorStatus: { looks += 1; return file(looks) })
    return (why, sc.clock.timeIntervalSince(start))
  }

  @Test func onTheSdkAStartFailedStopWrittenAfterTheStartEndsTheWaitWithItsReasonNotTheBound() async {
    let sc = Script([.idle])
    let t0 = sc.clock
    let r = await waitOnSdkWithFile(sc) { looks in
      looks < 6 ? nil : stoppedFile("start_failed", note: "MCP error -32000: Connection closed.", updated: t0.addingTimeInterval(3))
    }
    #expect(r.why == OnboardingCopy.startConnectionStopped, "\(r.why ?? "nil")")
    #expect(r.why != OnboardingCopy.startSlow)
    #expect(r.seconds < 10, "ended after \(r.seconds) s of the fake clock, not at the 120 s bound")
  }

  // MARK: the page's Start again, when it is answered

  @Test func thePagesStartAgainIsAnsweredOnlyWhenThisWindowsTryIsOver() {
    func ok(_ phase: PairingPhase, purpose: PairingPurpose = .thisMac, running: Bool = false, pending: Bool = false, setup: Bool = false, since: TimeInterval? = nil) -> Bool {
      PairingController.pageRestartAllowed(purpose: purpose, running: running, starting: false, phase: phase, restartPending: pending, setupMacActive: setup, sinceLast: since)
    }
    #expect(ok(.idle) && ok(.failed("x")) && ok(.mismatch) && ok(.waiting), "ended, or a code nobody used (expired)")
    #expect(!ok(.confirm(["a", "b", "c", "d"])) && !ok(.done("x")), "the owner is answering, or has")
    #expect(ok(.confirm(["a", "b", "c", "d"]), setup: true), "setup's own Connect this Mac step owns the page's Start again")
    #expect(!ok(.waiting, purpose: .phone, running: true), "never over a phone's try")
    #expect(ok(.idle, purpose: .phone, running: false), "a phone try that is over is not in the way")
    #expect(!ok(.idle, pending: true), "a restart is already waiting")
    #expect(!ok(.idle, since: 3) && ok(.idle, since: 11), "at most one per ten seconds")
  }
}
