import CryptoKit
import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The updater on a code folder that is an unpacked download (AutoUpdaterArchive.swift), end to end with the REAL apply script: a
/// folder as a first setup without git leaves it, a file:// feed and source tarball, stand-ins for the app's install.sh, pnpm, open and
/// osascript. git and python3 are stand-ins that write down every call and fail: none may happen.
@Suite("Auto update: a code folder without git", .serialized)
struct AutoUpdaterArchiveTests {
  typealias Rig = AutoUpdaterTests.Rig
  static let old = String(repeating: "a", count: 40)
  static let new = String(repeating: "b", count: 40)

  final class Download {
    let r: Rig
    let dl: String
    let releases: String
    let recordFile: String
    let gitLog: String
    var sourceSHA = ""

    init() throws {
      r = try Rig()
      dl = r.root + "/talos"
      releases = r.root + "/releases"
      recordFile = r.root + "/record/checkout"
      gitLog = r.root + "/git.log"
      r.b = AutoUpdaterArchiveTests.new
      for name in ["git", "python3"] {
        try r.write(r.stub + "/" + name, "#!/bin/bash\necho \"\(name) $*\" >> \"\(gitLog)\"\nexit 1\n", mode: 0o755)
      }
      // first setup without git: the release's tarball unpacked, closed to others, marked with the commit, and recorded
      let first = try tarball(version: "1.4.0")
      try FileManager.default.createDirectory(atPath: dl, withIntermediateDirectories: true)
      try sh("/usr/bin/tar -xzf '\(first)' -C '\(dl)' --strip-components 1 && /bin/chmod -R go-w '\(dl)'")
      try r.write(dl + "/.talos-commit", AutoUpdaterArchiveTests.old + "\n")
      try FileManager.default.createDirectory(atPath: r.root + "/record", withIntermediateDirectories: true)
      try r.write(recordFile, dl + "\n", mode: 0o600)
      try plist(r.dest + "/Talos.app", version: "1.4.0")
      let next = try tarball(version: "1.5.0")
      sourceSHA = SHA256.hash(data: try Data(contentsOf: URL(fileURLWithPath: next))).map { String(format: "%02x", $0) }.joined()
    }

    func sh(_ command: String) throws {
      let out = ProcessRunner.run(["/bin/bash", "-c", command], env: ["PATH": "/usr/bin:/bin"], timeout: 60 * waitScale)
      try #require(out.ok, "\(out.err)")
    }

    func plist(_ app: String, version: String) throws {
      try FileManager.default.createDirectory(atPath: app + "/Contents", withIntermediateDirectories: true)
      try r.write(app + "/Contents/Info.plist", AutoUpdaterArchiveTests.plistText(["CFBundleShortVersionString": version]))
    }

    /// `talos-source-mac-v<version>.tar.gz` in the releases folder, with a top folder, as release-app.sh makes it. Its install.sh is
    /// the one the swap runs: it "installs" by writing the app's version.
    func tarball(version: String) throws -> String {
      let src = r.root + "/src-" + version + "/talos-" + version
      for d in ["apps/desktop/scripts", "apps/bridge/src", "plugins/talos-app-mod"] {
        try FileManager.default.createDirectory(atPath: src + "/" + d, withIntermediateDirectories: true)
      }
      let info = r.dest + "/Talos.app/Contents/Info.plist"
      let set = { (v: String) in "/usr/libexec/PlistBuddy -c 'Set :CFBundleShortVersionString \(v)' '\(info)'" }
      try r.write(
        src + "/apps/desktop/scripts/install.sh",
        "#!/bin/bash\necho \"install \(version) $1\" >> '\(r.stubLog)'\nif [ \"$1\" = --rollback ]; then \(set("1.4.0")); exit 0; fi\n\(set(version))\n",
        mode: 0o755)
      for f in ["install.sh", "apps/bridge/src/cli.ts", "plugins/talos-app-mod/mod", "package.json", "pnpm-lock.yaml"] {
        try r.write(src + "/" + f, "\(version)\n", mode: f == "install.sh" ? 0o755 : 0o644)
      }
      let dir = releases + "/mac-v" + version
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      let out = dir + "/talos-source-mac-v" + version + ".tar.gz"
      try sh("cd '\(r.root)/src-\(version)' && /usr/bin/tar -czf '\(out)' talos-\(version)")
      return out
    }

