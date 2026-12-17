import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// #1458: an app put in place by hand (a zip) is newer than the agent's checkout. At launch the updater's own prepare moves the checkout to the
/// app's commit and Main restarts onto it; only forward, once per (app commit, checkout head) pair.
@Suite("Auto update: catching the checkout up at launch", .serialized)
struct AutoUpdaterCatchupTests {
  typealias Rig = AutoUpdaterTests.Rig

  /// The launchd helper as the CLI wiring sees it: what it was asked to restart onto, and whether it started after the restart.
  final class Helper: @unchecked Sendable {
    let restarts = AutoUpdaterTests.Box<[String]>([])
    let answer = AutoUpdaterTests.Box<AutoUpdate.MainRestart>(.started)
    let startedAfter = AutoUpdaterTests.Box(true)
  }

  /// An updater of the app at `version`, built from `commit`. `proves`: what the new app's proof of the restart says.
  static func launch(
    _ r: Rig, version: String = "1.5.0", commit: String?, proves: Bool = true, sdk: Bool = false, helper: Helper = Helper(),
    hooks: (@Sendable (inout AutoUpdater.Hooks) -> Void)? = nil
  ) -> AutoUpdater {
    r.updater(
      version: version, healthy: proves, options: {
        $0.bundledCommit = commit
        $0.healthWait = 600  // the proof's time; the rig's 2 s is for the swap's own tests
      },
      hooks: { h in
        h.restartHelperOnto = { [helper] head in
          helper.restarts.edit { $0.append(head) }
          return sdk ? .notNeeded : helper.answer.get()  // on the SDK the main restart IS the kickstart
        }
        h.helperStartedAfter = { [helper] _ in helper.startedAfter.get() }
        if sdk {  // Main under the launchd helper: this app has no Main of its own
          h.healthy = { false }
          h.sdkMainUp = { true }
        }
        hooks?(&h)
      })
  }

  /// Ticks 30 s apart until the run ends (nothing left to do) or `max` looks.
  static func drive(_ r: Rig, _ u: AutoUpdater, max: Int = 12) {
    for _ in 0..<max {
      u.tick()
      r.clock.edit { $0 += 30 }
    }
  }

  /// The checkout on `sha` (fetched from the public repo first).
  static func checkout(_ r: Rig, on sha: String) {
    r.git(["fetch", "-q", r.root + "/origin.git", "+refs/tags/*:refs/tags/*"], in: r.checkout)
    r.git(["checkout", "-q", "--detach", sha], in: r.checkout)
  }

  /// A commit that is NOT in B's history: a sibling of A and B. Published, it is tagged `tag` in the public repo (a release); nil: it
  /// exists only in the checkout (an owner's own commit, or a release nobody knows).
  static func sibling(_ r: Rig, tag: String?, annotated: Bool = false) -> String {
    let src = r.root + "/src"
    r.git(["-C", src, "checkout", "-q", "-b", "sib" + (tag ?? "x"), r.a])
    try? r.write(src + "/sibling.txt", tag ?? "unpublished")
    r.git(["-C", src, "add", "-A"]); r.git(["-C", src, "commit", "-qm", "sibling"])
    let s = r.git(["-C", src, "rev-parse", "HEAD"])
    if let tag {
      if annotated { r.git(["-C", src, "tag", "-a", "-m", "release", tag, s]) }  // the tag object is not the commit: only its peeled line is
      r.git(["-C", src, "push", "-q", r.root + "/origin.git", annotated ? "refs/tags/\(tag):refs/tags/\(tag)" : "\(s):refs/tags/\(tag)"])
    }
    // the checkout gets the commit by a transfer from the source repo, not from the public one
    r.git(["fetch", "-q", src, "sib" + (tag ?? "x")], in: r.checkout)
    return s
  }

  static func nothingHappened(_ r: Rig, head: String, _ why: Comment? = nil) {
    #expect(r.head() == head, why)
    #expect(r.restartsOnto.get().isEmpty && r.spawns.get().isEmpty && r.posts.get().isEmpty, why)
  }

  // (a)
  @Test func anAppNewerThanItsCheckoutMovesTheCheckoutOnceThenRestartsAndProvesIt() throws {
    let r = try Rig()
    let u = Self.launch(r, commit: r.b)
    #expect(r.head() == r.a)
    Self.drive(r, u)
    #expect(r.head() == r.b, "the checkout is on the app's commit")
    #expect(r.restartsOnto.get() == [r.b], "Main restarted onto it, once")
    #expect(r.log().components(separatedBy: "pnpm install").count - 1 == 1, "the packages installed once: \(r.log())")
    #expect(r.audit().contains("auto_update catchup_done"))
    #expect(r.healthAsked.get().first?.0 == r.b, "the same proof the updater asks of a new app")
    #expect(r.posts.get() == [AutoUpdate.updatedLine("1.5.0")])
    #expect(r.spawns.get().isEmpty, "no app swap: the app is already the new one")
  }

  @Test func theCatchUpFetchesTheReleaseTagSoBridgeUpNamesTheRelease() throws {
    let r = try Rig()
    r.git(["push", "-q", r.root + "/origin.git", "\(r.b):refs/tags/mac-v1.5.0"], in: r.checkout)
    r.git(["tag", "-d", "mac-v1.5.0"], in: r.checkout)  // the clone lacks it, as a Mac stranded on the older release does
    let u = Self.launch(r, commit: r.b)
    Self.drive(r, u)
    #expect(r.head() == r.b)
    #expect(r.git(["rev-parse", "--verify", "--quiet", "refs/tags/mac-v1.5.0^{commit}"], in: r.checkout) == r.b, "the release's own tag is here")
  }

