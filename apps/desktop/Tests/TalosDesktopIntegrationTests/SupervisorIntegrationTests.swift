import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// DESKTOP-SPEC WP-D1 acceptance, through a real pty and a real private tmux server, against both hosts.
let bothHosts: [HostKind] = Rig.hasTmux ? [.tmux, .direct] : [.direct]

let confirmedSession = DesktopConfig.Session(
  id: Rig.sessionId, previousIds: [], confirmedAt: "2026-10-30T00:00:00Z", confirmedCliVersion: "2.1.312",
  approvedDevChannels: ["server:talos-app"])

func isRunning(_ p: Supervisor.Phase) -> Bool { p == .running }

func stopReason(_ p: Supervisor.Phase) -> Supervisor.StopReason? {
  if case .stopped(let r) = p { return r }
  return nil
}

func blockers(_ p: Supervisor.Phase) -> [TakeoverCheck.Blocker]? {
  if case .blocked(let b) = p { return b }
  return nil
}

/// Brings a fresh rig to "running, the dev-channel warning answered". Since 2026-11-07 the supervisor answers the exact warning on a cold
/// start itself; a rig whose guard refuses (the setting off, a screen that is not the exact warning) waits for the human Enter, which
/// this presses. Either way the start is confirmed and running.
func coldStartConfirmed(_ r: Rig) throws {
  r.start()
  // A real tmux costs a subprocess per read, so on a loaded Mac its caps are longer. Every one only caps a hang.
  let cap: Double = r.kind == .tmux ? 30 : 10
  // Bounds are generous on purpose: they only cap a hang. Under CI load (parallel swift builds) the supervisor's tick
  // can be starved for seconds after the dialog is on screen (aSecondSupervisor... failed here once, 2026-10-30).
  // `tickNow()` asks for a supervision pass now instead of waiting for the 0.2 s timer to be scheduled: on a loaded Mac the
  // timer and the tmux reads behind each pass are what run late, and the 20 s only caps a pass that never comes.
  #expect(
    r.wait(20) { r.sup.tickNow(); return isRunning(r.phase()) || r.sup.status.needsYou == .confirmColdStart },
    "needsYou \(String(describing: r.sup.status.needsYou)), phase \(r.phase()), audit: \(r.audit)")
  if r.sup.status.needsYou == .confirmColdStart {
    #expect(r.wait(cap) { r.screenContains(DialogMatcher.Strings.devTitle) }, "dialog shown")
    r.humanEnter()
  }
  #expect(r.wait(cap) { r.sup.tickNow(); return isRunning(r.phase()) }, "running after the Enter: \(r.phase())")
  #expect(r.wait(cap) { r.config.session.confirmedAt != nil })
}

@Suite("Supervisor (real pty, real tmux)")
struct SupervisorIntegrationTests {

  @Test(arguments: bothHosts)
  func crashCleansTheGroupThenResumesAndAutoConfirmsOnce(kind: HostKind) throws {
    var t = Supervisor.Timings()  // real 2 s backoff, real 10 s clean-up cap
    t.tick = 0.2
    t.agentsPoll = 0.5
    let r = try Rig(kind, scenario: "crash-after.sh", env: ["FAKE_CRASH_ON_FILE": "1"], timings: t)
    defer { r.teardown() }
    let lookalike = try r.spawn([Rig.fixtures + "/lookalike.sh"], commandLineHas: "server.ts")
    try coldStartConfirmed(r)
    let id = try #require(r.config.session.id)
    #expect(r.wait(10) { !r.holders.isEmpty }, "the crashing child spawned its group member")
    let holder = try #require(r.holders.first)
    #expect(ProcessInspect.basic(holder)?.pgid == r.sup.status.childPid)
    FileManager.default.createFile(atPath: r.stateDir + "/crash-now", contents: Data())  // only now: on a loaded Mac a timed crash came first

    // Real 2 s back-off and real 10 s clean-up cap, so the restart can take a while; the wait only caps a hang. What
    // the clean-up promises is checked below: the group is gone and the restart resumes the same session.
    #expect(r.wait(60) { r.starts.count >= 2 }, "restarted")
    // What bounds the restart is pinned where it is set, not timed: the back-off it announced is the first step (2 s plus
    // at most 20 % jitter), and the clean-up cap is the 10 s of the timings this rig runs with.
    let delays = r.allEvents.compactMap { e -> Double? in
      if case .restarting(_, let d) = e { return d } else { return nil }
    }
    #expect(delays.first.map { $0 <= 2.4 } == true, "the first restart's back-off was \(String(describing: delays.first)) s")
    #expect(t.cleanupWait <= 10)
    #expect(!ProcessInspect.alive(holder), "the dead child's group is gone, including its sleep")
    #expect(ProcessInspect.alive(lookalike), "a lookalike outside the group survives")
    #expect(r.starts[1].contains("--resume=\(id)"))
    #expect(!r.starts[1].contains("--session-id"))

    #expect(r.wait(10) { isRunning(r.phase()) }, "auto-confirmed: \(r.phase())")
    #expect(r.wait(5) { r.allEvents.filter { if case .autoConfirmed = $0 { return true } else { return false } }.count == 1 })
    #expect(r.autoConfirms == 2, "the cold start's Enter and the restart's: \(r.audit)")
    #expect(r.wait(5) { r.audit.contains("auto_confirm_ok") })
    #expect(r.config.session.id == id)
  }