    /// The app's own install.sh as the updater calls it: the check of the zip, and the checked app's Info.plist.
    func installScript(commit: String, sourceSHA: String) throws -> String {
      let path = r.root + "/app-install.sh"
      let text = AutoUpdaterArchiveTests.plistText([
        "CFBundleShortVersionString": "1.5.0", "TalosSourceCommit": commit, "TalosSourceSHA256": sourceSHA,
      ])
      try r.write(r.root + "/app-info.plist", text)
      try r.write(
        path,
        "#!/bin/bash\nwhile [ $# -gt 0 ]; do [ \"$1\" = --print-info ] && /bin/cp '\(r.root)/app-info.plist' \"$2\"; shift; done\nexit 0\n",
        mode: 0o755)
      return path
    }

    func updater(version: String = "1.4.0", healthy: Bool = false, realSwap: Bool = false, commit: String? = nil, sha: String? = nil,
      looks: Double? = nil
    ) throws -> AutoUpdater
    {
      let script = try installScript(commit: commit ?? AutoUpdaterArchiveTests.new, sourceSHA: sha ?? sourceSHA)
      let (dl, recordFile, releases, home, gitStub) = (dl, recordFile, releases, r.home, r.stub + "/git")
      return r.updater(
        version: version, healthy: healthy, realSwap: realSwap,
        options: {
          $0.installScript = script
          $0.sourceBase = URL(fileURLWithPath: releases).absoluteString
          $0.gitPath = gitStub
          $0.minFreeForSource = 0
          if let looks {  // the quick looks (AutoUpdaterLooks.swift); the swap then waits longer than a test takes to start the new app
            ($0.finalLookEvery, $0.settleLookEvery, $0.healthySteadyFor, $0.healthWait) = (looks, looks, 0, 60)
          }
        },
        // the app's own rule for the clone it may move: the recorded one, whose path was accepted (no git is asked anything)
        hooks: {
          $0.checkout = {
            AgentFolderSetup.updaterCheckout(stamped: nil, record: (dl, recordFile), accepted: dl, unsafe: [home])
          }
        })
    }

    var gitCalls: String { (try? String(contentsOfFile: gitLog, encoding: .utf8)) ?? "" }
    var appVersion: String? { NSDictionary(contentsOfFile: r.dest + "/Talos.app/Contents/Info.plist")?["CFBundleShortVersionString"] as? String }
    func exists(_ p: String) -> Bool { FileManager.default.fileExists(atPath: p) }
    func read(_ p: String) -> String? { try? String(contentsOfFile: p, encoding: .utf8) }

    /// Everything as before: the first setup's folder and app, nothing left beside them.
    func untouched(sourceLocation: SourceLocation = #_sourceLocation) {
      #expect(AgentFolderSetup.downloadCommit(dl) == AutoUpdaterArchiveTests.old, sourceLocation: sourceLocation)
      #expect(read(dl + "/package.json") == "1.4.0\n", sourceLocation: sourceLocation)
      #expect(appVersion == "1.4.0", sourceLocation: sourceLocation)
      #expect(!exists(dl + ".next") && !exists(dl + ".previous"), sourceLocation: sourceLocation)
    }
  }

  static func plistText(_ o: [String: String]) -> String {
    String(decoding: (try? PropertyListSerialization.data(fromPropertyList: o, format: .xml, options: 0)) ?? Data(), as: UTF8.self)
  }

