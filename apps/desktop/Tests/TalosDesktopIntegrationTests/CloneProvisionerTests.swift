import CryptoKit
import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// A prebuilt app on a Mac with no checkout record: the app fetches the public repository at its own release tag, installs the
/// packages and records the clone. REAL git against a local bare repository that stands in for GitHub (a file:// address, allowed
/// only by the test's own config), a per-test HOME, a stub installer inside the fixture repo and a stub pnpm. No network.
@Suite("Auto clone: a fresh Mac", .serialized, .enabled(if: AutoCloneWorld.git != nil))
struct CloneProvisionerTests {
  @Test func aFreshMacClonesTheAppsOwnTagNotMainInstallsAndRecords() throws {
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    let r = w.provisioner().run()
    guard case .ok(let clone) = r else { Issue.record("expected ok, got \(r)"); return }
    #expect(clone == w.dest, "a fixed place under the bundle-id folder")
    // the tag's code, not main's
    #expect(FileManager.default.fileExists(atPath: clone + "/install.sh"))
    #expect(!FileManager.default.fileExists(atPath: clone + "/main-only.txt"), "main is ahead of the tag; the clone must not have it")
    #expect(try w.git(["-C", clone, "rev-parse", "HEAD"]) == w.tagSha)
    // dependencies went through the clone's own installer check and pnpm, in the clone
    let pnpm = try String(contentsOfFile: w.home + "/pnpm.log", encoding: .utf8)
    #expect(pnpm.contains("install --frozen-lockfile") && pnpm.contains("cwd=\(clone)"), "\(pnpm)")
    #expect(try String(contentsOfFile: w.home + "/installer.log", encoding: .utf8).contains("--dry-run --no-app --yes"))
    // the record: new folder, mode 0600, read back by the app's own reader and accepted by its own judge
    let rec = AutoSetup.appFolder(home: w.home) + "/checkout"
    #expect(try String(contentsOfFile: rec, encoding: .utf8) == clone + "\n")
    var st = stat(); lstat(rec, &st)
    #expect(st.st_mode & 0o777 == 0o600)
    #expect(AgentFolderSetup.recordedCheckout(in: AutoSetup.recordFolders(home: w.home))?.clone == clone)
    #expect(AgentFolderSetup.recordedCloneProblem(clone, recordFile: rec, unsafe: [w.home + "/.talos-app", w.home + "/talos-agent"]) == nil)
    #expect(w.leftovers().isEmpty, "no staging folder is left: \(w.leftovers())")
    // git ran the way it must: full path, no prompt, no user config, the https-only allow list
    let log = try String(contentsOfFile: w.home + "/git.log", encoding: .utf8)
    #expect(log.contains("GIT_TERMINAL_PROMPT=0") && log.contains("GIT_CONFIG_GLOBAL=/dev/null"), "\(log)")
    #expect(!log.contains("GIT_DIR="), "a GIT_DIR from the owner's shell never reaches git")
    #expect(log.contains("protocol.allow=never"), "\(log)")
  }

  @Test func onlyHttpsIsAcceptedAndGitIsNeverRunForAnythingElse() throws {
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    for bad in [
      "http://example.com/x/y", "ssh://git@example.com/x/y", "git@example.com:x/y.git", "git://example.com/x/y", "ext::sh -c id",
      "file:///tmp/x", "https://user:pw@example.com/x/y", "https:///x",
    ] {
      guard case .failed(.lookup, _) = w.provisioner({ $0.repoURL = bad; $0.allowedSchemes = ["https"] }).run() else { Issue.record("\(bad) was not refused"); continue }
      #expect(w.gitCalls(containing: "") == 0, "\(bad): git ran")
    }
    #expect(CloneProvisioner.publicRepo.hasPrefix("https://"))
    #expect(CloneProvisioner.Config(version: "0.1.4", destination: "/x/y", recordFile: "/x/c", git: nil, pnpm: nil, env: [:]).allowedSchemes == ["https"])
  }

  @Test func aFailedPackageInstallStopsBeforeTheRecord() throws {
    let w = try AutoCloneWorld(env: ["STUB_PNPM_FAIL": "1"])
    defer { w.cleanUp() }
    guard case .failed(.dependencies, _) = w.provisioner().run() else { Issue.record("expected a dependencies failure"); return }
    #expect(!FileManager.default.fileExists(atPath: AutoSetup.appFolder(home: w.home) + "/checkout"))
  }