  @Test(.enabled(if: Rig.hasTmux))
  func resumeMissingStopsAndKeepsTheIdUntilTheOwnerChooses() throws {
    let r = try Rig(.tmux, scenario: "resume-missing.sh", session: confirmedSession)
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { stopReason(r.phase()) == .resumeMissing(Rig.sessionId) }, "\(r.phase()) audit: \(r.audit)")
    for _ in 0..<3 { r.sup.tickNow() }
    r.sup.drain()
    #expect(r.starts.count == 1, "never restarted")
    #expect(r.config.session.id == Rig.sessionId, "never replaced on its own")
    #expect(r.wait(5) { r.allEvents.contains(.resumeFailed(sessionId: Rig.sessionId)) })

    r.sup.startNewConversation()
    #expect(r.wait(10) { r.starts.count == 2 })
    let s = r.config.session
    #expect(s.id != Rig.sessionId)
    #expect(s.previousIds == [Rig.sessionId])
    #expect(s.confirmedAt == nil)
    #expect(r.starts[1].contains("--session-id=\(s.id ?? "-")"))
  }

  @Test(.enabled(if: Rig.hasTmux))
  func anUnknownDialogStallIsNeverAnswered() throws {
    let r = try Rig(.tmux, scenario: "trust-dialog.sh") { c in c.args = ["--dangerously-skip-permissions"] }
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.status.needsYou == .dialog("folder trust") }, "\(String(describing: r.sup.status.needsYou))")
    // a trust dialog the reader reads exactly is a popup (answered only by a click), so no terminal opens for it
    #expect(r.wait(10) { r.sup.status.safetyDialog != nil }, "audit: \(r.audit)")
    #expect(!r.allEvents.contains(.openTerminal))
    #expect(r.screenContains("Yes, I trust this folder"), "nothing pressed it")
  }
}

@Suite("Takeover check (real processes)", .serialized)
struct TakeoverIntegrationTests {

  @Test(.enabled(if: Rig.hasTmux))
  func anInteractiveSessionElsewhereWithChannelsBlocksStart() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let other = try r.spawn([Rig.fixtures + "/other-session.sh", "--channels", "plugin:telegram@example"])
    try r.registerAgent(pid: other, cwd: "/tmp/elsewhere")
    let quiet = try r.spawn([Rig.fixtures + "/other-session.sh", "--model", "x"])
    try r.registerAgent(pid: quiet, cwd: "/tmp/quiet", sessionId: "88888888-2222-4333-8444-555555555555")
    r.start()
    #expect(r.wait(10) { blockers(r.phase()) != nil }, "\(r.phase())")
    let b = blockers(r.phase()) ?? []
    #expect(b.count == 1, "only the one with --channels: \(b)")
    #expect(b.first?.resource == .channels)
    #expect(b.first?.sessionPid == other)
    #expect(b.first?.folder == "/tmp/elsewhere")
  }
}

@Suite("tmux hosting", .serialized, .enabled(if: Rig.hasTmux))
struct TmuxHostingTests {

  @Test func aSecondSupervisorOfTheSameSessionStaysPassive() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let s1 = r.sup!
    try coldStartConfirmed(r)
    #expect(s1.holdsSessionLock)
    let pid = try #require(s1.status.childPid)
    let s2 = r.makeSupervisor()
    defer { s2.detach(); s1.detach() }
    s2.startTicking()
    s2.attachOrStart(allowColdStart: true)
    #expect(r.wait(5) { s2.status.childPid == pid })
    #expect(!s2.holdsSessionLock, "the second one only watches")
    s2.stop()
    s2.drain()
    #expect(ProcessInspect.alive(pid), "a passive supervisor's Stop does nothing")
    #expect(r.wait(5) { r.audit.contains("stop_refused_passive") })
    #expect(r.starts.count == 1)
  }
}

@Suite("Start anyway (real processes)", .serialized)
struct StartAnywayIntegrationTests {

  @Test func startAnywayIsRefusedWhileTelegramIsAHolder() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let poller = try r.spawn([Rig.fixtures + "/holder.sh"], commandLineHas: "server.ts")
    try "\(poller)".write(toFile: r.botPidPath, atomically: true, encoding: .utf8)
    r.start()
    #expect(r.wait(10) { blockers(r.phase()) != nil }, "\(r.phase())")
    #expect(!BlockedText.offersStartAnyway(blockers(r.phase()) ?? []))
    r.sup.startAnyway()
    r.sup.drain()
    #expect(r.starts.isEmpty, "the Telegram ban stands")
    #expect(blockers(r.phase()) != nil)
    #expect(r.audit.contains("start_anyway_refused"))
  }
}