  @Test func firstSetupWithoutGitUpdatesAndIsHealthyWithoutGitOrPython() throws {
    let d = try Download()
    try d.r.publish()
    try d.r.write(d.dl + "/.env", "MINE=1\n")  // ignored by the repo: the git route leaves it in place, so does this one
    #expect(CodeFileList.write(of: d.dl, commit: Self.old, into: d.r.home + "/auto-update/code-files"))  // as first setup does
    let u = try d.updater(realSwap: true)
    d.r.driveToSwap(u)
    try #require(!d.r.spawns.get().isEmpty, "\(d.r.audit())")
    let app = try d.updater(version: "1.5.0", healthy: true, realSwap: true)
    _ = waitUntil(timeout: 30, poll: 0.2) {
      app.tick()
      return !d.r.swapRunning
    }
    app.tick()
    #expect(d.appVersion == "1.5.0", "\(d.r.audit()) \(d.r.log())")
    #expect(AgentFolderSetup.downloadCommit(d.dl) == Self.new)
    #expect(d.read(d.dl + "/package.json") == "1.5.0\n")
    #expect(d.read(d.dl + "/.env") == "MINE=1\n")
    #expect(!d.exists(d.dl + ".previous") && !d.exists(d.dl + ".next"), "cleaned up once healthy")
    let beside = try FileManager.default.contentsOfDirectory(atPath: d.r.root)
    #expect(!beside.contains { $0.hasPrefix("talos.") }, "with first setup's list the old folder is not kept: \(beside)")
    #expect(d.r.posts.get().contains { $0.contains("updated to 1.5.0") || $0.contains("Updated to 1.5.0") }, "\(d.r.posts.get())")
    #expect(d.gitCalls == "", "git or python3 ran")
    // and the app still takes the folder as its own at the next start
    #expect(AgentFolderSetup.cloneCommit(d.dl) == Self.new)
  }

  /// The slow timer is an hour away here: an Update now swaps right after its prepare, and the new app settles without it.
  @Test func anUpdateNowWithoutGitDoesNotWaitForTheSlowTimer() throws {
    let d = try Download()
    try d.r.publish()
    let u = try d.updater(realSwap: true, looks: 0.05)
    defer { u.stop() }
    u.tick()
    u.updateNow()
    try #require(waitUntil(timeout: 30, poll: 0.05) { !d.r.spawns.get().isEmpty }, "\(u.status) \(d.r.audit())")
    let app = try d.updater(version: "1.5.0", healthy: true, realSwap: true, looks: 0.05)
    defer { app.stop() }
    app.queue.sync { app.startSettleLooks(after: 0.05) }
    #expect(waitUntil(timeout: 30, poll: 0.1) { app.status == .done(version: "1.5.0") }, "\(app.status) \(d.r.audit()) \(d.r.log())")
    #expect(waitUntil(timeout: 30, poll: 0.1) { !d.r.swapRunning && !d.exists(d.dl + ".previous") })
    #expect(AgentFolderSetup.downloadCommit(d.dl) == Self.new && d.gitCalls == "")
  }

  @Test func anUnhealthyNewAppPutsTheAppAndTheFolderBack() throws {
    let d = try Download()
    try d.r.publish()
    let u = try d.updater()
    d.r.driveToSwap(u)  // the swap runs inside the spawn; nobody reports healthy
    try #require(!d.r.spawns.get().isEmpty, "\(d.r.audit())")
    u.tick()
    d.untouched()
    #expect(d.r.log().contains("install 1.5.0 --from-release") && d.r.log().contains("install 1.5.0 --rollback"), "\(d.r.log())")
    #expect(d.r.posts.get().contains { $0.contains("went back to 1.4.0") }, "\(d.r.posts.get())")
    #expect(d.gitCalls == "")
  }