  @Test func aFolderAlreadyAtTheDestinationIsNeverDeleted() throws {
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    try FileManager.default.createDirectory(atPath: w.dest, withIntermediateDirectories: true)
    FileManager.default.createFile(atPath: w.dest + "/mine.txt", contents: Data("keep".utf8))
    guard case .failed(.clone, _) = w.provisioner().run() else { Issue.record("expected a clone failure"); return }
    #expect(try String(contentsOfFile: w.dest + "/mine.txt", encoding: .utf8) == "keep")
  }

  // MARK: the code is pinned by the signed app

  @Test func aTagThatNamesAnotherCommitThanTheAppWasReleasedFromIsRefused() throws {
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    let other = String(repeating: "b", count: 40)
    guard case .failed(.lookup, _) = w.provisioner({ $0.expectedCommit = other }).run() else { Issue.record("expected a lookup failure"); return }
    #expect(w.gitCalls(containing: " clone ") == 0 && !FileManager.default.fileExists(atPath: w.dest))
    #expect(!FileManager.default.fileExists(atPath: AutoSetup.appFolder(home: w.home) + "/checkout"))
  }

  @Test func aBuildWithNoStampedCommitRefusesToFetchCodeByItself() throws {
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    for bad in [nil, "", "abc", String(repeating: "Z", count: 40)] as [String?] {
      guard case .failed(.lookup, _) = w.provisioner({ $0.expectedCommit = bad }).run() else { Issue.record("\(String(describing: bad)) was accepted"); continue }
    }
    #expect(w.gitCalls(containing: " clone ") == 0)
  }

  @Test func aClonedHeadThatIsNotTheStampedCommitIsRefused() throws {
    // the tag moves between the lookup and the clone: the clone's HEAD is checked against what the lookup said, which was the stamp
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    // a folder already at the destination that is a clone of ANOTHER commit is not reused
    _ = try w.git(["clone", "-q", "--branch", "main", w.remote, w.dest])
    guard case .failed(.clone, _) = w.provisioner().run() else { Issue.record("expected a clone failure"); return }
  }

  @Test func aTarballWhoseHashIsNotTheStampedOneIsNeverUnpacked() throws {
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    // a swapped asset: another archive under the right name
    let asset = w.home + "/release/mac-v0.1.4/talos-source-mac-v0.1.4.tar.gz"
    try FileManager.default.removeItem(atPath: asset)
    FileManager.default.createFile(atPath: asset, contents: Data("not the release".utf8))
    guard case .failed(.clone, let why) = w.provisioner({ w.viaArchive(&$0) }).run() else { Issue.record("expected a clone failure"); return }
    #expect(why.contains("its checksum differs"), "\(why)")  // refused for its hash, not because tar could not read it
    #expect(!FileManager.default.fileExists(atPath: w.dest) && w.leftovers().isEmpty)
    #expect(!FileManager.default.fileExists(atPath: AutoSetup.appFolder(home: w.home) + "/checkout"))
    // a stamped value that is not a hash is refused before anything is fetched
    guard case .failed(.lookup, _) = w.provisioner({ w.viaArchive(&$0); $0.expectedSourceSHA256 = "xyz" }).run() else { Issue.record("expected a lookup failure"); return }
  }

  @Test func aMissingTarballFailsClearlyAndTheArchiveRouteIsHttpsOnlyInProduction() throws {
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    guard case .failed(.clone, _) = w.provisioner({ w.viaArchive(&$0); $0.sourceBase = TestTemp.fileURL(w.home + "/nowhere") }).run() else {
      Issue.record("expected a clone failure"); return
    }
    guard case .failed(.clone, _) = w.provisioner({ w.viaArchive(&$0); $0.allowedSchemes = ["https"]; $0.repoURL = CloneProvisioner.publicRepo }).run() else {
      Issue.record("expected a clone failure"); return
    }
    #expect(CloneProvisioner.publicReleases.hasPrefix("https://"))
    #expect(!FileManager.default.fileExists(atPath: w.dest) && w.leftovers().isEmpty)
  }

  @Test func aFolderThatIsNotThisReleasesCopyIsNotReusedOnTheArchiveRoute() throws {
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    guard case .ok = w.provisioner({ w.viaArchive(&$0) }).run() else { Issue.record("the first setup did not finish"); return }
    let marker = w.dest + "/.talos-commit"
    chmod(w.dest, 0o755); chmod(marker, 0o644)  // a finished setup is read-only
    try Data((String(repeating: "c", count: 40) + "\n").utf8).write(to: URL(fileURLWithPath: marker))
    guard case .failed(.clone, _) = w.provisioner({ w.viaArchive(&$0) }).run() else { Issue.record("expected a clone failure"); return }
  }

