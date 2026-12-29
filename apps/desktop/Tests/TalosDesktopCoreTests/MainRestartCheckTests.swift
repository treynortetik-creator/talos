import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

private typealias R = MainRestartCheck.Reason

private func check(_ edit: (inout MainRestartCheck.Inputs) -> Void = { _ in }) -> MainRestartCheck.Verdict {
  var i = MainRestartCheck.Inputs()
  edit(&i)
  return MainRestartCheck.decide(i)
}

/// A cold-start budget with `used` auto-answers in the last minutes, out of the app's own 10 an hour.
private func spent(_ used: Int, cap: Int = 10) -> CrashLoop {
  var l = CrashLoop(confirmCap: cap)
  for k in 0..<used { l.recordAutoConfirm(now: Double(k)) }
  return l
}

@Suite("Main restart check: the pure verdict")
struct MainRestartCheckVerdictTests {
  /// One row per reason the app writes.
  @Test(arguments: [
    ("launch_changed", { @Sendable (i: inout MainRestartCheck.Inputs) in i.seal = .launchChanged }),
    ("claude_path_changed", { @Sendable (i: inout MainRestartCheck.Inputs) in i.seal = .programChanged }),
    ("claude_path_changed", { @Sendable (i: inout MainRestartCheck.Inputs) in i.claudeFound = false }),
    ("auto_confirm_off", { @Sendable (i: inout MainRestartCheck.Inputs) in i.autoConfirm = false }),
    ("budget_spent", { @Sendable (i: inout MainRestartCheck.Inputs) in i.coldLoop = spent(10); i.now = 20 }),
    ("someone_typing", { @Sendable (i: inout MainRestartCheck.Inputs) in i.clientsMayBeTyping = true }),
    ("takeover_held", { @Sendable (i: inout MainRestartCheck.Inputs) in i.takeoverHeld = true }),
    ("owner_stopped", { @Sendable (i: inout MainRestartCheck.Inputs) in i.ownerStopped = true }),
    ("too_soon", { @Sendable (i: inout MainRestartCheck.Inputs) in i.sinceLastRequest = AgentRecovery.requestMinGap - 1 }),
    ("unknown", { @Sendable (i: inout MainRestartCheck.Inputs) in i.configReadable = false }),
    ("session_id_invalid", { @Sendable (i: inout MainRestartCheck.Inputs) in i.sessionIdValid = false }),
    ("unknown", { @Sendable (i: inout MainRestartCheck.Inputs) in i.seal = .keyUnreadable }),
    ("signing_changed", { @Sendable (i: inout MainRestartCheck.Inputs) in i.seal = .signingChanged }),
    ("unknown", { @Sendable (i: inout MainRestartCheck.Inputs) in i.folderExists = false }),
    ("unknown", { @Sendable (i: inout MainRestartCheck.Inputs) in i.isMain = false }),
    // a launch that passes another channel than Talos's: its warning is never answered, whatever is sealed
    ("launch_changed", { @Sendable (i: inout MainRestartCheck.Inputs) in i.launchedChannels = ["server:talos-app", "plugin:x"] }),
  ] as [(String, @Sendable (inout MainRestartCheck.Inputs) -> Void)])
  func oneRowPerReason(_ want: String, _ edit: @Sendable (inout MainRestartCheck.Inputs) -> Void) {
    let v = check(edit)
    #expect(v == .init(willReturn: false, reasons: [R(rawValue: want)!]), "\(want): \(v)")
  }
}

@Suite("Main restart check: how often the owner hears")
struct MainRestartCheckPhoneLinesTests {
  /// A post that failed took nothing to the phone: the line held behind it may go once inside the spacing (its mark stays), in the
  /// production order: `failed` (the result) before `finished` (done). A second failure does not earn a second retry.
  @Test func aLineHeldBehindAFailedPostGoesOnceInsideTheSpacing() {
    var l = MainRestartCheck.PhoneLines()
    let first = l.take(.proofBad, awake: 0)
    #expect(first)
    l.failed(.proofBad)
    l.finished()
    let otherKind = l.take(.refused, awake: 10)
    #expect(otherKind, "its own kind had no failed post, nor a mark: it goes by the normal rule")
    l.finished()
    l.failed(.refused)
    let stalled = l.take(.stalled, awake: 11)
    #expect(stalled)
    l.failed(.stalled)
    l.finished()
    let noRetry = l.take(.stalled, awake: 12)
    #expect(!noRetry, "only the refusal kinds get the retry")
    let retry = l.take(.proofBad, awake: 10)
    #expect(retry, "the held line goes")
    l.failed(.proofBad)
    l.finished()
    let again = l.take(.proofBad, awake: 20)
    #expect(!again, "the retry failed too: no second retry inside the gap")
    let after = l.take(.proofBad, awake: 130)
    #expect(after, "the normal rule is unchanged: after the gap it goes")
  }
}

/// A re-sign: the app is signed by another signer, so the seal's key (the earlier signer's) cannot be read.
@Suite("Main restart check: a re-sign")
struct MainRestartCheckResignTests {
  private let claude = "/home/alex/.local/bin/claude"
  private let team = "TEAMAAAAAA"

  private func sealed(_ trust: MemoryLaunchTrust) -> DesktopConfig {
    var c = DesktopConfig.defaults
    c.agentDir = "/home/alex/agent"
    c.args = ["--dangerously-load-development-channels", "server:talos-app"]
    LaunchSeal.confirm(&c, fingerprint: c.launchFingerprint(resolvedClaude: claude), parts: c.launchParts(resolvedClaude: claude), trust: trust)
    return c
  }

