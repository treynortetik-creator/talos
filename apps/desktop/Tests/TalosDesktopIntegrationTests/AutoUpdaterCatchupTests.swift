import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// #1458: an app put in place by hand (a zip) is newer than the agent's checkout. At launch the updater's own prepare moves the checkout to the
/// app's commit and Main restarts onto it; only forward, once per (app commit, checkout head) pair.
@Suite("Auto update: catching the checkout up at launch")
struct AutoUpdaterCatchupTests {
  typealias Rig = AutoUpdaterTests.Rig

  /// An updater of the app at `version`, built from `commit`. `proves`: what the new app's proof of the restart says.
  static func launch(
    _ r: Rig, version: String = "1.5.0", commit: String?, proves: Bool = true,
    hooks: (@Sendable (inout AutoUpdater.Hooks) -> Void)? = nil
  ) -> AutoUpdater {
    r.updater(
      version: version, healthy: proves, options: {
        $0.bundledCommit = commit
        $0.healthWait = 600  // the proof's time; the rig's 2 s is for the swap's own tests
      },
      hooks: { h in
        h.restartHelperOnto = { _ in .started }
        h.helperStartedAfter = { _ in true }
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

  /// A sibling of the release commit that was never published.
  static func sibling(_ r: Rig) -> String {
    let src = r.root + "/src"
    r.git(["-C", src, "checkout", "-q", "-b", "sibx", r.a])
    try? r.write(src + "/sibling.txt", "unpublished")
    r.git(["-C", src, "add", "-A"]); r.git(["-C", src, "commit", "-qm", "sibling"])
    let s = r.git(["-C", src, "rev-parse", "HEAD"])
    // the checkout gets the commit by a transfer from the source repo, not from the public one
    r.git(["fetch", "-q", src, "sibx"], in: r.checkout)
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
    #expect(r.healthAsked.get().first?.0 == r.b, "the same proof the updater asks of a new app")
    #expect(r.posts.get() == [AutoUpdate.updatedLine("1.5.0", restarted: true)])
    #expect(r.spawns.get().isEmpty, "no app swap: the app is already the new one")
  }

  // (d)
  @Test func aFolderTheUpdaterDoesNotManageOrACodeFolderWithChangesIsLeftAlone() throws {
    let r = try Rig()
    Self.drive(r, Self.launch(r, commit: r.b, hooks: { $0.checkout = { nil } }))
    Self.nothingHappened(r, head: r.a, "no managed checkout")
    try r.write(r.checkout + "/apps/desktop/scripts/install.sh", "#!/bin/bash\necho mine\n", mode: 0o755)  // an owner's edit
    Self.drive(r, Self.launch(r, commit: r.b))
    #expect(r.head() == r.a && r.restartsOnto.get().isEmpty && r.spawns.get().isEmpty, "a dev folder with changes of its own")
    #expect(r.posts.get().count == 1 && r.posts.get()[0].contains("own files on this Mac were changed"), "the owner can fix it, so it is said: \(r.posts.get())")
    Self.drive(r, Self.launch(r, commit: r.b))
    #expect(r.posts.get().count == 1, "once")
  }

  // security: nothing the checkout says is believed, and no ref is written for the check
  @Test func aTagOrRefOnlyInTheCheckoutIsNotBelieved() throws {
    let r = try Rig()
    let s = Self.sibling(r)
    Self.checkout(r, on: s)
    r.git(["tag", "mac-v0.1.21", s], in: r.checkout)  // the folder is writable: its own tags prove nothing
    r.git(["update-ref", "refs/talos-release-check/mac-v0.0.1", s], in: r.checkout)
    r.git(["update-ref", "refs/talos-release-check/mac-v9.9.9", s], in: r.checkout)
    Self.drive(r, Self.launch(r, version: "0.1.26", commit: r.b))
    Self.nothingHappened(r, head: s)
    #expect(r.git(["for-each-ref", "refs/talos-release-check"], in: r.checkout).contains(s), "the planted refs are left as they were, and none was written")
  }

  @Test func aRestartThatIsNeverProvedPutsTheCheckoutBackAndRestartsOnTheOldCode() throws {
    let r = try Rig()
    let u = Self.launch(r, commit: r.b, proves: false)
    Self.drive(r, u, max: 30)
    #expect(r.head() == r.a)
    #expect(r.restartsOnto.get() == [r.b, r.a], "onto the release, then back")
    #expect(r.posts.get().count == 1)
  }

  // R1-2: a redirect written into the checkout's config after the preflight changes nothing
  @Test func anInsteadOfInTheCheckoutConfigDoesNotChangeWhoseTagsAreBelieved() throws {
    let r = try Rig()
    let u = Self.sibling(r)  // the checkout's own commit: no release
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
    (r.healthyNow.set(false), r.mainCanRestart.set(false))  // the agent does not start: the press goes on all the same
    let u = Self.launch(r, commit: r.b, hooks: { $0.relayBuild = { "unknown" } })
    Self.drive(r, u)
    #expect(r.head() == r.a && r.restartsOnto.get().isEmpty && r.spawns.get().isEmpty, "nothing applied")
    #expect(u.status == .finishUpdate(version: "1.5.0"))
    #expect(r.posts.get() == [AutoUpdate.finishUpdateLine("1.5.0")], "one notice")
    Self.drive(r, Self.launch(r, commit: r.b))  // the next launch offers again in the window, but does not say it again
    #expect(r.posts.get().count == 1)
    r.busy.set([UpdateWaitReason.setupInUse.logToken])
    u.finishCatchup()
    u.tick()
    #expect(u.status == .finishWaiting(version: "1.5.0", why: r.busy.get()) && r.head() == r.a, "it only waits, and says so: \(u.status)")
    r.busy.set([])
    Self.drive(r, u)
    #expect(r.head() == r.b && r.restartsOnto.get() == [r.b], "the press ran the same catch-up")
    #expect(u.status == .done(version: "1.5.0"))
    #expect(r.posts.get().last == AutoUpdate.updatedLine("1.5.0", restarted: true))
  }

  // R1-4: a run cut off by a quit or a crash
  static func pendingPath(_ r: Rig) -> String { r.home + "/" + AutoUpdate.folder + "/catchup-pending.json" }

  /// The record a cut-off run leaves: written before the checkout moves.
  static func writePending(_ r: Rig, commit: String, old: String, ref: String = "main") throws {
    try FileManager.default.createDirectory(atPath: r.home + "/" + AutoUpdate.folder, withIntermediateDirectories: true)
    let o = ["commit": commit, "old_head": old, "ref": ref, "key": commit + "|" + old, "mode": "cli", "at": ISOTime.string(Date().timeIntervalSince1970 - 5)]
    try JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]).write(to: URL(fileURLWithPath: pendingPath(r)))
  }

  @Test func aRunCutOffInTheMiddleOfTheMoveIsPutBackAndThenFinished() throws {
    let r = try Rig()
    r.git(["fetch", "-q", "--tags", "origin"], in: r.checkout)
    r.git(["checkout", "-q", r.b, "--", "."], in: r.checkout)  // git cut off: the app's files, HEAD still on the old commit
    try Self.writePending(r, commit: r.b, old: r.a)
    Self.drive(r, Self.launch(r, commit: r.b))
    #expect(r.head() == r.b && r.git(["status", "--porcelain"], in: r.checkout).isEmpty, "\(r.audit())")
    #expect(r.posts.get() == [AutoUpdate.updatedLine("1.5.0", restarted: true)] && !FileManager.default.fileExists(atPath: Self.pendingPath(r)))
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
  }
}
