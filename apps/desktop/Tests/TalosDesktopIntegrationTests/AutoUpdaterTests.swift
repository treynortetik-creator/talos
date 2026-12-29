import CryptoKit
import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The app's own updater, end to end on temp folders: a file:// feed signed with the committed TEST key, a local bare "public repo" with
/// the running commit and the release's commit, a clone of it as the bridge checkout, the REAL apply script (stub pnpm, osascript and
/// open on PATH) and, for the zip checks, the REAL install.sh --check-only. A fake awake clock; nothing reads a real Talos home.
@Suite("Auto update: the updater")
struct AutoUpdaterTests {
  static func repo() -> String {
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { url.deleteLastPathComponent() }
    return url.path
  }

  /// The committed test keys' private halves (PKCS8 PEM body: a 16-byte header and the 32-byte seed).
  static func testKey(_ which: String) throws -> [String: String] {
    let d = try Data(contentsOf: URL(fileURLWithPath: repo() + "/packages/protocol/fixtures/release-manifest/test-key.json"))
    let o = try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any])
    return try #require(o[which] as? [String: String])
  }

  /// The committed TEST P-256 keys (software), as the release signer would use the Enclave one.
  static func privateKey(_ which: String) throws -> P256.Signing.PrivateKey {
    let body = try #require(try testKey(which)["private_pkcs8_body"])
    return try P256.Signing.PrivateKey(pemRepresentation: "-----BEGIN " + "PRIVATE KEY-----\n" + body + "-----END PRIVATE KEY-----\n")
  }

  static func kid(_ which: String) throws -> String { try #require(try testKey(which)["kid"]) }

  /// The raw, low-S signature over the domain line and `json`.
  static func sign(_ json: Data, with which: String) throws -> String {
    let sig = try privateKey(which).signature(for: Data(ReleaseManifest.domain.utf8) + json)
    return ReleaseManifest.lowS(sig.rawRepresentation).base64EncodedString()
  }

  final class Box<T>: @unchecked Sendable {
    let lock = NSLock()
    var v: T
    init(_ v: T) { self.v = v }
    func get() -> T { lock.withLock { v } }
    func set(_ n: T) { lock.withLock { v = n } }
    func edit(_ f: (inout T) -> Void) { lock.withLock { f(&v) } }
  }

  /// Everything one test needs, in a temp folder of its own.
  final class Rig: @unchecked Sendable {
    let root: String
    let feed: String
    let home: String
    let checkout: String
    let dest: String
    let stub: String
    let stubLog: String
    private var isTemplate = false
    var a = ""
    var b = ""
    let posts = Box<[String]>([])
    let fetches = Box(0)
    let downloads = Box(0)
    let spawns = Box<[[String]]>([])
    /// Every child process the updater itself started (its run and spawn hooks), for tests that look for leftovers.
    let pids = Box<[Int32]>([])
    let on = Box(true)
    let busy = Box<[String]>([])
    let clock = Box(1000.0)
    let extraEnv = Box<[String: String]>([:])
    /// The owner's activity as status.json would say it; a change in the notice postpones.
    let owner = Box<String?>("2026-11-14T20:00:00Z")
    /// pid to kernel start time, for the swap's liveness (empty: every pid is gone).
    let starts = Box<[Int32: Double]>([:])
    let stopped = Box<[Int32]>([])
    /// Whether the app is healthy NOW (the check right before a swap).
    let healthyNow = Box(true)
    /// What the new app was asked about after the update (commit, since) and asked to restart Main onto.
    let healthAsked = Box<[(String, Double)]>([])
    let mainRestarts = Box<[String]>([])
    /// The live bridge's commit as status.json would say it (nil: unknown), what a restart of Main answers, and its calls.
    let bridgeCommit = Box<String?>(nil)
    let restartAnswer = Box<AutoUpdate.MainRestart>(.started)
    let restartsOnto = Box<[String]>([])
    let mainCanRestart = Box(true)
    /// #1872: setup has finished (the default); false is a Mac whose Main has never come up. Whether Main is up right now.
    let setupDone = Box(true)
    let mainUp = Box(false)
    /// Added to the wall clock (a long prepare, a day passing).
    let wallShift = Box(0.0)
    /// What the jitter draws (0 up to 1).
    let random = Box(0.5)

    /// A link folder with no space in its path that points at `stub`, made only when the rig's own path has a space (see `toolDirsCopy`).
    let linkDir = Box<String?>(nil)

    /// `spaced`: the rig's folder has a space in its name whatever TMPDIR is (the guard test for a TMPDIR or home folder with one).
    init(spaced: Bool = false) throws {
      root = try TestTemp.real(TestTemp.base) + "/talos-au-\(UUID().uuidString.prefix(8))" + (spaced ? " sp" : "")
      feed = root + "/feed"
      home = root + "/talos-home"
      checkout = root + "/co"
      dest = root + "/Applications"
      stub = root + "/stub"
      stubLog = root + "/stub.log"
      for d in [feed, home, dest + "/Talos.app", stub] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
      // (the prepare and restore run with a fixed environment, so this stub names its log outright instead of reading it from one)
      try write(stub + "/pnpm", "#!/bin/bash\necho \"pnpm $*\" >> \"\(stubLog)\"\nexit 0\n", mode: 0o755)
      try write(stub + "/osascript", "#!/bin/bash\necho \"osascript $*\" >> \"$STUBLOG\"\necho false\n", mode: 0o755)
      try write(stub + "/open", "#!/bin/bash\necho \"open $*\" >> \"$STUBLOG\"\n", mode: 0o755)
      try copyRepo()
    }

    /// The git world of `makeRepo`, made once per run; every rig gets its own copy, so a case starts no git of its own.
    private static let template: Result<(path: String, a: String, b: String), Error> = Result { () -> (path: String, a: String, b: String) in
      let t = try Rig(template: TestTemp.real(TestTemp.base) + "/talos-au-template-\(getpid())")
      atexit { try? FileManager.default.removeItem(atPath: (try? Rig.template.get().path) ?? "") }
      return (t.root, t.a, t.b)
    }

    /// The template itself: only the git world, kept until the run ends.
    private init(template: String) throws {
      root = template
      (feed, home, checkout, dest) = (template + "/feed", template + "/talos-home", template + "/co", template + "/Applications")
      (stub, stubLog, isTemplate) = (template + "/stub", template + "/stub.log", true)
      try makeRepo()
    }

    private func copyRepo() throws {
      let t = try Self.template.get()
      (a, b) = (t.a, t.b)
      for d in ["tmp", "userhome", "src", "origin.git", "co"] { try FileManager.default.copyItem(atPath: t.path + "/" + d, toPath: root + "/" + d) }
      let config = checkout + "/.git/config"  // the copy's `origin` is this rig's own
      try write(config, String(contentsOfFile: config, encoding: .utf8).replacingOccurrences(of: t.path, with: root))
    }

    deinit {
      if isTemplate { return }
      if let l = linkDir.get() {  // the link first (a link is removed, never followed), then its own folder
        try? FileManager.default.removeItem(atPath: l + "/s")
        try? FileManager.default.removeItem(atPath: l)
      }
      try? FileManager.default.removeItem(atPath: root)
    }

    func write(_ path: String, _ text: String, mode: Int = 0o644) throws {
      try Data(text.utf8).write(to: URL(fileURLWithPath: path))
      chmod(path, mode_t(mode))
    }

    var env: [String: String] {
      var e = [
        "PATH": stub + ":/usr/bin:/bin:/usr/sbin:/sbin", "HOME": root + "/userhome", "STUBLOG": stubLog,
        "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
        "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com", "TMPDIR": root + "/tmp",
      ]
      for (k, v) in extraEnv.get() { e[k] = v }
      return e
    }

    @discardableResult
    func git(_ args: [String], in dir: String? = nil) -> String {
      let r = ProcessRunner.run(["/usr/bin/git"] + (dir.map { ["-C", $0] } ?? []) + args, env: env, timeout: 30)
      return r.out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The public repo: A (the checkout's commit; its install.sh is never run) and B (the release; its stub answers --check-only with
    /// CHECK_RC and "installs" with INSTALL_RC: the check runs the RELEASE commit's install.sh). A real install.sh copy can stand in
    /// for B's with `realInstallSh`.
    func makeRepo(realInstallSh: Bool = false) throws {
      let src = root + "/src"
      let origin = root + "/origin.git"
      try FileManager.default.createDirectory(atPath: root + "/tmp", withIntermediateDirectories: true)
      try FileManager.default.createDirectory(atPath: root + "/userhome", withIntermediateDirectories: true)
      git(["init", "-q", "--template=", "--bare", origin])
      git(["init", "-q", "--template=", "-b", "main", src])
      try FileManager.default.createDirectory(atPath: src + "/apps/desktop/scripts", withIntermediateDirectories: true)
      let install = src + "/apps/desktop/scripts/install.sh"
      try write(install, "#!/bin/bash\necho \"install A $*\" >> \"$STUBLOG\"\nexit ${CHECK_RC:-0}\n", mode: 0o755)
      git(["-C", src, "add", "-A"]); git(["-C", src, "commit", "-qm", "A"])
      a = git(["-C", src, "rev-parse", "HEAD"])
      try? FileManager.default.removeItem(atPath: install)
      if realInstallSh {
        try FileManager.default.copyItem(atPath: AutoUpdaterTests.repo() + "/apps/desktop/scripts/install.sh", toPath: install)
      } else {
        try write(
          install,
          "#!/bin/bash\necho \"install B $*\" >> \"$STUBLOG\"\n[ \"$1\" = --rollback ] && exit ${ROLLBACK_RC:-0}\nfor a in \"$@\"; do [ \"$a\" = --check-only ] && exit ${CHECK_RC:-0}; done\nexit ${INSTALL_RC:-0}\n",
          mode: 0o755)
      }
      git(["-C", src, "add", "-A"]); git(["-C", src, "commit", "-qm", "B"])
      b = git(["-C", src, "rev-parse", "HEAD"])
      git(["-C", src, "push", "-q", origin, "\(a):refs/heads/main", "\(b):refs/tags/v1.5.0"])
      git(["-C", origin, "symbolic-ref", "HEAD", "refs/heads/main"])
      git(["clone", "-q", "--template=", origin, checkout])
    }

    /// The feed: the zip (`zipBytes`), and latest.json naming `sha` (default: the zip's own), signed by `key`.
    func publish(
      version: String = "1.5.0", zipBytes: Data = Data("zip".utf8), sha: String? = nil, key: String = "test", tamper: Bool = false,
      keys: [String: Any]? = nil
    ) throws {
      let name = "Talos-\(version)-universal.zip"
      try zipBytes.write(to: URL(fileURLWithPath: feed + "/" + name))
      let digest = SHA256.hash(data: zipBytes).map { String(format: "%02x", $0) }.joined()
      var m: [String: Any] = [
        "v": 1, "kid": try AutoUpdaterTests.kid(key), "version": version, "git_sha": b, "tag": "v" + version, "min_app_version": "1.0.0",
        "zip_url": "https://example.com/releases/download/v\(version)/\(name)", "zip_name": name, "zip_sha256": sha ?? digest,
        "size": zipBytes.count, "team_id": "ABCDE12345", "published_at": "2026-11-14T20:00:00Z",
      ]
      if let keys { m["keys"] = keys }
      var json = try JSONSerialization.data(withJSONObject: m, options: [.sortedKeys, .withoutEscapingSlashes])
      let sig = try AutoUpdaterTests.sign(json, with: key)
      if tamper { json = Data(String(decoding: json, as: UTF8.self).replacingOccurrences(of: "ABCDE12345", with: "ZZZZZ12345").utf8) }
      try json.write(to: URL(fileURLWithPath: feed + "/latest.json"))
      try Data((sig + "\n").utf8).write(to: URL(fileURLWithPath: feed + "/latest.json.sig"))
    }

    /// The folder to put first in the copy's `TOOL_DIRS`. The script's `tool()` splits that list on spaces, so a stub folder whose path
    /// has one is never found, and the script then falls back to the REAL /usr/bin/open and /usr/bin/osascript. So a stub path with a
    /// space is reached through a link folder under /private/tmp (made here, removed in deinit) whose own path has none.
    func spacelessStub() -> String {
      if !stub.contains(where: \.isWhitespace) { return stub }
      if let l = linkDir.get() { return l + "/s" }
      var tpl = Array("/private/tmp/talos-stub.XXXXXX".utf8CString)
      guard let made = mkdtemp(&tpl) else { Issue.record("could not make the link folder for the stub tools"); return stub }
      let l = String(cString: made)
      linkDir.set(l)
      try? FileManager.default.createSymbolicLink(atPath: l + "/s", withDestinationPath: stub)
      return l + "/s"
    }

    /// The real apply script with its ONE `TOOL_DIRS` line rewritten to try the stub folder first (the stand-ins for open and
    /// osascript live there). The script takes no folder from the environment, so this copy is the only way a test reaches the
    /// stubs; the shell test does the same (auto-update-apply-test.sh `tool_dirs_copy`). A stand-in that is not the one the script
    /// resolves FAILS the test (`fakesAreTheOnesResolved`), so a test never runs on the real open or osascript.
    func toolDirsCopy() -> String {
      let src = AutoUpdaterTests.repo() + "/apps/desktop/scripts/auto-update-apply.sh"
      let dst = root + "/auto-update-apply.sh"
      if FileManager.default.fileExists(atPath: dst) { return dst }  // one copy, checked once, for every updater of this rig
      guard let text = try? String(contentsOfFile: src, encoding: .utf8) else { return src }
      let line = #"TOOL_DIRS="/usr/bin /bin /usr/sbin /sbin""#
      precondition(text.contains(line), "the apply script's TOOL_DIRS line changed; update toolDirsCopy")
      let out = text.replacingOccurrences(of: line, with: "TOOL_DIRS=\"\(spacelessStub()) /usr/bin /bin /usr/sbin /sbin\"")
      try? out.write(toFile: dst, atomically: true, encoding: .utf8)
      try? FileManager.default.removeItem(atPath: root + "/auto-update-apply-archive.sh")
      try? FileManager.default.copyItem(
        atPath: AutoUpdaterTests.repo() + "/apps/desktop/scripts/auto-update-apply-archive.sh", toPath: root + "/auto-update-apply-archive.sh")
      fakesAreTheOnesResolved(in: out)
      return dst
    }

    /// Runs the copy's own TOOL_DIRS line and tool() in bash and records an issue unless open and osascript resolve to the stub
    /// folder's files (never /usr/bin's). Returns what each resolved to.
    @discardableResult
    func fakesAreTheOnesResolved(in script: String) -> [String] {
      let lines = script.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
      guard let dirs = lines.first(where: { $0.hasPrefix("TOOL_DIRS=") }), let fn = lines.first(where: { $0.hasPrefix("tool() {") }) else {
        Issue.record("the apply script has no TOOL_DIRS line or tool() function to check the fakes against")
        return []
      }
      let r = ProcessRunner.run(["/bin/bash", "-c", dirs + "\n" + fn + "\ntool open; echo; tool osascript; echo", "x"], env: ["PATH": "/usr/bin:/bin"], timeout: 20)
      let got = r.out.split(separator: "\n").map(String.init)
      let want = spacelessStub() + "/"
      for (name, path) in zip(["open", "osascript"], got) where !path.hasPrefix(want) {
        Issue.record("the stand-in \(name) is not the one the apply script would run: it resolves \(name) to \(path), not a file in \(want) (a space in the stub folder's path splits TOOL_DIRS, and the real tool would run)")
      }
      if got.count != 2 { Issue.record("could not resolve open and osascript through the copy's tool(): \(r.out) \(r.err)") }
      return got
    }

    /// An updater as the app makes one, with these hooks; `spawn` runs the real apply script to its end (as the detached one would).
    /// The swaps started for real (`realSwap`), kept so the test can wait for them.
    let procs = Box<[Process]>([])

    /// `realSwap`: the swap starts as a real process and returns at once (as the detached one does), and processes are looked up
    /// for real; otherwise the swap runs to its end inside the spawn. `healthy`: what this app says of its own health.
    func updater(
      version: String = "1.4.0", wallOffset: Double = 0, look: (@Sendable () -> [String])? = nil, healthy: Bool = false,
      realSwap: Bool = false, appPath: String? = nil, jitter: Double = 0, quietPoll: Double? = nil,
      options tweakOptions: (@Sendable (inout AutoUpdater.Options) -> Void)? = nil, hooks tweak: (@Sendable (inout AutoUpdater.Hooks) -> Void)? = nil
    ) -> AutoUpdater {
      var o = AutoUpdater.Options(
        talosHome: home, appPath: appPath ?? dest + "/Talos.app", appVersion: version, keys: ReleaseTrust.testKeys)
      o.allowLocalFeed = true
      o.repoURL = root + "/origin.git"  // the "public repo": the release's commit is fetched from this address, never from `origin`
      o.firstCheckAfter = 0
      o.checkJitter = jitter  // the jitter has its own tests (AutoUpdaterCheckNowTests); the rest count in whole checkEvery
      o.applyScript = toolDirsCopy()
      o.auditLogPath = root + "/audit.log"
      o.healthWait = 2
      // Default: an hour, so updateNow()'s real repeating timer never ticks inside a test (see the comment in the bounce test of
      // AutoUpdaterCheckNowTests); a test of the timer itself passes its own quietPoll.
      o.quietPoll = quietPoll ?? 3600
      o.finalLookEvery = 3600  // a test of the quick looks sets its own
      tweakOptions?(&o)
      let feedURL = URL(fileURLWithPath: feed, isDirectory: true).absoluteString
      var h = AutoUpdater.Hooks(
        settings: { [on] in (on.get(), feedURL) }, checkout: { [checkout] in checkout },
        look: look ?? { [busy] in busy.get() }, post: { [posts] text in posts.edit { $0.append(text) } },
        env: { [unowned self] in self.env })
      let fetch = h.fetch
      h.fetch = { [fetches] url, max, t in
        fetches.edit { $0 += 1 }
        return fetch(url, max, t)
      }
      let download = h.download
      h.download = { [downloads] url, path, max, t, progress in
        downloads.edit { $0 += 1 }
        return download(url, path, max, t, progress)
      }
      h.run = { [pids] a, e, t in
        ProcessRunner.run(a, env: e, timeout: t, started: { pid in pids.edit { $0.append(pid) } })
      }
      h.spawn = { [spawns, pids, root] argv, env, log in
        spawns.edit { $0.append(argv) }
        let r = ProcessRunner.run(argv, env: env, timeout: 120, started: { pid in pids.edit { $0.append(pid) } })
        try? (r.out + r.err).write(toFile: root + "/apply-out.log", atomically: true, encoding: .utf8)
        return 999_999  // a pid that is gone by the time anyone looks
      }
      // the swap and the zip check run in a fixed environment: the stand-ins for open, osascript and install.sh get what they read from it
      h.testScriptEnv = { [unowned self] in
        var e = self.extraEnv.get()
        e["PATH"] = nil
        e["STUBLOG"] = self.stubLog
        return e
      }
      h.awake = { [clock] in clock.get() }
      h.random = { [random] in random.get() }
      h.wall = { [wallShift] in Date().timeIntervalSince1970 + wallOffset + wallShift.get() }
      h.processStart = { [starts] pid in starts.get()[pid] }
      h.processAwakeStart = { _ in 1000 }  // every swap began where the rig's awake clock does
      h.stopGroup = { [stopped] pid in stopped.edit { $0.append(pid) } }
      h.ownerActivity = { [owner] in owner.get() }
      h.healthy = { [healthyNow] in healthyNow.get() }
      h.healthyAfterUpdate = { [healthAsked] commit, since in
        healthAsked.edit { $0.append((commit, since)) }
        return healthy
      }
      h.restartMainForUpdate = { [mainRestarts] commit in mainRestarts.edit { $0.append(commit) } }
      h.bridgeNotOn = { [bridgeCommit] head in
        guard let c = bridgeCommit.get() else { return true }
        return !head.hasPrefix(c)
      }
      h.restartMainOnto = { [restartAnswer, restartsOnto] head in
        restartsOnto.edit { $0.append(head) }
        return restartAnswer.get()
      }
      h.mainCanRestart = { [mainCanRestart] in mainCanRestart.get() }
      h.setupDone = { [setupDone] in setupDone.get() }
      h.mainIsUp = { [mainUp] in mainUp.get() }
      if realSwap {
        h.spawn = { [spawns, procs, root] argv, env, _ in
          spawns.edit { $0.append(argv) }
          let p = Process()
          p.executableURL = URL(fileURLWithPath: argv[0])
          p.arguments = Array(argv.dropFirst())
          p.environment = env
          p.standardInput = FileHandle.nullDevice
          FileManager.default.createFile(atPath: root + "/apply-out.log", contents: nil)
          p.standardOutput = FileHandle(forWritingAtPath: root + "/apply-out.log")
          p.standardError = p.standardOutput
          guard (try? p.run()) != nil else { return nil }
          procs.edit { $0.append(p) }
          return p.processIdentifier
        }
        h.processStart = { ProcessInspect.basic($0)?.startTime }
      }
      tweak?(&h)
      return AutoUpdater(options: o, hooks: h)
    }

    /// Ticks 30 s apart until the swap is started (or `max` ticks): the check, two quiet looks, the notice, its 2 minutes, the prepare
    /// and two more quiet looks.
    func driveToSwap(_ u: AutoUpdater, max: Int = 20) {
      for _ in 0..<max {
        if !spawns.get().isEmpty { return }
        u.tick()
        clock.edit { $0 += 30 }
      }
    }

    /// The swap started for real still running.
    var swapRunning: Bool { procs.get().contains { $0.isRunning } }

    /// The new version's app while the swap waits for its report: ticks until the swap has ended (at most 30 s), then once more.
    func runNewApp(healthy: Bool, hooks tweak: (@Sendable (inout AutoUpdater.Hooks) -> Void)? = nil) -> AutoUpdater {
      let app = updater(version: "1.5.0", healthy: healthy, realSwap: true, hooks: tweak)
      _ = waitUntil(timeout: 30, poll: 0.2) {
        app.tick()
        return !swapRunning
      }
      app.tick()
      return app
    }

    func head() -> String { git(["rev-parse", "HEAD"], in: checkout) }
    func branch() -> String { git(["symbolic-ref", "--quiet", "--short", "HEAD"], in: checkout) }
    func audit() -> String { (try? String(contentsOfFile: root + "/audit.log", encoding: .utf8)) ?? "" }
    func log() -> String { (try? String(contentsOfFile: stubLog, encoding: .utf8)) ?? "" }
  }

  @Test func aTamperedManifestIsRefusedAndSaidOnce() throws {
    let r = try Rig()
    try r.publish(tamper: true)
    let u = r.updater()
    u.tick()
    #expect(r.downloads.get() == 0)
    r.clock.edit { $0 += AutoUpdate.checkEvery + 1 }
    u.tick()
    #expect(r.posts.get().count == 1, "the same refusal is said once")
  }

  @Test func aTranslocatedAppRefusesToUpdateAndSaysSoOnce() throws {
    let r = try Rig()
    try r.publish()
    let moved = r.root + "/var/folders/xy/abc123/T/AppTranslocation/6F1C2A9E-0B3D-4E5F-8A7B-9C0D1E2F3A4B/d/Talos.app"
    let u = r.updater(appPath: moved)
    u.tick()
    r.clock.edit { $0 += AutoUpdate.checkEvery + 1 }
    u.tick()
    #expect(r.downloads.get() == 0 && r.spawns.get().isEmpty)
    #expect(r.posts.get() == [AutoUpdate.translocatedLine], "said once, in the default thread")
    let fresh = r.updater()
    fresh.tick()
    #expect(r.downloads.get() == 1, "the app in its own folder checks and downloads as usual")
  }

  // MARK: key rotation

  func nextKeyUpdate(retire: [String]) throws -> [String: Any] {
    let n = try AutoUpdaterTests.testKey("next")
    return ["add": [["kid": n["kid"]!, "pub": n["public_key"]!]], "retire": retire]
  }

  @Test func aSignedRotationIsKeptAndTheRetiredKeyIsRefusedFromThenOn() throws {
    let r = try Rig()
    let test = try AutoUpdaterTests.kid("test")
    let next = try AutoUpdaterTests.kid("next")
    try r.publish(version: "1.4.0", keys: try nextKeyUpdate(retire: [test]))  // signed by the test key, trusted now
    let u = r.updater()
    u.tick()
    let path = r.home + "/auto-update/keys.json"
    let stored = try JSONDecoder().decode(ReleaseKeyring.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
    #expect(stored.keys.map(\.kid) == [next] && stored.retired == [test])
    #expect((try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    #expect(u.keyring().keys.map(\.kid) == [next], "the pinned test key is retired")
    // a release signed by the retired key is refused from then on
    try r.publish()
    r.clock.edit { $0 += AutoUpdate.checkEvery + 1 }
    u.tick()
    #expect(r.downloads.get() == 0)
    // one signed by the new key goes through
    try r.publish(key: "next")
    r.clock.edit { $0 += AutoUpdate.checkEvery + 1 }
    let again = r.updater()
    again.tick()
    #expect(r.downloads.get() == 1)
  }

  @Test func aRotationThatWouldLeaveNoKeyIsRefusedAndNothingIsStored() throws {
    let r = try Rig()
    let test = try AutoUpdaterTests.kid("test")
    try r.publish(version: "1.4.0", keys: ["add": [Any](), "retire": [test]])
    r.updater().tick()
    #expect(!FileManager.default.fileExists(atPath: r.home + "/auto-update/keys.json"))
  }

  @Test func aRotationInAManifestThatDoesNotVerifyChangesNothing() throws {
    let r = try Rig()
    let test = try AutoUpdaterTests.kid("test")
    try r.publish(version: "1.4.0", key: "other", keys: try nextKeyUpdate(retire: [test]))  // other: not trusted
    r.updater().tick()
    #expect(!FileManager.default.fileExists(atPath: r.home + "/auto-update/keys.json"))
  }

  @Test func anOlderReleaseIsNeverInstalled() throws {
    let r = try Rig()
    try r.publish(version: "1.3.0")
    let u = r.updater(version: "1.4.0")
    u.tick()
    #expect(r.downloads.get() == 0 && r.posts.get().isEmpty)
  }

  @Test func aDirtyCheckoutIsRefusedBeforeTheDownload() throws {
    let r = try Rig()
    try r.publish()
    try r.write(r.checkout + "/notes.txt", "mine")
    let u = r.updater()
    u.tick()
    #expect(r.downloads.get() == 0)
    #expect(try String(contentsOfFile: r.checkout + "/notes.txt", encoding: .utf8) == "mine")
  }

  // MARK: the checkout must be a repository of its own, and a recorded clone must have been accepted

  @Test func aFolderWithNoGitOfItsOwnInsideAnotherRepositoryIsNeverTakenForTheCheckout() throws {
    let r = try Rig()
    try r.publish()
    // the checkout loses its .git while the folder around it is a repository: `git -C` would climb to that one and call it the checkout
    try FileManager.default.removeItem(atPath: r.checkout + "/.git")
    r.git(["init", "-q"], in: r.root)
    r.updater().tick()
    #expect(r.downloads.get() == 0, "nothing was downloaded for it")
  }

  // MARK: refused after the download

  @Test func aZipThatIsNotTheNamedOneIsRefused() throws {
    let r = try Rig()
    try r.publish(sha: String(repeating: "b", count: 64))
    r.updater().tick()
    #expect(r.downloads.get() == 1)
    #expect(!FileManager.default.fileExists(atPath: r.home + "/auto-update/1.5.0"), "the download is gone")
    #expect(!r.log().contains("install B"), "install.sh is never asked about a file that is not the release's")
  }

  @Test func anAdHocAppIsRefusedByTheRealInstallSh() throws {
    let r = try Rig()
    try FileManager.default.removeItem(atPath: r.checkout)
    try FileManager.default.removeItem(atPath: r.root + "/origin.git")
    try FileManager.default.removeItem(atPath: r.root + "/src")
    try r.makeRepo(realInstallSh: true)
    // a Talos-shaped bundle around an ad hoc signed copy of /usr/bin/true, zipped as release-app.sh zips
    let app = r.root + "/build/Talos.app"
    try FileManager.default.createDirectory(atPath: app + "/Contents/MacOS", withIntermediateDirectories: true)
    try FileManager.default.copyItem(atPath: "/usr/bin/true", toPath: app + "/Contents/MacOS/Talos")
    try r.write(
      app + "/Contents/Info.plist",
      #"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>app.talos.desktop</string><key>CFBundleExecutable</key><string>Talos</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>"#)
    #expect(ProcessRunner.run(["/usr/bin/codesign", "-s", "-", "--force", app], timeout: 60).ok)
    let zip = r.root + "/build/t.zip"
    #expect(ProcessRunner.run(["/usr/bin/ditto", "-c", "-k", "--keepParent", app, zip], timeout: 60).ok)
    try r.publish(zipBytes: Data(contentsOf: URL(fileURLWithPath: zip)))
    let u = r.updater()
    u.tick()
    guard case .failed = u.status else {
      Issue.record("An ad hoc signature passed verification")
      return
    }
    #expect(r.spawns.get().isEmpty && r.head() == r.a)
  }

  @Test func aNewAppThatNeverGetsReadyIsRolledBackAndNeverWritesTheReport() throws {
    let r = try Rig()
    try r.publish()
    let u = r.updater(realSwap: true)
    r.driveToSwap(u)
    let said = #"{"commit":"\#(r.b.prefix(12))","at_ms":\#(Int(Date().timeIntervalSince1970 * 1000)),"reason":"no such column: cut"}"#
    try r.write(r.home + "/start-failed.json", said)  // what the new app's bridge leaves
    _ = r.runNewApp(healthy: false)
    #expect(!r.audit().contains("auto_update healthy"))
    #expect(r.log().contains("--rollback") && r.head() == r.a)
    let old = r.updater(version: "1.4.0")
    old.tick()
    #expect(r.posts.get().last == AutoUpdate.unhealthyLine("1.5.0", old: "1.4.0"))
  }

  @Test func aRollbackThatFailsSaysSoAndLeavesTheKeptCopy() throws {
    let r = try Rig()
    try r.publish()
    try FileManager.default.createDirectory(atPath: r.dest + "/.Talos.app.previous", withIntermediateDirectories: true)
    r.extraEnv.set(["ROLLBACK_RC": "3"])
    let u = r.updater(realSwap: true)
    r.driveToSwap(u)
    #expect(waitUntil(timeout: 30) { !r.swapRunning })
    #expect(FileManager.default.fileExists(atPath: r.dest + "/.Talos.app.previous"), "the kept copy is where it was")
    #expect(r.head() == r.b, "the code folder stays with the app that is still installed")
    // the new version is what is installed: it settles it, and never calls itself updated
    let now = r.updater(version: "1.5.0")
    now.tick()
    #expect(r.posts.get().last == AutoUpdate.rollbackFailedLine("1.5.0", old: "1.4.0"))
    #expect(!r.posts.get().contains { $0.hasPrefix("Talos updated") || $0 == AutoUpdate.restartedLine("1.5.0") })
  }

  /// The new app restarted Main onto the release (tmux); the health gate rolled the app back: Main goes back onto the old code too.
  @Test func aRollbackRestartsMainBackOntoThePreviousCode() throws {
    let r = try Rig()
    try r.publish()
    let u = r.updater(realSwap: true)
    r.driveToSwap(u)
    #expect(waitUntil(timeout: 30) { !r.swapRunning })
    r.bridgeCommit.set(String(r.b.prefix(7)))  // Main still on the release's bridge
    let old = r.updater(version: "1.4.0")
    old.tick()
    #expect(r.restartsOnto.get() == [r.a], "Main cold-restarted onto the checkout's HEAD, the previous commit")
    #expect(r.posts.get().last == AutoUpdate.unhealthyLine("1.5.0", old: "1.4.0"))
  }

  /// A swap that never says how it ended: at `applyCap` its process group is asked to stop; two minutes on, the checkout goes back
  /// and the line is posted. The swap is known by its pid AND its start time.
  @Test func aSwapOverItsTimeIsStoppedAndTheCheckoutPutBack() throws {
    let r = try Rig()
    r.git(["fetch", "-q", "--tags", "origin"], in: r.checkout)
    r.git(["checkout", "-q", "--detach", r.b], in: r.checkout)
    try FileManager.default.createDirectory(atPath: r.home + "/auto-update", withIntermediateDirectories: true)
    r.starts.set([4242: 77.5])
    let p = AutoUpdate.Pending(
      version: "1.5.0", old_version: "1.4.0", checkout: r.checkout, old_ref: "main", old_head: r.a, helper_pid: 4242,
      started_at: ISOTime.string(Date().timeIntervalSince1970), helper_started: 77.5)
    try JSONEncoder().encode(p).write(to: URL(fileURLWithPath: r.home + "/auto-update/pending.json"))
    let u = r.updater(version: "1.4.0")
    r.clock.edit { $0 += AutoUpdate.applyCap + 1 }
    u.tick()
    #expect(r.stopped.get() == [4242], "its group is asked to stop")
    #expect(r.posts.get().isEmpty && r.head() == r.b, "it gets two minutes to put things back itself")
    r.clock.edit { $0 += 121 }
    u.tick()
    #expect(r.branch() == "main" && r.head() == r.a)
  }

  @Test(arguments: [(5.0, false), (AutoUpdate.applyCap + 1, true)])
  func aNightAsleepDuringTheSwapIsNotTimeTheSwapUsed(awake: Double, stopped: Bool) throws {
    let r = try Rig()
    r.git(["fetch", "-q", "--tags", "origin"], in: r.checkout)
    r.git(["checkout", "-q", "--detach", r.b], in: r.checkout)
    try FileManager.default.createDirectory(atPath: r.home + "/auto-update", withIntermediateDirectories: true)
    r.starts.set([4242: 77.5])
    var p = AutoUpdate.Pending(
      version: "1.5.0", old_version: "1.4.0", checkout: r.checkout, old_ref: "main", old_head: r.a, helper_pid: 4242,
      started_at: ISOTime.string(Date().timeIntervalSince1970), helper_started: 77.5)
    p.commit = r.b
    try JSONEncoder().encode(p).write(to: URL(fileURLWithPath: r.home + "/auto-update/pending.json"))
    r.updater(version: "1.5.0", healthy: false).tick()
    #expect(r.stopped.get().isEmpty, "control: right after the start, nothing is stopped")
    r.wallShift.set(9 * 3600)
    r.clock.edit { $0 += awake }
    r.updater(version: "1.5.0", healthy: false).tick()
    #expect(r.stopped.get() == (stopped ? [4242] : []))
  }

  @Test func aRunKilledWithoutAResultIsPutBackByTheApp() throws {
    let r = try Rig()
    r.git(["fetch", "-q", "--tags", "origin"], in: r.checkout)
    r.git(["checkout", "-q", r.b, "--", "."], in: r.checkout)  // git cut off: the release's files, HEAD still on the old commit
    try FileManager.default.createDirectory(atPath: r.home + "/auto-update", withIntermediateDirectories: true)
    var p = AutoUpdate.Pending(
      version: "1.5.0", old_version: "1.4.0", checkout: r.checkout, old_ref: "main", old_head: r.a, helper_pid: 999_999,
      started_at: ISOTime.string(Date().timeIntervalSince1970))
    p.commit = r.b
    try JSONEncoder().encode(p).write(to: URL(fileURLWithPath: r.home + "/auto-update/pending.json"))
    let u = r.updater(version: "1.4.0")
    u.tick()
    #expect(r.branch() == "main" && r.head() == r.a && r.git(["status", "--porcelain"], in: r.checkout).isEmpty)
    u.tick(); #expect(r.posts.get().count == 1, "settled once")
  }

  @Test func noPinnedKeyInstallsNothing() throws {
    let r = try Rig()
    try r.publish()
    var o = AutoUpdater.Options(talosHome: r.home, appPath: r.dest + "/Talos.app", appVersion: "1.4.0", keys: [])
    o.firstCheckAfter = 0
    o.auditLogPath = r.root + "/audit.log"
    let counted = Box(0)
    var h = AutoUpdater.Hooks(settings: { (true, nil) }, checkout: { nil }, look: { [] }, post: { _ in }, env: { [:] })
    h.fetch = { _, _, _ in
      counted.edit { $0 += 1 }
      return nil
    }
    AutoUpdater(options: o, hooks: h).tick()
    #expect(counted.get() == 0)
  }
}
