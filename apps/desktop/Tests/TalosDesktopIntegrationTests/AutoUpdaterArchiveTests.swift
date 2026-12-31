import CryptoKit
import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The updater on a code folder that is an unpacked download (AutoUpdaterArchive.swift), end to end with the REAL apply script: a
/// folder provisioned with git available, a file:// feed and source tarball, stand-ins for the app's install.sh, pnpm, open and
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

    init(listed: Bool = false) throws {
      r = try Rig()
      dl = r.root + "/talos"
      releases = r.root + "/releases"
      recordFile = r.root + "/record/checkout"
      gitLog = r.root + "/git.log"
      r.b = AutoUpdaterArchiveTests.new
      for name in ["git", "python3"] {
        try r.write(r.stub + "/" + name, "#!/bin/bash\necho \"\(name) $*\" >> \"\(gitLog)\"\nexit 1\n", mode: 0o755)
      }
      let first = try tarball(version: "1.4.0")
      var c = CloneProvisioner.Config(
        version: "1.4.0", destination: dl, recordFile: recordFile, git: r.stub + "/git", pnpm: "/usr/bin/true", env: r.env)
      c.allowedSchemes = ["https", "file"]
      c.sourceBase = TestTemp.fileURL(releases)
      c.expectedCommit = AutoUpdaterArchiveTests.old
      c.expectedSourceSHA256 = AutoUpdater.sha256(first)
      if listed { c.fileLists = r.home + "/auto-update/code-files" }
      try #require(CloneProvisioner(c).run() == .ok(clone: dl))
      #expect(!exists(dl + "/.git") && read(dl + "/.talos-commit") == AutoUpdaterArchiveTests.old + "\n")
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
      try r.write(src + "/install.sh", "#!/bin/bash\nexit 0\n", mode: 0o755)
      for f in ["apps/bridge/src/cli.ts", "plugins/talos-app-mod/mod", "package.json", "pnpm-lock.yaml"] {
        try r.write(src + "/" + f, "\(version)\n")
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

    func updater(version: String = "1.4.0", healthy: Bool = false, realSwap: Bool = false, commit: String? = nil, sha: String? = nil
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

  @Test(arguments: ["same", "changed", "partial", "200"]) func retryZIP(after failure: String) throws {
    let d = try Download()
    try d.r.publish()
    var u = try d.updater()
    try FileManager.default.moveItem(atPath: d.releases, toPath: d.releases + ".offline")
    u.tick()
    try #require(d.r.audit().contains("download_failed version=1.5.0 what=source"))
    #expect(d.read(u.dir + "/retry.zip") == "zip")
    try FileManager.default.moveItem(atPath: d.releases + ".offline", toPath: d.releases)
    if failure == "changed" { try d.r.publish(zipBytes: Data("new".utf8)) }
    if failure == "partial" || failure == "200" { try d.r.write(u.dir + "/retry.zip", "z") }
    if failure == "200" {
      let reply = try CappedFetchTests.serveOnce(Data("HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nzip".utf8))
      var h = u.hooks
      h.download = { [get = h.download] url, path, max, t, progress in get(path.hasSuffix(".zip") ? reply : url, path, max, t, progress) }
      u = AutoUpdater(options: u.options, hooks: h)
    }
    d.r.clock.edit { $0 += AutoUpdater.retryDelay }
    u.tick()
    #expect(u.status == .ready(version: "1.5.0"))
    let zipDownloads = d.r.downloads.get() - 2
    #expect(zipDownloads == (failure == "same" ? 1 : 2))
  }

  /// The next release is built during the check, and the press names that tree. A newer release that came instead never gets the older one's.
  /// The apply script is a stand-in here: whether a named tree is still good is the script's own check (auto-update-apply-archive-cases.sh).
  @Test(arguments: [false, true]) func theTreeBuiltEarlyIsUsedForItsOwnReleaseOnly(newer: Bool) throws {
    let d = try Download(), next = d.dl + ".next", home = d.r.home
    let builds = AutoUpdaterTests.Box<[[String]]>([]), fails = AutoUpdaterTests.Box(false)
    let run: @Sendable ([String], [String: String], Double) -> RunResult = { argv, env, limit in
      guard argv.contains(where: { $0.hasSuffix("/auto-update-apply.sh") }) else { return ProcessRunner.run(argv, env: env, timeout: limit) }
      var said = #"{"v":1,"ok":true}"#
      if argv.contains("--prepare-archive") {
        builds.edit { $0.append(argv) }
        if fails.get() { return RunResult(status: 20, stdout: Data(), stderr: Data(), timedOut: false) }
        try? FileManager.default.createDirectory(atPath: next, withIntermediateDirectories: true)
        try? Self.noteNext(home, next)
        said = #"{"v":1,"ok":true,"tree_sha256":"tree\#(builds.get().count)","list_sha256":"list"}"#
      }
      try? Data(said.utf8).write(to: URL(fileURLWithPath: argv[argv.firstIndex(of: "--result")! + 1]))
      return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    try d.r.publish()
    let made = try d.updater()
    var h = made.hooks
    (h.run, h.runGroup) = (run, run)
    h.spawn = { [spawns = d.r.spawns] argv, _, _ in spawns.edit { $0.append(argv) }; return 999_999 }
    let u = AutoUpdater(options: made.options, hooks: h)
    u.tick()
    #expect(u.status == .ready(version: "1.5.0") && builds.get().count == 1 && builds.get()[0].starts(with: ["/usr/bin/nice"]), "\(d.r.audit())")
    if newer {
      d.r.on.set(false)
      u.tick()
      #expect(!d.exists(next), "it goes with its release")
      _ = try d.tarball(version: "1.6.0")
      let info = d.r.root + "/app-info.plist", sum = AutoUpdater.sha256(d.releases + "/mac-v1.6.0/talos-source-mac-v1.6.0.tar.gz")!
      try d.r.write(info, Self.plistText(["CFBundleShortVersionString": "1.6.0", "TalosSourceCommit": Self.new, "TalosSourceSHA256": sum]))
      try d.r.publish(version: "1.6.0")
      fails.set(true)  // the early build of the newer one fails: the press builds it, and says nothing before
      d.r.on.set(true)
      u.tick()
      #expect(u.status == .ready(version: "1.6.0") && d.r.posts.get().isEmpty, "\(d.r.audit())")
      fails.set(false)
    }
    d.r.driveToSwap(u)
    let press = try #require(builds.get().last), swap = try #require(d.r.spawns.get().first, "\(d.r.audit())")
    #expect(press[0] == "/bin/bash" && press.contains("tree1") == !newer && press.contains("--tree-sha256") == !newer)
    #expect(swap.contains("tree\(builds.get().count)") && swap.contains(newer ? "1.6.0" : "1.5.0") && swap.contains("--checked-sha256"))
  }

  /// What the script writes when it makes `.next`: the folder's inode.
  static func noteNext(_ home: String, _ next: String) throws {
    let made = try #require(try FileManager.default.attributesOfItem(atPath: next)[.systemFileNumber] as? Int)
    try FileManager.default.createDirectory(atPath: home + "/auto-update", withIntermediateDirectories: true)
    try Data("\(made)\n".utf8).write(to: URL(fileURLWithPath: home + "/auto-update/next-folder"))
  }

  /// A check removes what an earlier run of the app left, also half deleted (no stamp). Never somebody's own folder, nor one a script still fills.
  @Test(arguments: ["left", "own", "filling"]) func aCheckRemovesOnlyTheUpdatersOwnIdleNextFolder(_ kind: String) throws {
    let d = try Download(), next = d.dl + ".next"
    try d.r.publish(version: "1.4.0")
    try FileManager.default.createDirectory(atPath: next, withIntermediateDirectories: true)
    try d.r.write(next + (kind == "own" ? "/.talos-source.json" : "/half"), "{}")
    if kind != "own" { try Self.noteNext(d.r.home, next) }
    let script = Process()
    (script.executableURL, script.arguments) = (URL(fileURLWithPath: "/bin/bash"), ["-c", "read -r _", "auto-update-apply.sh"])
    let hold = Pipe()
    script.standardInput = hold
    if kind == "filling" {
      try script.run()
      try d.r.write(d.r.home + "/auto-update/apply.lock", "\(script.processIdentifier)\n")
    }
    defer { try? hold.fileHandleForWriting.close() }
    try d.updater().tick()
    #expect(d.exists(next) == (kind != "left"), "\(d.r.audit())")
  }

  @Test func firstSetupWithGitUpdatesFromTheArchiveWithoutGitOrPython() throws {
    let d = try Download(listed: true)
    try d.r.publish()
    try d.r.write(d.dl + "/.env", "MINE=1\n")  // ignored by the repo: the git route leaves it in place, so does this one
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

  @Test func anUnhealthyNewAppPutsTheAppAndTheFolderBack() throws {
    let d = try Download(listed: true)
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
    for (commit, sha) in [(Self.new, String(repeating: "0", count: 64)), (Self.old, nil)] {
      let d = try Download()
      try d.r.publish()
      let u = try d.updater(commit: commit, sha: sha)
      d.r.driveToSwap(u)
      #expect(d.r.spawns.get().isEmpty)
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
}