  /// The one value the tarball is held to is the one the checked app carries.
  @Test func aTarballOrCommitTheSignedAppDoesNotNameIsRefused() throws {
    for (commit, sha, why) in [(Self.new, String(repeating: "0", count: 64), "sha256"), (Self.old, nil, "commit")] {
      let d = try Download()
      try d.r.publish()
      let u = try d.updater(commit: commit, sha: sha)
      d.r.driveToSwap(u)
      #expect(d.r.spawns.get().isEmpty)
      #expect(d.r.audit().contains("refused version=1.5.0 why=\(why)"), "\(d.r.audit())")
      #expect(!d.r.log().contains("pnpm"), "nothing was unpacked")
      #expect(!d.r.audit().contains("apply_refused"), "refused at the check, before any quiet wait or unpacking")
      #expect(!d.exists(d.r.home + "/auto-update/1.5.0"), "the download is gone")
      d.untouched()
    }
  }

  @Test func aFolderWithChangesOfItsOwnIsLeftAlone() throws {
    let d = try Download()
    try d.r.publish()
    // the list comes with the first update; a folder that has one is refused when a released file was edited
    let lists = d.r.home + "/auto-update/code-files"
    try FileManager.default.createDirectory(atPath: lists, withIntermediateDirectories: true)
    try d.sh("cd '\(d.dl)' && /usr/bin/find . -type f ! -name .talos-commit -exec /usr/bin/shasum -a 256 {} + | /usr/bin/sed -E 's/  \\.\\// /' > '\(lists)/\(Self.old)'")
    try d.r.write(d.dl + "/package.json", "mine\n")
    let u = try d.updater()
    d.r.driveToSwap(u)
    #expect(d.r.spawns.get().isEmpty)
    #expect(d.r.audit().contains("refused version=1.5.0 why=dirty"), "\(d.r.audit())")
    #expect(d.read(d.dl + "/package.json") == "mine\n")
    #expect(d.appVersion == "1.4.0")
  }

  /// Power lost between the swap's two renames: no folder at all. The old app's next look puts it back, and so does another version
  /// that was installed by hand while the update waited for a repair.
  @Test(arguments: ["1.4.0", "1.6.0"]) func aFolderCutBetweenTheTwoRenamesIsBackAtTheNextStart(version: String) throws {
    let d = try Download()
    try d.r.publish()
    let cut = try d.updater()
    // the swap dies before it can do anything: the spawn hands out a pid and runs nothing
    let u = d.r.updater(
      options: { [o = cut.options] in $0 = o },
      hooks: { [h = cut.hooks, spawns = d.r.spawns] in
        $0.checkout = h.checkout
        $0.spawn = { argv, _, _ in
          spawns.edit { $0.append(argv) }
          return 999_999
        }
      })
    d.r.driveToSwap(u)
    try #require(!d.r.spawns.get().isEmpty, "\(d.r.audit())")
    var st = stat()
    try #require(lstat(d.dl, &st) == 0)
    try d.r.write(d.r.home + "/auto-update/previous-folder", "\(st.st_ino) drop\n")  // what the swap writes before its first rename
    try FileManager.default.moveItem(atPath: d.dl, toPath: d.dl + ".previous")
    let next = try d.updater(version: version)
    if version == "1.6.0" {
      var p = try #require(next.readPending())
      p.repair = true
      #expect(next.writePending(p))
    }
    next.tick()
    #expect(d.exists(d.dl + "/package.json"), "\(d.r.audit())")
    d.untouched()
  }