  // MARK: the updater trusts only an accepted clone

  @Test func theUpdaterRunsARecordedCloneOnlyWhenItsPathWasAccepted() throws {
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    #expect(w.provisioner().run() == .ok(clone: w.dest))
    let rec = AutoSetup.appFolder(home: w.home) + "/checkout"
    let record = (clone: w.dest, file: rec)
    let unsafe = [w.home + "/.talos-app", w.home + "/talos-agent"]
    #expect(AgentFolderSetup.updaterCheckout(stamped: nil, record: record, accepted: w.dest, unsafe: unsafe) == w.dest, "accepted and sound: used")
    #expect(AgentFolderSetup.updaterCheckout(stamped: nil, record: record, accepted: nil, unsafe: unsafe) == nil, "never accepted: not moved or run")
    #expect(AgentFolderSetup.updaterCheckout(stamped: nil, record: record, accepted: "/home/alex/other-clone", unsafe: unsafe) == nil, "another path was accepted")
    #expect(AgentFolderSetup.updaterCheckout(stamped: nil, record: nil, accepted: w.dest, unsafe: unsafe) == nil, "no record")
    #expect(AgentFolderSetup.updaterCheckout(stamped: nil, record: record, accepted: w.dest, unsafe: [w.home + "/Library"]) == nil, "accepted but in a session folder")
    #expect(AgentFolderSetup.updaterCheckout(stamped: "/home/alex/build-clone", record: record, accepted: nil, unsafe: unsafe) == "/home/alex/build-clone", "a local build's stamped clone")
  }

  @Test func withNoPnpmThePackagesComeFromBunAndTheInstallerIsToldSo() throws {
    let w = try AutoCloneWorld(pnpm: false)
    defer { w.cleanUp() }
    #expect(w.provisioner().run() == .ok(clone: w.dest))
    let bun = try String(contentsOfFile: w.home + "/bun.log", encoding: .utf8)
    #expect(bun.contains("install --frozen-lockfile --ignore-scripts --filter=@talos-app/bridge --omit=dev") && bun.contains("cwd=\(w.dest)") && bun.contains("hooks=1"), "\(bun)")
    #expect(!FileManager.default.fileExists(atPath: w.home + "/pnpm.log"))
    let inst = try String(contentsOfFile: w.home + "/installer.log", encoding: .utf8)
    #expect(inst.contains("js=bun") && inst.contains("hooks=1"), "the clone's installer is told to use bun and to skip git hooks: \(inst)")
  }

  // MARK: Claude Code: the pinned installer, only when claude is missing

  @Test func aMissingClaudeRunsThePinnedInstallerWithItsVersionAndNoTerminal() throws {
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    let script = try w.claudeScript()
    let r = w.provisioner({ c in
      c.claudeFound = { FileManager.default.isExecutableFile(atPath: w.home + "/.local/bin/claude") }
      c.claudeInstaller = w.installer(script)
    }).run()
    #expect(r == .ok(clone: w.dest), "\(r)")
    let log = try String(contentsOfFile: w.home + "/claude-install.log", encoding: .utf8)
    #expect(log.contains("args=2.1.328") && log.contains("first=2.1.328") && log.contains("secret=") && !log.contains("secret=hunter2"), "the pinned version, loaded first too, no owner secrets: \(log)")
    #expect(!FileManager.default.fileExists(atPath: w.home + "/curl.log"), "the installer script was not downloaded: the bundled copy ran")
    // already there: the installer is not run again
    try FileManager.default.removeItem(atPath: w.home + "/claude-install.log")
    #expect(w.provisioner({ c in
      c.claudeFound = { FileManager.default.isExecutableFile(atPath: w.home + "/.local/bin/claude") }
      c.claudeInstaller = w.installer(script)
    }).run() == .ok(clone: w.dest))
    #expect(!FileManager.default.fileExists(atPath: w.home + "/claude-install.log"))
  }

  @Test func aChangedInstallerScriptIsNeverRun() throws {
    let w = try AutoCloneWorld()
    defer { w.cleanUp() }
    let script = try w.claudeScript()
    var inst = w.installer(script)
    inst.sha256 = String(repeating: "0", count: 64)  // the bundled script is not the pinned one (tampered after signing)
    guard case .failed(.claude, _) = w.provisioner({ c in c.claudeFound = { false }; c.claudeInstaller = inst }).run() else {
      Issue.record("expected a claude failure"); return
    }
    #expect(!FileManager.default.fileExists(atPath: w.home + "/claude-install.log"), "the script was not run")
    #expect(!FileManager.default.fileExists(atPath: AutoSetup.appFolder(home: w.home) + "/checkout"))
  }

  // MARK: Apple's developer tools

  @Test func withNoDeveloperToolsMacosIsAskedOnceThePollWaitsAndNothingNeedingThemRunsFirst() throws {
    let w = try AutoCloneWorld(clt: false)
    defer { w.cleanUp() }
    let r = w.provisioner().run()
    #expect(r == .ok(clone: w.dest), "\(r)")
    let o = w.order()
    #expect(o.filter { $0 == "install" }.count == 1, "the install was asked for once: \(o)")
    let present = try #require(o.firstIndex(of: "present"))
    let firstGit = try #require(o.firstIndex(of: "git"))
    #expect(present < firstGit, "git ran only after the tools were there: \(o)")
  }
}