  // (b)
  @Test func theSameCommitDoesNothing() throws {
    let r = try Rig()
    Self.drive(r, Self.launch(r, commit: r.a))
    Self.nothingHappened(r, head: r.a)
  }

  // (c)
  @Test func aCheckoutAheadOfTheAppIsNeverMovedBackAndIsLogged() throws {
    let r = try Rig()
    Self.checkout(r, on: r.b)
    Self.drive(r, Self.launch(r, version: "1.4.0", commit: r.a))
    Self.nothingHappened(r, head: r.b)
    #expect(r.audit().contains("catchup_skipped why=head_ahead"))
    Self.drive(r, Self.launch(r, version: "1.4.0", commit: r.a))
    #expect(r.audit().contains("catchup_skipped why=already_tried"), "a permanent outcome is not looked at again")
  }

  // (d)
  @Test func aFolderTheUpdaterDoesNotManageOrACodeFolderWithChangesIsLeftAlone() throws {
    let r = try Rig()
    Self.drive(r, Self.launch(r, commit: r.b, hooks: { $0.checkout = { nil } }))
    Self.nothingHappened(r, head: r.a, "no managed checkout")
    try r.write(r.checkout + "/apps/desktop/scripts/install.sh", "#!/bin/bash\necho mine\n", mode: 0o755)  // an owner's edit
    Self.drive(r, Self.launch(r, commit: r.b))
    #expect(r.head() == r.a && r.restartsOnto.get().isEmpty && r.spawns.get().isEmpty, "a dev folder with changes of its own")
    #expect(r.audit().contains("catchup_skipped why=checkout_dirty"))
    #expect(r.posts.get().count == 1 && r.posts.get()[0].contains("changes of its own"), "the owner can fix it, so it is said: \(r.posts.get())")
    Self.drive(r, Self.launch(r, commit: r.b))
    #expect(r.posts.get().count == 1, "once")
  }

  // (f)
  @Test func noBundledCommitDoesNothing() throws {
    let r = try Rig()
    Self.drive(r, Self.launch(r, commit: nil))
    Self.drive(r, Self.launch(r, commit: "not-a-commit"))
    Self.nothingHappened(r, head: r.a)
  }

  // (e) and R1-1
  @Test func aFailureThatMayPassIsTriedOnLaterLaunchesThreeTimesThenStops() throws {
    let r = try Rig()
    try r.write(r.stub + "/pnpm", "#!/bin/bash\necho \"pnpm $*\" >> \"\(r.stubLog)\"\nexit 1\n", mode: 0o755)  // the packages cannot install
    let installs = { r.log().components(separatedBy: "pnpm install").count }
    var seen = [installs()]
    for _ in 0..<4 {
      Self.drive(r, Self.launch(r, commit: r.b))  // one launch each
      seen.append(installs())
      #expect(r.head() == r.a, "put back every time")
    }
    #expect(seen[1] > seen[0] && seen[2] > seen[1] && seen[3] > seen[2], "launches 1 to 3 each tried: \(seen)")
    #expect(seen[4] == seen[3], "the 4th launch of the same pair does not: \(seen)")
    #expect(r.restartsOnto.get().isEmpty)
    #expect(r.posts.get().count == 1 && r.posts.get()[0].contains("couldn't update"), "said once per reason: \(r.posts.get())")
    #expect(r.audit().contains("catchup_skipped why=gave_up_after_tries"))
  }

  // (g)
  @Test func theZeroPointOneTwentyOneSiblingIsCaughtUp() throws {
    let r = try Rig()
    let s = Self.sibling(r, tag: "mac-v0.1.21")
    Self.checkout(r, on: s)
    Self.drive(r, Self.launch(r, version: "0.1.26", commit: r.b))
    #expect(r.head() == r.b, "a public release older than the app moves forward though it is not in the history")
    #expect(r.restartsOnto.get() == [r.b])
  }

  // (h)
  @Test func anUnknownSiblingAndASiblingOfAHigherVersionAreLeftAlone() throws {
    let r = try Rig()
    let unknown = Self.sibling(r, tag: nil)
    Self.checkout(r, on: unknown)
    Self.drive(r, Self.launch(r, version: "0.1.26", commit: r.b))
    Self.nothingHappened(r, head: unknown, "an untagged commit")
    let r2 = try Rig()
    let newer = Self.sibling(r2, tag: "mac-v0.1.30")
    Self.checkout(r2, on: newer)
    Self.drive(r2, Self.launch(r2, version: "0.1.26", commit: r2.b))
    Self.nothingHappened(r2, head: newer, "a release newer than the app")
    #expect(r.audit().contains("catchup_skipped why=local-commits"))
  }

  // security: nothing the checkout says is believed, and no ref is written for the check
  @Test func aTagOrRefOnlyInTheCheckoutIsNotBelieved() throws {
    let r = try Rig()
    let s = Self.sibling(r, tag: nil)
    Self.checkout(r, on: s)
    r.git(["tag", "mac-v0.1.21", s], in: r.checkout)  // the folder is writable: its own tags prove nothing
    r.git(["update-ref", "refs/talos-release-check/mac-v0.0.1", s], in: r.checkout)
    r.git(["update-ref", "refs/talos-release-check/mac-v9.9.9", s], in: r.checkout)
    Self.drive(r, Self.launch(r, version: "0.1.26", commit: r.b))
    Self.nothingHappened(r, head: s)
    #expect(r.git(["for-each-ref", "refs/talos-release-check"], in: r.checkout).contains(s), "the planted refs are left as they were, and none was written")
  }

  @Test func aRemoteAnnotatedTagPeelingToHeadAtALowerVersionIsAllowed() throws {
    let r = try Rig()
    let s = Self.sibling(r, tag: "mac-v0.1.21", annotated: true)
    Self.checkout(r, on: s)
    Self.drive(r, Self.launch(r, version: "0.1.26", commit: r.b))
    #expect(r.head() == r.b && r.restartsOnto.get() == [r.b])
    #expect(r.git(["for-each-ref", "refs/talos-release-check"], in: r.checkout).isEmpty, "no ref written by the check")
  }