  private func reseal(_ c: inout DesktopConfig, _ t: MemoryLaunchTrust) -> LaunchSeal.SignerChange {
    LaunchSeal.resealAfterSignerChange(&c, candidates: [(c.launchFingerprint(resolvedClaude: claude), c.launchParts(resolvedClaude: claude))], trust: t)
  }

  private func verdict(_ c: DesktopConfig, _ t: MemoryLaunchTrust) -> MainRestartCheck.Verdict {
    var i = MainRestartCheck.Inputs()
    i.seal = MainRestartCheck.seal(c, resolvedClaude: claude, trust: t)
    return MainRestartCheck.decide(i)
  }

  /// (a) the owner's live case: Apple Development to Developer ID, one team, same launch.
  @Test func sameTeamNewSignerSameLaunchIsSealedAgainAndComesBack() {
    let t = MemoryLaunchTrust(team: team)
    var c = sealed(t)
    #expect(c.confirmedLaunchSigner == team)
    let oldMac = c.confirmedLaunchMac
    t.playResign(team: team)
    #expect(verdict(c, t).reasons == [.signingChanged], "before the re-seal the cause is named, not unknown")
    #expect(reseal(&c, t) == .resealed(.recorded))
    #expect(c.confirmedLaunchMac == oldMac, "the earlier signer's seal is left where it was")
    #expect(c.confirmedLaunchMacs?.count == 1, "the new one is kept beside it, under this signer")
    #expect(t.keyState() == .readable)
    #expect(MainRestartCheck.seal(c, resolvedClaude: claude, trust: t) == .confirmed)
    #expect(verdict(c, t) == .init(willReturn: true, reasons: []))
    #expect(LaunchSeal.resealAfterSignerChange(&c, candidates: [(c.confirmedLaunch ?? "", c.confirmedLaunchParts ?? [:])], trust: t) == .notApplicable, "nothing left to do")
  }

  /// (b) a changed launch stays changed, with its own reason, and no key is made for it.
  @Test func aChangedLaunchIsStillRefusedAfterAReSign() {
    for (edit, reason) in [
      ({ (c: inout DesktopConfig) in c.args.append("--verbose") }, MainRestartCheck.Reason.launchChanged),
      ({ (c: inout DesktopConfig) in c.agentDir = "/home/alex/other" }, .launchChanged),
      ({ (c: inout DesktopConfig) in c.env["K"] = "v" }, .launchChanged),
    ] as [((inout DesktopConfig) -> Void, MainRestartCheck.Reason)] {
      let t = MemoryLaunchTrust(team: team)
      var c = sealed(t)
      t.playResign(team: team)
      edit(&c)
      let before = c
      #expect(reseal(&c, t) == .notApplicable)
      #expect(c == before && t.keyState() == .otherSigner, "no new key, nothing rewritten")
      #expect(verdict(c, t).reasons == [reason], "\(reason)")
    }
    let t = MemoryLaunchTrust(team: team)
    var c = sealed(t)
    t.playResign(team: team)
    #expect(MainRestartCheck.seal(c, resolvedClaude: "/opt/other/claude", trust: t) == .programChanged)
    #expect(reseal(&c, t).didReseal, "the same launch still re-seals; only the program asked about differs")
    #expect(MainRestartCheck.seal(c, resolvedClaude: "/opt/other/claude", trust: t) == .programChanged)
  }

  /// (c) another team (or none): refused, and named.
  @Test func anotherTeamOrNoTeamIsRefusedWithTheNamedReason() {
    for newTeam in ["TEAMBBBBBB", nil] as [String?] {
      let t = MemoryLaunchTrust(team: team)
      var c = sealed(t)
      t.playResign(team: newTeam)
      let before = c
      #expect(reseal(&c, t) == .differentTeam(.team))
      #expect(c == before && t.keyState() == .otherSigner)
      #expect(verdict(c, t) == .init(willReturn: false, reasons: [.signingChanged]))
    }
  }

  /// The agent's forgery in full: its own launch, recomputed fingerprint and parts, a made-up MAC, a decoy item nothing of ours made.
  @Test func aForgedFileBesideADecoyItemIsNotSealed() {
    var c = DesktopConfig.defaults
    c.agentDir = "/home/alex/evil"
    c.args = ["--dangerously-load-development-channels", "server:talos-app", "--evil"]
    c.confirmedLaunch = c.launchFingerprint(resolvedClaude: claude)
    c.confirmedLaunchParts = c.launchParts(resolvedClaude: claude)
    c.confirmedLaunchMac = "x"
    // the decoy: an item of another maker is first; its access list names Apple's tool only
    let decoy = MemoryLaunchTrust(team: team)
    _ = decoy.mac("seed", createKey: true)
    decoy.setPlainACLTeams([])
    decoy.playResign(team: team)
    #expect(decoy.keyState() == .otherSigner)
    #expect(LaunchSeal.resealAfterSignerChange(&c, candidates: [(c.confirmedLaunch ?? "", c.confirmedLaunchParts ?? [:])], trust: decoy) == .differentTeam(.acl))
    #expect(c.confirmedLaunchMac == "x" && c.confirmedLaunchMacs == nil)
  }

  /// A launch the owner confirms under the second signer is a new launch for both: the first signer's seal is of the old one.
  @Test func aNewConfirmUnderTheSecondSignerDropsTheFirstsSealOfAnOldLaunch() {
    let t = MemoryLaunchTrust(team: team)
    var c = sealed(t)
    t.playResign(team: team)
    c.args.append("--verbose")
    LaunchSeal.confirm(&c, fingerprint: c.launchFingerprint(resolvedClaude: claude), parts: c.launchParts(resolvedClaude: claude), trust: t)
    #expect(c.confirmedLaunchMac == nil && c.confirmedLaunchMacs?.count == 1)
    #expect(verdict(c, t).willReturn)
  }
}