// MARK: world

/// One test's Mac: a HOME, a bare repo standing in for GitHub (tag mac-v0.1.4 behind a main that has one more commit), a stub pnpm
/// and a git wrapper that logs what it was called with and its environment.
struct AutoCloneWorld {
  static let git: String? = CloneProvisioner.findGit(cltInstalled: CloneProvisioner.commandLineToolsInstalled(), isExecutable: FileManager.default.isExecutableFile)

  let home: String
  let remote: String
  let tagSha: String
  let dest: String
  let url: String
  let schemes: Set<String>
  let version: String
  let extraEnv: [String: String]
  let clt: Bool
  let sourceSha: String
  let hasPnpm: Bool

  init(version: String = "0.1.4", url: String? = nil, schemes: Set<String> = ["file"], env: [String: String] = [:], clt: Bool = true, pnpm: Bool = true) throws {
    self.clt = clt
    hasPnpm = pnpm
    let base = try TestTemp.real(TestTemp.base)
    home = base + "/talos-autoclone-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: home + "/bin", withIntermediateDirectories: true)
    self.version = version
    self.schemes = schemes
    extraEnv = env
    remote = home + "/remote.git"
    self.url = url ?? TestTemp.fileURL(remote)
    dest = AutoSetup.cloneFolder(home: home)
    let real = Self.git!
    // the wrapper: log, then run the real git; `clone` fails while the marker file exists
    try Self.write(
      home + "/bin/git",
      """
      #!/bin/bash
      echo "git $*" >> "\(home)/git.log"; echo git >> "\(home)/order.log"
      env | grep '^GIT_' | sort >> "\(home)/git.log"
      exec "\(real)" "$@"
      """)
    try Self.write(
      home + "/bin/pnpm",
      """
      #!/bin/bash
      echo "$* cwd=$(pwd -P)" >> "\(home)/pnpm.log"
      [ -n "${STUB_PNPM_FAIL:-}" ] && { echo "ERR_PNPM_STUB simulated failure" >&2; exit 1; }
      exit 0
      """)
    // xcode-select: `-p` succeeds once `clt-present` exists; `--install` starts "installing", which finishes on the third look unless
    // `clt-dismiss` exists (the owner closed Apple's window). order.log records the install, the moment they appear, and every git call.
    if clt { FileManager.default.createFile(atPath: home + "/clt-present", contents: Data()) }
    try Self.write(
      home + "/bin/xcode-select",
      """
      #!/bin/bash
      case "$1" in
        -p) [ -e "\(home)/clt-present" ] && { echo /Library/Developer/CommandLineTools; exit 0; }
            if [ -e "\(home)/clt-installing" ] && [ ! -e "\(home)/clt-dismiss" ]; then
              n=$(cat "\(home)/clt-polls" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "\(home)/clt-polls"
              if [ $n -ge 3 ]; then touch "\(home)/clt-present"; echo present >> "\(home)/order.log"; echo /Library/Developer/CommandLineTools; exit 0; fi
            fi
            echo "xcode-select: error: unable to get active developer directory" >&2; exit 2 ;;
        --install) touch "\(home)/clt-installing"; echo install >> "\(home)/order.log" ;;
      esac
      """)
    // a curl that records any call: the Claude installer must run the copy inside the app and fetch nothing itself
    try Self.write(home + "/bin/curl", "#!/bin/bash\necho \"curl $*\" >> \"\(home)/curl.log\"\nexit 1\n")
    try Self.write(
      home + "/bin/bun",
      """
      #!/bin/bash
      echo "$* cwd=$(pwd -P) hooks=${TALOS_NO_HOOKS:-}" >> "\(home)/bun.log"
      [ -n "${STUB_BUN_FAIL:-}" ] && { echo "error: simulated bun failure" >&2; exit 1; }
      exit 0
      """)
    let fixture = try Self.fixture.get()
    try FileManager.default.copyItem(atPath: fixture.dir + "/remote.git", toPath: remote)
    try FileManager.default.copyItem(atPath: fixture.dir + "/release", toPath: home + "/release")
    tagSha = fixture.tagSha
    sourceSha = fixture.sourceSha
  }