  @Test func whenTheTagListCannotBeAskedForItIsRefused() throws {
    let r = try Rig()
    let s = Self.sibling(r, tag: "mac-v0.1.21")
    Self.checkout(r, on: s)
    let wrapper = r.root + "/git-no-ls-remote"
    try r.write(wrapper, "#!/bin/bash\nfor a in \"$@\"; do [ \"$a\" = ls-remote ] && exit 128; done\nexec /usr/bin/git \"$@\"\n", mode: 0o755)
    let u = r.updater(
      version: "0.1.26", healthy: true, options: { $0.bundledCommit = r.b; $0.gitPath = wrapper }, hooks: nil)
    Self.drive(r, u)
    Self.nothingHappened(r, head: s)
  }

  // both modes
  @Test func theCliRestartWaitsForMainWhileTheSdkNeedsOnlyTheHelper() throws {
    let r = try Rig()
    r.restartAnswer.set(.notYet)  // CLI: somebody is typing / Main is starting
    let u = Self.launch(r, commit: r.b)
    Self.drive(r, u, max: 8)
    #expect(r.head() == r.b && r.restartsOnto.get().count >= 2 && r.posts.get().isEmpty, "asked again each look, nothing said yet")
    r.restartAnswer.set(.started)
    Self.drive(r, u, max: 3)
    #expect(r.posts.get() == [AutoUpdate.updatedLine("1.5.0")])

    let s = try Rig()  // SDK: this app is not healthy as a Main host, the helper is up
    Self.drive(s, Self.launch(s, commit: s.b, sdk: true))
    #expect(s.head() == s.b && s.restartsOnto.get() == [s.b])
    let t = try Rig()  // neither: it never starts
    Self.drive(t, Self.launch(t, commit: t.b, hooks: { $0.healthy = { false } }))
    Self.nothingHappened(t, head: t.a)
  }

  @Test func aRestartThatIsNeverProvedPutsTheCheckoutBackAndRestartsOnTheOldCode() throws {
    let r = try Rig()
    let u = Self.launch(r, commit: r.b, proves: false)
    Self.drive(r, u, max: 30)
    #expect(r.head() == r.a)
    #expect(r.restartsOnto.get() == [r.b, r.a], "onto the release, then back")
    #expect(r.posts.get().count == 1)
  }

  @Test func aBusyMainHoldsItAndAnOwnerMessageStartsTheWaitAgain() throws {
    let r = try Rig()
    r.busy.set(["main: busy"])
    let u = Self.launch(r, commit: r.b)
    Self.drive(r, u, max: 6)
    #expect(r.head() == r.a)
    r.busy.set([])
    Self.drive(r, u, max: 6)
    #expect(r.head() == r.b)
  }

  // R1-6: the launchd helper, in the CLI mode
  @Test func aCliCatchUpKickstartsTheHelperToo() throws {
    let r = try Rig()
    let helper = Helper()
    Self.drive(r, Self.launch(r, commit: r.b, helper: helper))
    #expect(r.head() == r.b && r.restartsOnto.get() == [r.b], "Main")
    #expect(helper.restarts.get() == [r.b], "and the helper, once")
    #expect(r.posts.get() == [AutoUpdate.updatedLine("1.5.0")])
  }

  @Test func aHelperThatDidNotRestartFailsTheProofAndTheCheckoutGoesBack() throws {
    let r = try Rig()
    let helper = Helper()
    helper.startedAfter.set(false)  // the helper's start time is older than the move
    Self.drive(r, Self.launch(r, commit: r.b, helper: helper), max: 30)
    #expect(r.head() == r.a)
    #expect(r.restartsOnto.get() == [r.b, r.a] && helper.restarts.get() == [r.b, r.a], "both onto the release, then both back")
    #expect(r.posts.get().count == 1 && !r.posts.get()[0].contains("updated to"))
  }