  /// 1.5.0 was put in place by hand: the window says the agent's code is old, a quiet moment brings it up, and with no proof it goes back.
  @Test(arguments: [true, false]) func aVersionInstalledByHandBringsTheAgentsCodeAlongOrPutsItBack(proves: Bool) throws {
    let d = try Download()
    try d.r.publish()
    try d.r.write(d.dl + "/package.json", "{\"version\":\"1.4.0\"}")
    try d.r.write(d.dl + "/.env", "MINE=1\n")
    d.r.busy.set(["main busy"])
    let base = try d.updater(version: "1.5.0", healthy: proves)
    var o = base.options
    (o.bundledCommit, o.bundledSourceSHA256) = (Self.new, d.sourceSHA)
    let u = AutoUpdater(options: o, hooks: base.hooks)
    u.tick()
    #expect(u.status == .finishUpdate(version: "1.5.0") && u.probe() == .agentBehind("1.5.0"), "\(u.status) \(d.r.audit())")
    #expect(AgentFolderSetup.downloadCommit(d.dl) == Self.old, "nothing moves while the agent works")
    d.r.busy.set([])
    AutoUpdaterCatchupTests.drive(d.r, u, max: 6)
    #expect(AgentFolderSetup.downloadCommit(d.dl) == (proves ? Self.new : Self.old), "\(d.r.audit())")
    #expect(d.r.restartsOnto.get() == (proves ? [Self.new] : [Self.new, Self.old]), "\(d.r.audit())")
    #expect(d.read(d.dl + "/.env") == "MINE=1\n" && !d.exists(d.dl + ".previous") && !d.exists(d.dl + ".next"))
    #expect(u.probe() == (proves ? .upToDate("1.5.0") : .agentBehind("1.5.0")))
    #expect(d.r.spawns.get().isEmpty && d.r.log().contains("pnpm install") && !d.r.log().contains("install 1.5.0"), "the app is left alone")
  }

  /// The kit step's python on a Mac without Apple's tools is named by these two; the launch environment names the python alone.
  @Test func theArchiveModesNameTheTalosHomeBesideTheAppsPython() throws {
    let r = try Rig()
    let python = "/home/alex/.config/talos/app/python/bin/python3.12"
    for set in [python, nil] {
      let env = r.updater(hooks: { $0.env = { ["PATH": "/usr/bin"] }; $0.appPython = { set } }).archiveEnv()
      #expect(env["TALOS_PYTHON"] == set && env["TALOS_APP_HOME"] == set.map { _ in r.home })
    }
  }

  /// The same bytes as the script's own `list_files`, accented names, links and node_modules included.
  @Test func theListFirstSetupWritesIsTheOneTheScriptWouldWrite() throws {
    let r = try Rig()
    let tree = r.root + "/tree"
    try FileManager.default.createDirectory(atPath: tree + "/kit/node_modules/p", withIntermediateDirectories: true)
    for (name, text) in [("a b.txt", "1"), ("kit/Caf\u{e9}.md", "2"), ("kit/.hidden", "3"), ("kit/node_modules/p/i.js", "4")] {
      try r.write(tree + "/" + name, text)
    }
    try FileManager.default.createSymbolicLink(atPath: tree + "/link", withDestinationPath: "a b.txt")
    #expect(CodeFileList.write(of: tree, commit: Self.old, into: r.root + "/lists"))
    let script = AutoUpdaterTests.repo() + "/apps/desktop/scripts/auto-update-apply-archive.sh"
    let out = ProcessRunner.run(
      [
        "/bin/bash", "-c",
        "set_sha256() { SHA256=(/usr/bin/shasum -a 256); }; FIND=/usr/bin/find SED=/usr/bin/sed SORT=/usr/bin/sort; eval \"$(/usr/bin/sed -n '/^list_files() ($/,/^)$/p' \"$1\")\"; list_files \"$2\"",
        "sh", script, tree,
      ], env: ["PATH": "/usr/bin:/bin"], timeout: 60 * waitScale)
    let mine = try String(contentsOfFile: r.root + "/lists/" + Self.old, encoding: .utf8)
    #expect(out.ok && out.out.split(separator: "\n").count == 4, "\(out.out) \(out.err)")
    #expect(Set(mine.utf8.split(separator: 10).map { Array($0) }) == Set(out.out.utf8.split(separator: 10).map { Array($0) }), "\(mine)\n\(out.out)")
  }

  @Test func aGitCheckoutNeverTakesTheArchiveRoute() throws {
    let r = try Rig()
    try r.write(r.checkout + "/.talos-commit", r.a + "\n")
    #expect(AutoUpdater.route(for: r.checkout) == .clone)
    #expect(!AutoUpdate.isDownloadedCopy(r.checkout))
  }
}