  /// The bare repository and the release tarball, made once per run: every world gets its own copy.
  private struct Fixture: Sendable {
    let dir: String
    let tagSha: String
    let sourceSha: String
  }

  private static let fixture = Result { try makeFixture() }

  private static func makeFixture() throws -> Fixture {
    let dir = try TestTemp.real(TestTemp.base) + "/talos-autoclone-fixture-" + UUID().uuidString
    let real = git!
    // what install.sh, the bridge and the mod must be for `cloneProblem`, a stub installer, then main moves on
    let work = dir + "/work"
    try write(work + "/apps/desktop/scripts/source-omit.txt", "assets\n")
    try write(work + "/assets/art", "picture")
    try write(
      work + "/install.sh",
      """
      #!/bin/bash
      echo "$* js=${TALOS_JS_RUNTIME:-} hooks=${TALOS_NO_HOOKS:-} py=${TALOS_PYTHON:-}" >> "$HOME/installer.log"
      [ -n "${STUB_PREREQ:-}" ] && { printf 'Cannot continue. Missing:\\n  - bun: install Bun 1.4.4 or newer: https://example.com/bun\\nInstall what is listed, then run ./install.sh again. Nothing was changed.\\n' >&2; exit 3; }
      exit 0
      """)
    try write(work + "/apps/bridge/src/cli.ts", "")
    try write(work + "/plugins/talos-app-mod/plugin.json", "{}")
    let fixed = [
      "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
      "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com", "HOME": dir,
    ]
    func g(_ args: [String], in cwd: String) throws -> String {
      let r = ProcessRunner.run([real] + args, env: fixed.merging(["PATH": "/usr/bin:/bin"]) { a, _ in a }, cwd: cwd, timeout: 60 * waitScale)
      guard r.ok else { throw CocoaError(.fileWriteUnknown, userInfo: [NSLocalizedDescriptionKey: "git \(args): \(r.err)"]) }
      return r.out.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    _ = try g(["init", "-q", "-b", "main"], in: work)
    _ = try g(["add", "."], in: work)
    _ = try g(["commit", "-q", "-m", "release"], in: work)
    _ = try g(["tag", "-a", "mac-v0.1.4", "-m", "release 0.1.4"], in: work)
    let tagSha = try g(["rev-parse", "HEAD"], in: work)
    try write(work + "/main-only.txt", "newer")
    _ = try g(["add", "."], in: work)
    _ = try g(["commit", "-q", "-m", "after the release"], in: work)
    _ = try g(["clone", "-q", "--bare", work, dir + "/remote.git"], in: dir)
    // the release's own source tarball, as release-app.sh makes it (git archive, gzip -n), and its sha256
    let assetDir = dir + "/release/mac-v0.1.4"
    try FileManager.default.createDirectory(atPath: assetDir, withIntermediateDirectories: true)
    _ = try g(["archive", "--format=tar", "--prefix=talos-0.1.4/", "-o", dir + "/release/src.tar", "mac-v0.1.4", "--", ".", ":(top,exclude)assets"], in: work)
    _ = ProcessRunner.run(["/usr/bin/gzip", "-n", "-9", dir + "/release/src.tar"], timeout: 30 * waitScale)
    try FileManager.default.moveItem(atPath: dir + "/release/src.tar.gz", toPath: assetDir + "/talos-source-mac-v0.1.4.tar.gz")
    let sum = ProcessRunner.run(["/usr/bin/shasum", "-a", "256", assetDir + "/talos-source-mac-v0.1.4.tar.gz"], timeout: 30)
    return Fixture(dir: dir, tagSha: tagSha, sourceSha: sum.out.split(separator: " ").first.map(String.init) ?? "")
  }

  func provisioner(_ tweak: (inout CloneProvisioner.Config) -> Void = { _ in }) -> CloneProvisioner {
    var env = ["PATH": home + "/bin:/usr/bin:/bin", "HOME": home, "GIT_DIR": "/nonexistent-from-the-owners-shell"]
    env.merge(extraEnv) { _, b in b }
    var c = CloneProvisioner.Config(
      version: version, destination: dest, recordFile: AutoSetup.appFolder(home: home) + "/checkout", git: nil,
      pnpm: hasPnpm ? home + "/bin/pnpm" : nil, env: env)
    c.xcodeSelect = home + "/bin/xcode-select"
    c.toolsPollInterval = 0.01
    c.toolsTimeout = 3
    let present = home + "/clt-present", installing = home + "/clt-installing"
    c.installerRunning = { FileManager.default.fileExists(atPath: installing) && !FileManager.default.fileExists(atPath: present) }
    c.findGit = { [wrapper = home + "/bin/git"] _ in wrapper }
    c.expectedCommit = tagSha
    c.bun = home + "/bin/bun"
    c.repoURL = url
    c.allowedSchemes = schemes
    c.gitTimeout = 60
    c.installTimeout = 60
    c.preflightScript = Self.applyScript
    tweak(&c)
    return c.asProvisioner
  }

  /// The real apply script, whose --preflight runs before git reads a folder that was already there.
  static let applyScript = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("scripts/auto-update-apply.sh").path

  func git(_ args: [String]) throws -> String {
    let r = ProcessRunner.run([Self.git!] + args, env: ["PATH": "/usr/bin:/bin", "HOME": home, "GIT_CONFIG_GLOBAL": "/dev/null"], timeout: 30)
    guard r.ok else { throw CocoaError(.fileReadUnknown, userInfo: [NSLocalizedDescriptionKey: r.err]) }
    return r.out.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// Lines in the wrapper's log that are a git call containing `text`.
  func gitCalls(containing text: String) -> Int {
    let log = (try? String(contentsOfFile: home + "/git.log", encoding: .utf8)) ?? ""
    return log.split(separator: "\n").filter { $0.hasPrefix("git ") && $0.contains(text) }.count
  }

  func order() -> [String] {
    ((try? String(contentsOfFile: home + "/order.log", encoding: .utf8)) ?? "").split(separator: "\n").map(String.init)
  }

  /// The primary route: the release's own tarball over (test) file://, checked against the stamped sha256.
  func viaArchive(_ c: inout CloneProvisioner.Config) {
    c.expectedSourceSHA256 = sourceSha
    c.sourceBase = TestTemp.fileURL(home + "/release")
  }

  /// Staging or temp leftovers beside the clone and the record.
  func leftovers() -> [String] {
    let parent = AutoSetup.appFolder(home: home)
    return ((try? FileManager.default.contentsOfDirectory(atPath: parent)) ?? []).filter { $0.hasPrefix(".talos-clone-") || $0.hasPrefix(".checkout.") }
  }

  /// A stand-in for Anthropic's installer script: logs its arguments, shows that the owner's secrets did not reach it, and puts a
  /// `claude` where the real one goes (or fails when asked). Returns its file:// address.
  func claudeScript() throws -> String {
    try Self.write(
      home + "/bundle/claude-install.sh",
      """
      #!/bin/bash
      echo "args=$* secret=${OWNER_SECRET:-} first=$(curl -fsSL https://downloads.claude.ai/claude-code-releases/latest)" >> "\(home)/claude-install.log"
      mkdir -p "$HOME/.local/bin" && printf '#!/bin/bash\necho claude\n' > "$HOME/.local/bin/claude" && chmod +x "$HOME/.local/bin/claude"
      """)
    return home + "/bundle/claude-install.sh"
  }

  /// An installer for that script (the app's bundled copy), pinned to its real sha256.
  func installer(_ path: String) -> ClaudeInstaller {
    let data = FileManager.default.contents(atPath: path)!
    let sha = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    return ClaudeInstaller(
      env: ["HOME": home, "PATH": home + "/bin:/usr/bin:/bin", "OWNER_SECRET": "hunter2"], home: home, workDir: AutoSetup.appFolder(home: home), scriptPath: path,
      sha256: sha)
  }

  func cleanUp() { try? FileManager.default.removeItem(atPath: home) }

  private static func write(_ path: String, _ text: String) throws {
    try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    FileManager.default.createFile(atPath: path, contents: Data(text.utf8), attributes: [.posixPermissions: text.hasPrefix("#!") ? 0o755 : 0o644])
  }
}

extension CloneProvisioner.Config {
  var asProvisioner: CloneProvisioner { CloneProvisioner(self) }
}