  @Test func theHelperRestarterKickstartsOnlyARunningHelperAndProvesItByItsStartTime() {
    let calls = AutoUpdaterTests.Box<[String]>([])
    let state = AutoUpdaterTests.Box("running")
    let run: SuperviseAgentRunner.Run = { argv, _, _ in
      calls.edit { $0.append(argv.dropFirst().joined(separator: " ")) }
      if argv.contains("print") {
        switch state.get() {
        case "running": return RunResult(status: 0, stdout: Data("state = running\n\tpid = 4242\n".utf8), stderr: Data(), timedOut: false)
        case "idle": return RunResult(status: 0, stdout: Data("state = waiting\n".utf8), stderr: Data(), timedOut: false)  // loaded, no process
        default: return RunResult(status: 113, stdout: Data(), stderr: Data(), timedOut: false)
        }
      }
      return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    let t0 = Date(timeIntervalSince1970: 1_000_000)
    let late = SdkHelperRestarter(uid: 501, via: run, started: { _ in t0.addingTimeInterval(10) })
    #expect(late.restartIfRunning(for: "abc") == .started)
    #expect(calls.get().contains { $0.hasPrefix("kickstart -k gui/501/") })
    #expect(late.startedAfter(t0), "started after")
    let old = SdkHelperRestarter(uid: 501, via: run, started: { _ in t0.addingTimeInterval(-10) })
    #expect(!old.startedAfter(t0), "a helper that started before the move is not proof")
    state.set("idle")
    calls.set([])
    #expect(late.restartIfRunning(for: "ghi") == .notNeeded && !calls.get().contains { $0.hasPrefix("kickstart") }, "an idle helper is not kicked")
    #expect(late.startedAfter(t0), "and it runs no old code, so the proof passes (it would roll back every catch-up otherwise)")
    state.set("notLoaded")
    calls.set([])
    #expect(late.restartIfRunning(for: "def") == .notNeeded && !calls.get().contains { $0.hasPrefix("kickstart") }, "no helper, nothing to kick")
    #expect(late.startedAfter(t0), "and nothing to prove")
  }

  // R1-1: the proof's time starts when the restart is accepted
  @Test func theProofsTimeCountsFromTheAcceptedRestartNotFromTheMove() throws {
    let r = try Rig()
    let proof = AutoUpdaterTests.Box(false)
    r.restartAnswer.set(.notYet)
    let u = Self.launch(r, commit: r.b, hooks: { h in h.healthyAfterUpdate = { _, _ in proof.get() } })
    Self.drive(r, u, max: 18)  // Main is not restartable for ~450 s of the 600
    #expect(r.head() == r.b && r.posts.get().isEmpty)
    r.restartAnswer.set(.started)
    Self.drive(r, u, max: 16)  // and then ~450 s more with no proof: 900 s after the move, 450 after the acceptance
    #expect(r.head() == r.b && r.posts.get().isEmpty, "not rolled back yet: \(r.audit())")
    proof.set(true)
    Self.drive(r, u, max: 2)
    #expect(r.posts.get() == [AutoUpdate.updatedLine("1.5.0")])
  }

  // R1-3
  @Test func aRollbackThatCouldNotRestartMainOnTheOldCodeSaysHowToFinish() throws {
    let r = try Rig()
    let a = r.a
    Self.drive(
      r,
      Self.launch(r, commit: r.b, proves: false, hooks: { h in h.restartMainOnto = { [restartsOnto = r.restartsOnto] head in
        restartsOnto.edit { $0.append(head) }
        return head == a ? .refused : .started
      } }), max: 30)
    #expect(r.head() == r.a)
    #expect(r.posts.get().count == 1 && r.posts.get()[0].contains("Restart Talos from the menu"), "\(r.posts.get())")
  }

  // R1-2: a redirect written into the checkout's config after the preflight changes nothing
  @Test func anInsteadOfInTheCheckoutConfigDoesNotChangeWhoseTagsAreBelieved() throws {
    let r = try Rig()
    let u = Self.sibling(r, tag: nil)  // the checkout's own commit: no release
    Self.checkout(r, on: u)
    // an evil "public repo" that tags exactly that commit as a lower release
    let evil = r.root + "/evil.git"
    r.git(["init", "-q", "--bare", evil])
    r.git(["push", "-q", evil, "\(u):refs/tags/mac-v0.1.21"], in: r.checkout)
    // a git that, right before the script's ls-remote, writes the redirect into the checkout's own config (the preflight has passed by then)
    let wrapper = r.root + "/git-redirect"
    let cfg = r.checkout + "/.git/config"
    try r.write(
      wrapper,
      "#!/bin/bash\nfor a in \"$@\"; do if [ \"$a\" = ls-remote ]; then printf '[url \"\(evil)\"]\\n\\tinsteadOf = \(r.root)/origin.git\\n' >> '\(cfg)'; fi; done\nexec /usr/bin/git \"$@\"\n",
      mode: 0o755)
    let l = r.updater(version: "0.1.26", healthy: true, options: { $0.bundledCommit = r.b; $0.gitPath = wrapper }, hooks: nil)
    Self.drive(r, l)
    #expect(try String(contentsOfFile: cfg, encoding: .utf8).contains("insteadOf"), "the redirect really was in place")
    Self.nothingHappened(r, head: u, "the real list of tags was asked, and has no such release")
  }

  // R1-7
  @Test func withAutomaticUpdatesOffItOffersFinishUpdateOnceAndAppliesOnlyOnThePress() throws {
    let r = try Rig()
    r.on.set(false)
    let u = Self.launch(r, commit: r.b)
    Self.drive(r, u)
    #expect(r.head() == r.a && r.restartsOnto.get().isEmpty && r.spawns.get().isEmpty, "nothing applied")
    #expect(u.status == .finishUpdate(version: "1.5.0"))
    #expect(r.posts.get() == [AutoUpdate.finishUpdateLine("1.5.0")], "one notice")
    Self.drive(r, Self.launch(r, commit: r.b))  // the next launch offers again in the window, but does not say it again
    #expect(r.posts.get().count == 1)
    u.finishCatchup()
    Self.drive(r, u)
    #expect(r.head() == r.b && r.restartsOnto.get() == [r.b], "the press ran the same catch-up")
    #expect(u.status == .done(version: "1.5.0"))
    #expect(r.posts.get().last == AutoUpdate.updatedLine("1.5.0"))
  }

  /// A launch whose Main is never quiet: its wait runs out at the cap, and that counts as one try.
  static func busyLaunch(_ r: Rig, version: String = "1.5.0", commit: String?) -> AutoUpdater {
    r.busy.set(["main: busy"])
    let u = launch(r, version: version, commit: commit)
    u.tick()
    r.clock.edit { $0 += AutoUpdate.quietCap + 60 }
    u.tick()
    u.tick()
    return u
  }

  // 0.1.28: the busy cap must not strand a Mac
  @Test func aNewAppVersionGetsAFreshBusyCount() throws {
    let r = try Rig()
    for _ in 0..<3 { _ = Self.busyLaunch(r, commit: r.b) }
    let again = Self.busyLaunch(r, commit: r.b)
    #expect(again.status == .finishUpdate(version: "1.5.0"), "the same version is at the cap: \(again.status)")
    let fresh = Self.busyLaunch(r, version: "1.6.0", commit: r.b)  // the same commit: only the version differs
    #expect(fresh.status != .finishUpdate(version: "1.6.0"), "a new version starts counting again: \(fresh.status)")
    r.busy.set([])
    Self.drive(r, Self.launch(r, version: "1.6.0", commit: r.b))
    #expect(r.head() == r.b && r.restartsOnto.get() == [r.b], "\(r.audit())")
  }

  /// 0.1.28 review R1-1: with updates on, the busy cap is a back-off, never "wait for the owner": the offer is a shortcut beside the
  /// feed check and the quiet retries, which finish the catch-up by themselves.
  @Test func aBusyCappedCatchUpFinishesByItselfOnceMainIsQuietWithNoPress() throws {
    let r = try Rig()
    var u = Self.launch(r, commit: r.b)
    for _ in 0..<3 { u = Self.busyLaunch(r, commit: r.b) }
    #expect(u.status == .finishUpdate(version: "1.5.0"), "\(u.status)")
    #expect(r.posts.get().contains(AutoUpdate.finishUpdateLine("1.5.0")), "told once: \(r.posts.get())")
    #expect(r.head() == r.a)
    r.busy.set([])
    let later = Self.launch(r, commit: r.b)  // the next launch retries at once, quietly and uncounted
    Self.drive(r, later, max: 8)
    #expect(r.head() == r.b && r.restartsOnto.get() == [r.b], "no press: \(later.status) \(r.audit())")
    #expect(r.posts.get().filter { $0 == AutoUpdate.finishUpdateLine("1.5.0") }.count == 1, "the notice is not said again")
  }

  @Test func theBusyCappedRetryComesHourlyWithinOneRun() throws {
    let r = try Rig()
    var u = Self.launch(r, commit: r.b)
    for _ in 0..<3 { u = Self.busyLaunch(r, commit: r.b) }
    r.busy.set([])
    r.clock.edit { $0 += 3600 + 60 }  // no launch: the same app, an hour on
    Self.drive(r, u, max: 8)
    #expect(r.head() == r.b, "\(u.status) \(r.audit())")
  }

  @Test func theFinishButtonOfABusyCappedOfferIsAShortcutForTheSameCatchUp() throws {
    let r = try Rig()
    var u = Self.launch(r, commit: r.b)
    for _ in 0..<3 { u = Self.busyLaunch(r, commit: r.b) }
    r.busy.set([])
    u.finishCatchup()  // an hour before the quiet retry is due
    Self.drive(r, u, max: 8)
    #expect(r.head() == r.b && r.restartsOnto.get() == [r.b], "the press ran the catch-up: \(r.audit())")
  }

  @Test func aNewerReleaseIsNeverBlockedByABusyCappedCatchUp() throws {
    let r = try Rig()
    for _ in 0..<3 { _ = Self.busyLaunch(r, version: "1.4.0", commit: r.b) }
    try r.publish()  // 1.5.0, newer than the app
    let u = Self.launch(r, version: "1.4.0", commit: r.b)  // Main is still never quiet
    Self.drive(r, u, max: 24)
    #expect(u.status.pendingVersion == "1.5.0" || !r.spawns.get().isEmpty, "the release was taken (and, with Main busy, installed after the grace window): \(u.status) \(r.audit())")
    r.busy.set([])
    Self.drive(r, u, max: 24)
    #expect(!r.spawns.get().isEmpty, "and it went ahead once Main was quiet: \(u.status)")
  }

  @Test func anUpToDateFeedResultDoesNotReplaceTheFinishOffer() throws {
    let r = try Rig()
    for _ in 0..<3 { _ = Self.busyLaunch(r, version: "1.4.0", commit: r.b) }
    try r.publish(version: "1.4.0")  // nothing newer
    let u = Self.launch(r, version: "1.4.0", commit: r.b)
    Self.drive(r, u, max: 24)
    #expect(u.status == .finishUpdate(version: "1.4.0"), "\(u.status) \(r.audit())")
  }

  /// Review R1-2: pressing Finish on a busy-capped offer that gives up again must change the status twice, or the window stays on Preparing.
  @Test func aFinishPressThatGivesUpAgainShowsPreparingThenTheOfferAgain() throws {
    let r = try Rig()
    let seen = AutoUpdaterTests.Box<[UpdateStatus]>([])
    var u = Self.launch(r, commit: r.b)
    for _ in 0..<2 { u = Self.busyLaunch(r, commit: r.b) }
    r.busy.set(["main: busy"])
    u = Self.launch(r, commit: r.b, hooks: { $0.onStatus = { s in seen.edit { $0.append(s) } } })
    u.tick()
    r.clock.edit { $0 += AutoUpdate.quietCap + 60 }
    u.tick()
    u.tick()
    #expect(u.status == .finishUpdate(version: "1.5.0"), "capped: \(u.status)")
    seen.set([])
    u.finishCatchup()
    u.queue.sync {}
    r.clock.edit { $0 += AutoUpdate.quietCap + 60 }
    u.tick()
    u.tick()
    #expect(seen.get().first == .preparing(version: "1.5.0"), "\(seen.get())")
    #expect(seen.get().last == .finishUpdate(version: "1.5.0"), "the window gets the offer back: \(seen.get())")
  }

  /// Review R2-1: only "never quiet" and a failure before the move keep a busy-capped pair open. A retry that moved the checkout and
  /// failed its proof is counted, ends the back-off, and is not run again every hour.
  @Test func aBusyCappedRetryWhoseProofFailsRunsOnceAndNeverAgain() throws {
    let r = try Rig()
    for _ in 0..<3 { _ = Self.busyLaunch(r, commit: r.b) }
    r.busy.set([])  // Main is quiet now, but the new code will not prove itself
    let u = Self.launch(r, commit: r.b, proves: false)
    Self.drive(r, u, max: 40)
    #expect(r.restartsOnto.get() == [r.b, r.a], "one move, one rollback: \(r.restartsOnto.get())")
    #expect(r.head() == r.a)
    for _ in 0..<4 {
      r.clock.edit { $0 += 3600 + 60 }  // an hour on, the same app
      Self.drive(r, u, max: 40)
    }
    Self.drive(r, Self.launch(r, commit: r.b, proves: false), max: 40)  // and a later launch
    #expect(r.restartsOnto.get() == [r.b, r.a], "nothing again: \(r.restartsOnto.get()) \(r.audit())")
  }

  @Test func aBusyCappedRetryWhoseRollbackFailsStopsAskingForGood() throws {
    let r = try Rig()
    for _ in 0..<3 { _ = Self.busyLaunch(r, commit: r.b) }
    r.busy.set([])
    let failRestore: @Sendable (inout AutoUpdater.Hooks) -> Void = { h in
      let real = h.run
      h.run = { argv, env, t in
        argv.contains("--restore") ? RunResult(status: 21, stdout: Data(), stderr: Data("no".utf8), timedOut: false) : real(argv, env, t)
      }
    }
    let u = Self.launch(r, commit: r.b, proves: false, hooks: failRestore)
    Self.drive(r, u, max: 40)
    let n = r.restartsOnto.get().count
    #expect(n > 0)
    for _ in 0..<4 {
      r.clock.edit { $0 += 3600 + 60 }
      Self.drive(r, u, max: 40)
    }
    Self.drive(r, Self.launch(r, commit: r.b, proves: false, hooks: failRestore), max: 40)
    #expect(r.restartsOnto.get().count == n, "no further attempt: \(r.restartsOnto.get()) \(r.audit())")
  }

  /// Review R1-6: a fetch that fails on a busy-capped pair does not turn it into a closed one.
  @Test func aFailedFetchOnABusyCappedPairKeepsTheBusyRecord() throws {
    let r = try Rig()
    let fake = String(repeating: "c", count: 40)  // a commit the public repo does not have
    let dir = r.home + "/" + AutoUpdate.folder
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let key = fake + "|" + r.a
    let rec = [key: "gave_up:busy 2026-12-12T00:00:00Z v1.5.0"]
    try JSONSerialization.data(withJSONObject: rec).write(to: URL(fileURLWithPath: dir + "/catchup.json"))
    Self.drive(r, Self.launch(r, commit: fake), max: 4)
    let after = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: dir + "/catchup.json"))) as? [String: String]
    #expect(after?[key]?.hasPrefix("gave_up:busy") == true, "\(String(describing: after))")
  }

  // R1-4: a run cut off by a quit or a crash
  static func pendingPath(_ r: Rig) -> String { r.home + "/" + AutoUpdate.folder + "/catchup-pending.json" }

  /// The record a cut-off run leaves: written before the checkout moves.
  static func writePending(_ r: Rig, commit: String, old: String, ref: String = "main") throws {
    try FileManager.default.createDirectory(atPath: r.home + "/" + AutoUpdate.folder, withIntermediateDirectories: true)
    let o = ["commit": commit, "old_head": old, "ref": ref, "key": commit + "|" + old, "mode": "cli", "at": ISOTime.string(Date().timeIntervalSince1970 - 5)]
    try JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]).write(to: URL(fileURLWithPath: pendingPath(r)))
  }

  @Test func theRecordIsWrittenBeforeTheCheckoutMovesAndGoneWhenItEnds() throws {
    let r = try Rig()
    let pending = Self.pendingPath(r)
    // the stand-in pnpm runs inside --prepare, after the checkout has moved: it says whether the record was there
    try r.write(r.stub + "/pnpm", "#!/bin/bash\n[ -f '\(pending)' ] && echo record-present >> \"\(r.stubLog)\"\nexit 0\n", mode: 0o755)
    Self.drive(r, Self.launch(r, commit: r.b))
    #expect(r.log().contains("record-present"), "written before the move")
    #expect(!FileManager.default.fileExists(atPath: pending) && r.head() == r.b, "and cleared at the end")
  }

  @Test func aRecordWithTheCheckoutOnItsCommitResumesAtTheRestartAndProof() throws {
    let r = try Rig()
    Self.checkout(r, on: r.b)  // the cut-off run had moved it
    try Self.writePending(r, commit: r.b, old: r.a)
    let helper = Helper()
    Self.drive(r, Self.launch(r, commit: r.b, helper: helper))
    #expect(r.log().isEmpty, "no second prepare: \(r.log())")
    #expect(r.restartsOnto.get() == [r.b] && helper.restarts.get() == [r.b], "Main and the helper restarted onto it")
    #expect(r.posts.get() == [AutoUpdate.updatedLine("1.5.0")])
    #expect(!FileManager.default.fileExists(atPath: Self.pendingPath(r)))
    #expect(r.audit().contains("catchup_resumed"))
  }

  @Test func aRecordWithTheCheckoutOnItsOldHeadIsDroppedAndTheNormalCatchUpFollows() throws {
    let r = try Rig()
    try Self.writePending(r, commit: r.b, old: r.a)  // the checkout never moved: still on A
    Self.drive(r, Self.launch(r, commit: r.b))
    #expect(r.audit().contains("catchup_pending_dropped why=never_moved"))
    #expect(r.head() == r.b && r.restartsOnto.get() == [r.b], "a normal catch-up")
    #expect(!r.audit().contains("catchup_resumed"))
    #expect(!FileManager.default.fileExists(atPath: Self.pendingPath(r)))
  }

  @Test func aResumedRunWhoseProofMissesPutsTheCheckoutBack() throws {
    let r = try Rig()
    Self.checkout(r, on: r.b)
    try Self.writePending(r, commit: r.b, old: r.a)
    Self.drive(r, Self.launch(r, commit: r.b, proves: false), max: 30)
    #expect(r.head() == r.a, "back on main's old commit")
    #expect(r.restartsOnto.get() == [r.b, r.a])
    #expect(r.posts.get().count == 1 && !r.posts.get()[0].contains("updated to"))
    #expect(!FileManager.default.fileExists(atPath: Self.pendingPath(r)))
  }

  @Test func aRecordWithTheCheckoutSomewhereElseIsDroppedAndSaidOnce() throws {
    let r = try Rig()
    Self.checkout(r, on: r.b)
    try Self.writePending(r, commit: String(repeating: "1", count: 40), old: String(repeating: "2", count: 40))
    Self.drive(r, Self.launch(r, commit: r.b))
    Self.drive(r, Self.launch(r, commit: r.b))
    #expect(r.restartsOnto.get().isEmpty && r.spawns.get().isEmpty)
    #expect(r.posts.get().count == 1 && r.posts.get()[0].contains("couldn't update"), "\(r.posts.get())")
    #expect(!FileManager.default.fileExists(atPath: Self.pendingPath(r)))
    #expect(r.audit().contains("catchup_pending_dropped") && r.audit().contains("why=checkout_elsewhere"))
  }

  @Test func aResumedRunCountsAgainstTheSameCap() throws {
    let r = try Rig()
    Self.checkout(r, on: r.b)
    for _ in 0..<3 {  // three cut-off runs in a row, each left the record behind
      try Self.writePending(r, commit: r.b, old: r.a)
      let u = Self.launch(r, commit: r.b, hooks: { $0.restartMainOnto = { _ in .notYet } })  // each is cut off again before it ends
      u.tick()
    }
    try Self.writePending(r, commit: r.b, old: r.a)
    Self.drive(r, Self.launch(r, commit: r.b))
    #expect(r.audit().contains("catchup_pending_dropped why=gave_up_after_tries"), r.audit().isEmpty ? "no audit" : "")
    #expect(r.restartsOnto.get().isEmpty)
  }

  // R2-2: a resumed run waits for quiet like a live one
  @Test func aResumedRunWaitsForAQuietMainBeforeItRestartsAnything() throws {
    let r = try Rig()
    Self.checkout(r, on: r.b)
    try Self.writePending(r, commit: r.b, old: r.a)
    r.busy.set(["main: busy"])  // a turn is running
    let helper = Helper()
    let u = Self.launch(r, commit: r.b, helper: helper)
    Self.drive(r, u, max: 8)
    #expect(r.restartsOnto.get().isEmpty && helper.restarts.get().isEmpty && r.posts.get().isEmpty, "nothing is cut while the turn runs")
    r.busy.set([])
    Self.drive(r, u, max: 6)
    #expect(r.restartsOnto.get() == [r.b] && helper.restarts.get() == [r.b])
    #expect(r.posts.get() == [AutoUpdate.updatedLine("1.5.0")])
  }

  @Test func aResumedRunWithAutomaticUpdatesOffOffersFinishUpdateAndRestartsNothing() throws {
    let r = try Rig()
    r.on.set(false)
    Self.checkout(r, on: r.b)
    try Self.writePending(r, commit: r.b, old: r.a)
    let helper = Helper()
    let u = Self.launch(r, commit: r.b, helper: helper)
    Self.drive(r, u)
    #expect(r.restartsOnto.get().isEmpty && helper.restarts.get().isEmpty, "nothing restarted")
    #expect(u.status == .finishUpdate(version: "1.5.0") && r.posts.get() == [AutoUpdate.finishUpdateLine("1.5.0")])
    #expect(r.head() == r.b && FileManager.default.fileExists(atPath: Self.pendingPath(r)), "the checkout stays on the commit, the record stays")
    u.finishCatchup()
    Self.drive(r, u)
    #expect(r.restartsOnto.get() == [r.b] && helper.restarts.get() == [r.b], "the press finishes it")
  }

  // R2-1: no launch loop after rollback failures
  @Test func threeRollbackFailuresEndTheTriesAndTheFourthLaunchRestartsNothingAndSaysItOnce() throws {
    let r = try Rig()
    let failRestore: @Sendable (inout AutoUpdater.Hooks) -> Void = { h in
      let real = h.run
      h.run = { argv, env, t in
        argv.contains("--restore") ? RunResult(status: 21, stdout: Data(), stderr: Data("no".utf8), timedOut: false) : real(argv, env, t)
      }
    }
    var restarts: [Int] = []
    for _ in 0..<5 {
      Self.drive(r, Self.launch(r, commit: r.b, proves: false, hooks: failRestore), max: 30)
      restarts.append(r.restartsOnto.get().count)
    }
    #expect(restarts[0] > 0 && restarts[1] > restarts[0], "the first two launches tried: \(restarts)")
    #expect(restarts[2] == restarts[1] && restarts[3] == restarts[1] && restarts[4] == restarts[1], "then nothing is restarted: \(restarts)")
    let mixed = r.posts.get().filter { $0.contains("Restart Talos from the menu") }
    #expect(mixed.count == 1 && mixed[0].contains("newer code"), "the mixed-code notice, once: \(r.posts.get())")
    #expect(!FileManager.default.fileExists(atPath: Self.pendingPath(r)), "the record is dropped at the cap")
    #expect(r.audit().contains("why=gave_up_after_tries"))
  }

  // #1484: a catch-up that waits says why, in catchup.json and in the audit log
  /// The note kept for this launch's pair (`<app commit>|<checkout head>`), nil when none.
  static func note(_ r: Rig) throws -> String? {
    let path = r.home + "/" + AutoUpdate.folder + "/catchup.json"
    guard let d = FileManager.default.contents(atPath: path) else { return nil }
    return (try JSONSerialization.jsonObject(with: d) as? [String: String])?[r.b + "|" + r.a]
  }

  /// One launch that waits the whole cap on `why` (the look's answer), then gives up: the note it left.
  static func waitedNote(_ r: Rig, why: [String], hooks: (@Sendable (inout AutoUpdater.Hooks) -> Void)? = nil) throws -> String? {
    r.busy.set(why)
    let u = launch(r, commit: r.b, hooks: hooks)
    u.tick()
    r.clock.edit { $0 += AutoUpdate.quietCap + 60 }
    u.tick()
    u.tick()
    return try note(r)
  }

  @Test func anAppThatIsNotHealthyEndsWithItsReasonInCatchupJson() throws {
    let r = try Rig()
    let note = try Self.waitedNote(r, why: [], hooks: { $0.healthy = { false } })
    let token = UpdateWaitReason.appNotHealthy.logToken
    #expect(note?.hasPrefix("tries:1 busy: " + token) == true, "\(String(describing: note))")
    #expect(r.audit().contains("gave_up_waiting for=catchup") && r.audit().contains("why=" + token), "\(r.audit())")
  }

  @Test func aMainThatCouldNotRestartAndAnOwnerWhoWroteAreNamedToo() throws {
    let r = try Rig()
    let note = try Self.waitedNote(r, why: [], hooks: { $0.mainCanRestart = { false } })
    #expect(note?.hasPrefix("tries:1 busy: " + UpdateWaitReason.mainWouldNotRestart.logToken) == true, "\(String(describing: note))")
    let w = try Rig()
    let counter = AutoUpdaterTests.Box(0)
    let wrote = try Self.waitedNote(
      w, why: [],
      hooks: { h in
        h.ownerActivity = { [counter] in
          counter.edit { $0 += 1 }
          return "m\(counter.get())"
        }
      })
    #expect(wrote?.hasPrefix("tries:1 busy: " + UpdateWaitReason.ownerWrote.logToken) == true, "\(String(describing: wrote))")
  }

  @Test func theLooksOwnTokensAreInTheNoteAndAThirdTryKeepsGaveUpBusyAsAPrefix() throws {
    let r = try Rig()
    let first = try Self.waitedNote(r, why: ["main has a draft", "thread trip busy"])
    #expect(first?.hasPrefix("tries:1 busy: main has a draft; thread trip busy ") == true, "\(String(describing: first))")
    _ = try Self.waitedNote(r, why: ["main has a draft"])
    let third = try Self.waitedNote(r, why: ["thread trip busy"])
    #expect(third?.hasPrefix("gave_up:busy: thread trip busy ") == true, "\(String(describing: third))")
    #expect(third?.hasSuffix(" v1.5.0") == true, "the version stamp stays last: \(String(describing: third))")
    // every reader still sees the cap: the pair is open to the back-off offer, and a fourth launch does not count again
    let again = Self.busyLaunch(r, commit: r.b)
    #expect(again.status == .finishUpdate(version: "1.5.0"), "\(again.status)")
  }

  @Test func theNoteHoldsNoPaneTextAndIsCapped() throws {
    let r = try Rig()
    let hostile = "background work: rm -rf / --secret-from-the-pane"
    let long = (0..<30).map { "thread t\($0) busy" }
    let note = try Self.waitedNote(r, why: [hostile, "main drafting a long reply for the owner"] + long)
    let text = note ?? ""
    #expect(!text.contains("rm -rf") && !text.contains("secret") && !text.contains("drafting"), "\(text)")
    let reasons = text.dropFirst("tries:1 busy: ".count).components(separatedBy: " 20").first ?? ""
    #expect(reasons.count <= 120, "\(reasons.count): \(text)")
    #expect(text.hasPrefix("tries:1 busy: "))
  }

  @Test func theWaitIsLoggedAboutOnceAMinuteWithItsReasons() throws {
    let r = try Rig()
    r.busy.set(["thread trip busy"])
    let u = Self.launch(r, commit: r.b)
    for _ in 0..<10 {  // ten looks, 15 s apart: 2.5 minutes
      u.tick()
      r.clock.edit { $0 += 15 }
    }
    let lines = r.audit().components(separatedBy: "\n").filter { $0.contains("catchup_waiting why=") }
    #expect(lines.count >= 2 && lines.count <= 4, "about one a minute, not one a look: \(lines)")
    #expect(lines.allSatisfy { $0.contains("why=thread trip busy") }, "\(lines)")
  }

  @Test func theAuditsWhyValuesAreCappedLikeTheNote() throws {
    let r = try Rig()
    let long = (0..<30).map { "thread t\($0) busy" }
    _ = try Self.waitedNote(r, why: ["background work: rm -rf / --secret-from-the-pane"] + long)
    let lines = r.audit().components(separatedBy: "\n").filter { $0.contains("catchup_waiting why=") || $0.contains("gave_up_waiting for=catchup") }
    #expect(lines.count >= 2, "both events: \(lines)")
    for line in lines {
      let why = line.components(separatedBy: "why=").last ?? ""
      #expect(why.count <= AutoUpdater.catchupNoteReasonMax && why.hasSuffix("..."), "\(why.count): \(line)")
      #expect(!line.contains("rm -rf") && !line.contains("secret"), "\(line)")
    }
  }

  @Test func onlyTheCatchupsLookLetsAStaleHoldFallThrough() {
    let asked = AutoUpdaterTests.Box<[Double?]>([])
    let looks = AutoUpdater.Hooks.looks { stale in
      asked.edit { $0.append(stale) }
      return []
    }
    _ = looks.look()
    #expect(asked.get() == [nil], "the ordinary update's look never falls through: \(asked.get())")
    _ = looks.catchup()
    #expect(asked.get() == [nil, AutoUpdate.catchupStaleHold], "the catch-up's look does: \(asked.get())")
  }
}
