import Foundation
import TalosDesktopCore

/// Gets the Talos code a prebuilt app needs onto this Mac with no question asked: the public repository, at the tag this app was
/// released from (so the app and its clone match), in a fixed folder, with Claude Code and the packages installed if they are
/// missing, and the record the app reads written last. Apple's developer tools come first (git needs them); the code is pinned to
/// the commit stamped in the signed app. Blocking and pure of UI; the app runs it off the main thread and shows each step.
///
/// Rules it keeps: git by full path with a clean environment and no prompt; https only (a test may widen the list); the clone is
/// made in a staging folder and renamed into place, so a failure at any point leaves nothing half-done and two runs at once have
/// one winner; the record exists only when every earlier step passed; it never deletes anything it did not make itself.
///
/// A setup that was cut short goes on without a question and without trust in what lies there (`Config.startOver`): the checked archive
/// is kept beside the record until setup has its code, is hashed again against the signed app, and unpacked anew.
public struct CloneProvisioner: Sendable {
  public enum Step: String, CaseIterable, Sendable {
    case developerTools, lookup, clone, verify, claude, prerequisites, dependencies, record

    public var title: String {
      switch self {
      case .developerTools: return "Apple's developer tools"
      case .lookup: return "Finding this version of Talos"
      case .clone: return "Downloading Talos"
      case .verify: return "Checking the download"
      case .claude: return "Setting up Claude Code"
      case .prerequisites: return "Checking what Talos needs on this Mac"
      case .dependencies: return "Installing Talos's packages"
      case .record: return "Remembering where it is"
      }
    }
  }

  public enum State: Equatable, Sendable {
    case running
    /// Waiting on something outside Talos (the text is for the screen: what the owner has to do).
    case waiting(String)
    /// A download that has come this far.
    case loading(DownloadProgress)
    case done
    case failed(String)
  }

  public enum Result: Equatable, Sendable {
    case ok(clone: String)
    case failed(step: Step, message: String)
  }

  public struct Config: Sendable {
    /// The public repository. Anything but https is refused (`allowedSchemes`).
    public var repoURL = CloneProvisioner.publicRepo
    public var allowedSchemes: Set<String> = ["https"]
    /// This app's version (`CFBundleShortVersionString`); the tag is `mac-v<version>`.
    public var version: String?
    /// Where the clone ends up, and the record file (written last).
    public var destination: String
    public var recordFile: String
    /// Full path of a git that can run (never the Command Line Tools stub), nil when there is none.
    public var git: String?
    /// `xcode-select` by full path: `-p` says whether the Command Line Tools are installed, `--install` asks macOS to install them
    /// (its own dialog). Nothing that needs them (git, python3) runs before `-p` succeeds: without them even /usr/bin/git opens a dialog.
    public var xcodeSelect = "/usr/bin/xcode-select"
    /// Whether Apple's installer is still on screen or running, to tell "the owner closed it" from "still installing".
    public var installerRunning: @Sendable () -> Bool = { CloneProvisioner.appleInstallerRunning() }
    /// How often the tools are looked for while macOS installs them, and how long to wait (the download is the slow part).
    public var toolsPollInterval: Double = 3
    public var toolsTimeout: Double = 60 * 60
    /// Where git is looked for, told whether the developer tools are installed (never Apple's stub); `git`
    /// above overrides it (a test).
    public var findGit: @Sendable (Bool) -> String? = { CloneProvisioner.findGit(cltInstalled: $0, isExecutable: FileManager.default.isExecutableFile) }
    /// The commit this release was made from on the public repository (the snapshot commit `mac-v<version>` names), stamped into the
    /// app's Info.plist (`TalosSourceCommit`) before it is signed. The tag GitHub answers with, and the clone's HEAD, must both be it:
    /// the code is pinned by the signed app, not by what GitHub says today. nil (a development build): auto-setup refuses.
    public var expectedCommit: String?
    /// sha256 of the source tarball Talos's own release published for this version (`talos-source-<tag>.tar.gz`, a release asset made
    /// by release-app.sh), stamped into Info.plist (`TalosSourceSHA256`) beside the commit. With this stamp setup uses an archive,
    /// checked against its own hash before unpacking. Absent: the git route (pinned to `expectedCommit`).
    public var expectedSourceSHA256: String?
    /// First setup can take the web files from this app. Updates and a retry over a git checkout use the self-contained archive.
    public var expectedSetupSHA256: String?
    /// Where release assets are. https in production.
    public var sourceBase = CloneProvisioner.publicReleases
    public var curl = "/usr/bin/curl"
    public var tar = "/usr/bin/tar"
    /// The updater's folder of file lists (`<Talos home>/auto-update/code-files`), outside the code folder. nil: none is written.
    public var fileLists: String?
    /// A folder already at the destination is not reused, whatever it says about itself: a fresh, checked copy takes its place. For a Mac
    /// whose setup is not finished (nothing runs from that folder yet).
    public var startOver = false
    /// bun, for the packages when there is no pnpm (the app's own bundled one included).
    public var bun: String?
    /// Whether Claude Code is on this Mac; false runs `claudeInstaller`. nil: not checked (a test).
    public var claudeFound: (@Sendable () -> Bool)?
    public var claudeInstaller: ClaudeInstaller?
    /// Blocks while Claude loads beside this (first setup): on an ordinary line it comes in sooner alone, and the person signs in while the
    /// code and the packages load.
    public var claudeFirst: @Sendable () -> Void = {}
    /// Present: Claude Code is checked against the clone's minimum version and updated or installed when missing or too old
    /// (`ClaudeUpgrader`). Takes the place of `claudeFound`/`claudeInstaller`, which only install a missing one (and tests).
    public var claudeUpgrader: ClaudeUpgrader?
    /// pnpm's full path, nil when not found.
    public var pnpm: String?
    /// The environment the tools run in (the login shell's PATH and proxy settings). Git gets only the parts it needs.
    public var env: [String: String]
    public var gitTimeout: Double = 300
    /// `auto-update-apply.sh` (the app's own copy): its `--preflight` runs before the first git call in a folder that was already
    /// there. nil: such a folder cannot be checked, so it is never reused.
    public var preflightScript: String? = Bundle.main.path(forResource: "auto-update-apply", ofType: "sh")
    public var installTimeout: Double = 1800

    public init(
      version: String?, destination: String, recordFile: String, git: String?, pnpm: String?, env: [String: String]
    ) {
      self.version = version
      self.destination = destination
      self.recordFile = recordFile
      self.git = git
      self.pnpm = pnpm
      self.env = env
    }
  }

  public static let publicRepo = "https://github.com/treynortetik-creator/talos"
  public static let publicReleases = "https://github.com/treynortetik-creator/talos/releases/download"
  public static let tagPrefix = "mac-v"
  /// The most the release's source tarball may be (first setup and the updater alike).
  public static let sourceMaxBytes = 400_000_000
  /// The self-contained release archive, also used by the updater.
  public static func sourceArchiveURL(base: String, tag: String) -> String { base + "/" + tag + "/talos-source-" + tag + ".tar.gz" }
  /// The file the archive route leaves in the copy: the commit the app was released from.
  static let commitMarker = ".talos-commit"

  let config: Config
  public init(_ config: Config) { self.config = config }

  /// `mac-v0.1.4` for "0.1.4"; nil for anything that is not a plain release number (a dev build says "dev").
  public static func tag(forVersion v: String?) -> String? {
    guard let v, v.range(of: #"^[0-9]+(\.[0-9]+){1,3}$"#, options: .regularExpression) != nil else { return nil }
    return tagPrefix + v
  }

  /// The git to run: /usr/bin/git only when the Command Line Tools are installed (without them it is a stub that opens an install
  /// dialog), else Homebrew's. nil when none.
  public static func findGit(cltInstalled: Bool, isExecutable: (String) -> Bool) -> String? {
    var candidates = ["/opt/homebrew/bin/git", "/usr/local/bin/git"]
    if cltInstalled { candidates.insert("/usr/bin/git", at: 0) }
    return candidates.first(where: isExecutable)
  }

  /// Whether the Command Line Tools are installed (`xcode-select -p` finds a developer folder).
  public static func commandLineToolsInstalled() -> Bool {
    ProcessRunner.run(["/usr/bin/xcode-select", "-p"], timeout: 10).ok
  }

  /// A refusal for a repository address that is not an allowed https one; nil when it may be used.
  static func urlProblem(_ url: String, allowed: Set<String>) -> String? {
    guard let c = URLComponents(string: url), let scheme = c.scheme?.lowercased(), allowed.contains(scheme) else {
      return "The Talos repository address (\(url)) is not an https address, so Talos will not use it."
    }
    if scheme != "file", (c.host ?? "").isEmpty || c.user != nil || c.password != nil {
      return "The Talos repository address (\(url)) is not a plain https address, so Talos will not use it."
    }
    return nil
  }

  /// The environment git runs in: the owner's PATH and proxy settings, nothing else of theirs. No prompt, no user or system git
  /// config (an `insteadOf` there could turn https into something else), and no GIT_* variable that points git at another repo.
  func gitEnv(_ env: [String: String]) -> [String: String] {
    var e: [String: String] = [
      "HOME": env["HOME"] ?? NSHomeDirectory(), "PATH": env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin",
      "GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "LC_ALL": "C",
      "GIT_ASKPASS": "/usr/bin/false", "SSH_ASKPASS": "/usr/bin/false",
    ]
    for k in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"] {
      if let v = env[k] { e[k] = v }
    }
    return e
  }

  func gitArgs(_ rest: [String]) -> [String] {
    var a = ["-c", "protocol.allow=never"]
    for s in config.allowedSchemes { a += ["-c", "protocol.\(s).allow=always"] }
    return a + ["-c", "advice.detachedHead=false"] + rest
  }

  /// The last lines git or a script said, for a message.
  static func said(_ r: RunResult) -> String {
    let lines = (r.err + "\n" + r.out).split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    return lines.suffix(4).joined(separator: "\n")
  }

  // MARK: run

  /// Whether the Command Line Tools are installed, asked of `xcode-select -p` (it never opens a dialog).
  func toolsPresent() -> Bool { ProcessRunner.run([config.xcodeSelect, "-p"], timeout: 15).ok }

  /// Whether Apple's "Install Command Line Developer Tools" program is running (by name in the process list, never `pkill`/`pgrep -f`).
  static func appleInstallerRunning() -> Bool {
    ProcessRunner.run(["/bin/ps", "-axco", "command"], timeout: 10).out.contains("Install Command Line Developer Tools")
  }

  /// Step 0: the Command Line Tools. Absent: macOS is asked, once, to install them (`xcode-select --install`) and the tools are polled
  /// for until they are there; closing Apple's window, or the timeout, is a failure the owner can retry (which asks again). nil: present.
  private func ensureDeveloperTools(progress: @Sendable (Step, State) -> Void) -> String? {
    if toolsPresent() { return nil }
    _ = ProcessRunner.run([config.xcodeSelect, "--install"], timeout: 30)
    progress(.developerTools, .waiting(AutoSetup.developerToolsPrompt))
    var sawInstaller = false
    let polls = max(1, Int(config.toolsTimeout / max(config.toolsPollInterval, 0.001)))
    for _ in 0..<polls {
      Thread.sleep(forTimeInterval: config.toolsPollInterval)
      if toolsPresent() { return nil }
      if config.installerRunning() { sawInstaller = true } else if sawInstaller {
        // it was on screen and is gone, with no tools: the owner closed it (or it failed)
        if toolsPresent() { return nil }
        return "Apple's install window was closed before the developer tools were installed, so Talos can't go on yet. Press Try again, and click Install when macOS asks."
      }
    }
    return "Apple's developer tools were not installed after \(Int(config.toolsTimeout / 60)) minutes. If macOS asked, click Install and let it finish, then press Try again."
  }

  public func run(progress: @Sendable (Step, State) -> Void = { _, _ in }) -> Result {
    var made = false
    return runCore(progress: progress, madeHere: &made)
  }

  /// `run`, and whether THIS run made the tree: it was cloned or downloaded and verified against the stamped commit here, and put in
  /// place by this run's own rename. false when a folder was already at the destination (reused, whatever its marker says) or another
  /// run put it there first. Only a tree made here may be counted as accepted without the owner's click.
  public func runReportingOrigin(progress: @Sendable (Step, State) -> Void = { _, _ in }) -> (result: Result, madeHere: Bool) {
    var made = false
    let r = runCore(progress: progress, madeHere: &made)
    return (r, made)
  }

  private func runCore(progress: @Sendable (Step, State) -> Void, madeHere: inout Bool) -> Result {
    func fail(_ step: Step, _ message: String) -> Result {
      progress(step, .failed(message))
      return .failed(step: step, message: message)
    }
    var dest = config.destination
    let fm = FileManager.default

    var info = stat()
    let existingCheckout = lstat(dest + "/.git", &info) == 0
    let route = SourceRoute.decide(
      expectedSourceSHA256: config.expectedSourceSHA256, safeGit: config.git ?? config.findGit(toolsPresent()), existingCheckout: existingCheckout)
    let git: String?
    switch route {
    case .archive(let checkoutGit):
      git = checkoutGit
    case .clone:
      progress(.developerTools, .running)
      if let why = ensureDeveloperTools(progress: progress) { return fail(.developerTools, why) }
      progress(.developerTools, .done)
      git = config.git ?? config.findGit(true)
    }

    // 1. which tag, and which commit it names
    progress(.lookup, .running)
    guard let tag = Self.tag(forVersion: config.version) else {
      return fail(
        .lookup,
        "This Talos has no release number (it says \(config.version.map { "\"\($0)\"" } ?? "nothing")), so it can't tell which Talos code to download. "
          + "Install a Talos release, or use Choose… to point at a clone you made yourself.")
    }
    if let why = Self.urlProblem(config.repoURL, allowed: config.allowedSchemes) { return fail(.lookup, why) }
    guard let pinned = config.expectedCommit, Self.isSha(pinned) else {
      return fail(
        .lookup,
        "This build of Talos has no release commit stamped in it (it is a development build), so it won't download code by itself. Use Choose… to point at a clone you made.")
    }
    if config.expectedSourceSHA256 == nil {
      // the git route: GitHub's tag must name the stamped commit
      guard let git else {
        return fail(.developerTools, "Apple's developer tools are installed, but Talos can't find git in them. Press Try again; if it keeps failing, restart this Mac and open Talos again.")
      }
      switch lookupWithGit(git, tag: tag) {
      case .failure(let why): return fail(.lookup, why.description)
      case .success(let sha):
        guard sha == pinned else {
          return fail(
            .lookup,
            "The release \(tag) on GitHub names \(sha.prefix(12)), but this Talos was released from \(pinned.prefix(12)), so Talos did not download it. Nothing was changed.")
        }
      }
    } else if [config.expectedSourceSHA256, config.expectedSetupSHA256].compactMap({ $0 }).contains(where: { !Self.isSha256($0) }) {
      return fail(.lookup, "The source checksum stamped in this Talos is not a SHA-256 value, so Talos won't download its code by itself. Use Choose… to point at a clone you made.")
    }
    progress(.lookup, .done)

    // 2. the code: reuse a whole one at that commit, else fetch into staging and rename
    progress(.clone, .running)
    config.claudeFirst()
    let wanted = (dest as NSString).deletingLastPathComponent
    do { try fm.createDirectory(atPath: wanted, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) } catch {
      return fail(.clone, "Talos couldn't make the folder \(wanted): \(error.localizedDescription). Nothing was changed.")
    }
    // the physical path: the app refuses a recorded clone that has a link in its path
    if let real = realpath(wanted, nil) {
      dest = String(cString: real) + "/" + (dest as NSString).lastPathComponent
      free(real)
    }
    let parent = (dest as NSString).deletingLastPathComponent
    Self.sweepStale(".talos-clone-", in: parent)
    let setup = git == nil ? config.expectedSetupSHA256 : nil
    let keep = Self.keptArchive(in: (config.recordFile as NSString).deletingLastPathComponent, tag: tag, setup: setup != nil)
    dropKeptArchives(but: keep)
    if fm.fileExists(atPath: dest), !config.startOver {
      if let why = existingProblem(dest, git: git, want: pinned, tag: tag) { return fail(.clone, why) }
    } else {
      let staging = parent + "/.talos-clone-" + UUID().uuidString
      func discard() { try? fm.removeItem(atPath: staging) }
      let fresh: String
      let made: String?
      if let sha = config.expectedSourceSHA256 {
        fresh = staging + "/src"
        made = downloadSource(tag: tag, sha256: setup ?? sha, setup: setup != nil, commit: pinned, staging: staging, git: git, keep: keep) { progress(.clone, .loading($0)) }
      } else if let git {
        fresh = staging
        made = cloneWithGit(git, tag: tag, want: pinned, into: staging)
      } else { fresh = staging; made = "Talos can't find git." }
      if let why = made {
        discard()
        return fail(.clone, why)
      }
      if config.startOver, let why = clearPlace(dest, for: fresh, want: pinned, bin: staging) {
        discard()
        return fail(.clone, why)
      }
      if rename(fresh, dest) != 0 {
        let raced = errno == ENOTEMPTY || errno == EEXIST
        let code = errno
        discard()
        guard raced else { return fail(.clone, "Talos couldn't put the download in place at \(dest) (error \(code)). Nothing was kept.") }
        // another run finished first: its copy is used if it is the right one
        if let why = existingProblem(dest, git: git, want: pinned, tag: tag) { return fail(.clone, why) }
      } else {
        madeHere = true  // this run's own verified download is what is at the destination now
        if fresh != staging { discard() }  // the archive's staging folder holds nothing that is needed now
      }
    }
    progress(.clone, .done)

    // 3. the copy is whole
    progress(.verify, .running)
    if let why = AgentFolderSetup.cloneProblem(dest) { return fail(.verify, "The download is incomplete: \(why)") }
    progress(.verify, .done)

    // 4. Claude Code, only when it is missing (Anthropic's installer, pinned; no terminal)
    progress(.claude, .running)
    var env = config.env
    if let up = config.claudeUpgrader {
      if let why = up.ensure(minimum: ClaudeCodeUpgrade.minimum(cloneRoot: dest), say: { progress(.claude, .waiting($0)) }) { return fail(.claude, why) }
      // the scripts below ask `command -v claude`: they must see the one the agent will launch, and nothing else about the PATH changes
      env = ClaudeShim.apply(to: env, claude: up.findClaude(), dir: (config.recordFile as NSString).deletingLastPathComponent + "/claude-shim")
    } else if let found = config.claudeFound, !found() {
      guard let inst = config.claudeInstaller else {
        return fail(.claude, "Claude Code is not installed on this Mac, and Talos has no way to install it here. Press Retry. \(ClaudeCodeUpgrade.lastResort)")
      }
      if let why = inst.run() { return fail(.claude, why) }
    }
    // Claude Code's installer puts it in ~/.local/bin and leaves the PATH alone; the steps below must find it
    if let p = BundledTools.appending(toPath: env["PATH"], dir: (env["HOME"] ?? NSHomeDirectory()) + "/.local/bin") { env["PATH"] = p }
    progress(.claude, .done)

    // 5. what the clone's own installer needs on this Mac, read-only: its dry run is the one list of prerequisites. With no pnpm
    // the packages come from bun, and the installer is told so (TALOS_JS_RUNTIME) so it asks for neither node nor pnpm.
    progress(.prerequisites, .running)
    env["NODE_USE_SYSTEM_CA"] = "1"  // pnpm and bun trust the certificates this Mac trusts too (a company's own, #2506)
    env["TALOS_NO_HOOKS"] = "1"  // the clone's git hook installer runs git; on a Mac without the tools that opens Apple's dialog
    if config.pnpm == nil { env["TALOS_JS_RUNTIME"] = "bun" }
    let check = SetupChildren.shared.run(
      ["/bin/bash", dest + "/install.sh", "--dry-run", "--no-app", "--yes", "--agent-dir", parent + "/preflight-agent"], env: env, cwd: dest,
      timeout: 300)
    switch AgentFolderSetup.createOutcome(status: check.timedOut ? nil : check.status, stderr: check.err) {
    case .done: progress(.prerequisites, .done)
    case .needsUpdate:
      return fail(.prerequisites, "The installer answered something Talos did not expect while checking this Mac (it wanted an update of a folder that is not there).")
    case .wouldChange:
      return fail(.prerequisites, "The installer answered something Talos did not expect while checking this Mac.")
    case .failed(let why), .needsConfirm(let why):
      return fail(.prerequisites, check.timedOut ? "Checking this Mac took too long. Press Retry." : why.replacingOccurrences(of: "Nothing was changed.", with: "Then press Retry. The download is kept."))
    }

    // 6. its JS packages (what install.sh's step 3 runs): pnpm if the Mac has it, else bun (the app's own when nothing else is there)
    progress(.dependencies, .running)
    let installer: [String]
    if let pnpm = config.pnpm {
      installer = [pnpm, "install", "--frozen-lockfile", "--config.confirm-modules-purge=false"]
    } else if let bun = config.bun {
      installer = [bun, "install", "--frozen-lockfile", "--ignore-scripts", "--filter=@talos-app/bridge", "--omit=dev"]  // same as scripts/install-js.sh
    } else {
      return fail(.dependencies, "Neither pnpm nor bun was found, and Talos's packages need one. Press Retry; if it keeps failing, reinstall Talos.")
    }
    let deps = MacProxy.eitherWay(env) { environment in
      if config.pnpm == nil, let bun = config.bun, !fm.fileExists(atPath: dest + "/node_modules"),
        fm.fileExists(atPath: dest + "/scripts/install-bridge.mjs")
      {
        let first = SetupChildren.shared.run(
          [bun, "--no-env-file", "scripts/install-bridge.mjs"], env: environment, cwd: dest, timeout: config.installTimeout)
        if first.ok { return first }
      }
      return SetupChildren.shared.run(installer, env: environment, cwd: dest, timeout: config.installTimeout)
    }
    guard deps.ok else {
      let why = deps.timedOut ? "Installing the packages took too long and was stopped." : "Installing the packages failed.\n\(Self.said(deps))"
      return fail(.dependencies, "\(why) The download is kept; press Retry.")
    }
    progress(.dependencies, .done)

    // 7. the record, last: its presence means everything above passed
    progress(.record, .running)
    if let why = writeRecord(dest) { return fail(.record, why) }
    progress(.record, .done)
    dropKeptArchives()
    return .ok(clone: dest)
  }

  // MARK: pieces

  /// Where the checked archive waits for a second pass. Being there says nothing: it is hashed again before it is used (`downloadSource`).
  static func keptArchive(in folder: String, tag: String, setup: Bool = false) -> String {
    folder + "/.talos-source-" + tag + (setup ? ".tar.xz" : ".tar.gz")
  }

  /// Removes the kept archives (by their name, links never followed), but for `keep`.
  private func dropKeptArchives(but keep: String? = nil) {
    let folder = (config.recordFile as NSString).deletingLastPathComponent
    for name in (try? FileManager.default.contentsOfDirectory(atPath: folder)) ?? []
    where name.hasPrefix(".talos-source-") && (name.hasSuffix(".tar.gz") || name.hasSuffix(".tar.xz")) && folder + "/" + name != keep { unlink(folder + "/" + name) }
  }

  /// Makes room at the destination for `fresh`. What stands there is removed only when it holds nothing but what `fresh` holds and installed
  /// packages; anything else is moved aside and kept. nil: the place is free.
  private func clearPlace(_ dest: String, for fresh: String, want: String, bin: String) -> String? {
    var st = stat()
    guard lstat(dest, &st) == 0 else { return nil }
    let same = (st.st_mode & S_IFMT) == S_IFDIR && Self.sameFiles(dest, fresh, commit: want)
    // removed only after it has left the place, so that a stop half way never leaves half a copy there
    let to = same && bin != fresh ? bin + "/old" : dest + ".old-" + String(Int(Date().timeIntervalSince1970)) + "-" + UUID().uuidString.prefix(4)
    guard rename(dest, to) == 0 else { return "Talos couldn't move the earlier copy at \(dest) away (error \(errno)). Nothing was changed." }
    return nil
  }

  /// `old` has the same files as `fresh`, byte for byte, and git history of nothing but the release's commit.
  private static func sameFiles(_ old: String, _ fresh: String, commit: String) -> Bool {
    guard let a = CodeFileList.lines(of: old, skipping: [".git"]), let b = CodeFileList.lines(of: fresh, skipping: [".git"]), a == b else { return false }
    let refs = old + "/.git/refs"
    guard FileManager.default.fileExists(atPath: old + "/.git") else { return true }
    guard !FileManager.default.fileExists(atPath: old + "/.git/packed-refs"), let names = FileManager.default.enumerator(atPath: refs) else { return false }
    for case let n as String in names where names.fileAttributes?[.type] as? FileAttributeType != .typeDirectory {
      guard (try? String(contentsOfFile: refs + "/" + n, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) == commit else { return false }
    }
    return true
  }

  /// A folder already at the destination: fine when it is a whole copy of this commit (a download's marker or stamp, or git's HEAD);
  /// otherwise it is the owner's to move.
  private func existingProblem(_ dest: String, git: String?, want: String, tag: String) -> String? {
    var head = AgentFolderSetup.downloadCommit(dest)  // a first setup's marker, or the stamp of an update since
    // a folder that was already there is read by git only after the apply script's --preflight (its config, hooks and refs are the
    // owner's or an agent's to write)
    if head == nil, let git, preflightPasses(dest, git: git) {
      let r = ProcessRunner.run(HardenedGit.argv(git: git, checkout: dest, args: ["rev-parse", "HEAD"]), env: hardenedEnv(), timeout: 30)
      if r.ok { head = r.out.trimmingCharacters(in: .whitespacesAndNewlines) }
    }
    if head == want, AgentFolderSetup.cloneProblem(dest) == nil { return nil }
    return "\(dest) already exists, but it is not a whole copy of \(tag). Talos does not delete folders it did not make: move it aside (for example to \(dest).old), then press Retry."
  }

  /// The environment of a git call in a checkout (`HardenedGit.env`: built from nothing but the login PATH, HOME and proxies).
  func hardenedEnv() -> [String: String] { HardenedGit.env(from: config.env) }

  /// `auto-update-apply.sh --preflight` on `dir`: a plain clone with nothing of its own changed. False when it refuses, cannot run, or
  /// there is no script to run. The result file is in a folder made here for it, which is all that is removed.
  func preflightPasses(_ dir: String, git: String) -> Bool {
    guard let script = config.preflightScript, FileManager.default.isReadableFile(atPath: script) else { return false }
    var template = Array((NSTemporaryDirectory() + "talos-preflight.XXXXXX").utf8CString)
    guard mkdtemp(&template) != nil else { return false }
    let tmp = String(cString: template)
    defer { try? FileManager.default.removeItem(atPath: tmp) }
    let r = ProcessRunner.run(
      ["/bin/bash", script, "--preflight", "--checkout", dir, "--result", tmp + "/result.json", "--git", git],
      env: HardenedGit.scriptEnv(from: config.env, git: git, deps: false), timeout: 120)
    return r.ok
  }

  // MARK: with git (the Command Line Tools are installed)

  private func lookupWithGit(_ git: String, tag: String) -> Swift.Result<String, LookupFailure> {
    let ls = MacProxy.eitherWay(config.env) {
      ProcessRunner.run([git] + gitArgs(["ls-remote", "--tags", "--", config.repoURL]), env: gitEnv($0), timeout: config.gitTimeout)
    }
    if ls.timedOut { return .failure(.init("GitHub did not answer in time. Check the network connection, then press Retry. Nothing was changed.")) }
    guard ls.status == 0 else {
      if let why = MacProxy.blocked(ls.err, address: config.repoURL) { return .failure(.init(why)) }
      return .failure(.init("Talos couldn't reach \(config.repoURL) to find \(tag). Check the network connection, then press Retry. Nothing was changed.\n\(Self.said(ls))"))
    }
    var sha: String?
    for line in ls.out.split(separator: "\n") {
      let f = line.split(whereSeparator: { $0 == "\t" || $0 == " " }).map(String.init)
      guard f.count == 2 else { continue }
      if f[1] == "refs/tags/\(tag)^{}" { sha = f[0] } else if f[1] == "refs/tags/\(tag)", sha == nil { sha = f[0] }
    }
    guard let want = sha, Self.isSha(want) else { return .failure(.init(Self.noRelease(tag))) }
    return .success(want)
  }

  /// nil: cloned into `staging`, at the commit the tag names.
  private func cloneWithGit(_ git: String, tag: String, want: String, into staging: String) -> String? {
    let cl = MacProxy.eitherWay(config.env) {
      try? FileManager.default.removeItem(atPath: staging)  // what a first try that was stopped left
      return SetupChildren.shared.run(
        [git] + gitArgs(["clone", "--quiet", "--branch", tag, "--single-branch", "--", config.repoURL, staging]), env: gitEnv($0),
        timeout: config.gitTimeout)
    }
    guard cl.ok else {
      if let why = MacProxy.blocked(cl.err, address: config.repoURL) { return why }
      let why = cl.timedOut ? "The download took too long and was stopped." : "The download failed.\n\(Self.said(cl))"
      return "\(why) Nothing was kept. Check the network connection, then press Retry."
    }
    let head = ProcessRunner.run(HardenedGit.argv(git: git, checkout: staging, args: ["rev-parse", "HEAD"]), env: hardenedEnv(), timeout: 30)
    guard head.ok, head.out.trimmingCharacters(in: .whitespacesAndNewlines) == want else {
      return "The download is not the commit \(tag) names (it changed while Talos was downloading). Nothing was kept. Press Retry."
    }
    return nil
  }

  static func isSha(_ s: String) -> Bool { s.range(of: "^[0-9a-f]{40}$", options: .regularExpression) != nil }
  static func noRelease(_ tag: String) -> String {
    "The Talos repository has no release \(tag), so there is no matching code to download for this version of Talos. Nothing was changed."
  }

  struct LookupFailure: Error, CustomStringConvertible {
    let description: String
    init(_ d: String) { description = d }
  }

  // MARK: the release's own source tarball (the primary route)

  /// nil: `dir` is now a git checkout at `commit` whose files are exactly that commit's tree. (A repository of its own, so `git -C` never
  /// climbs to one above it.)
  private func makeCheckout(at dir: String, commit: String, git: String) -> String? {
    func g(_ args: [String], _ timeout: Double = 120) -> RunResult {
      ProcessRunner.run(HardenedGit.argv(git: git, checkout: dir, args: args), env: hardenedEnv(), timeout: timeout)
    }
    // a `.git` that came out of the tarball would be the repository `git init` reuses, with its own config: none is accepted
    if FileManager.default.fileExists(atPath: dir + "/.git") || (try? FileManager.default.destinationOfSymbolicLink(atPath: dir + "/.git")) != nil {
      return "The download holds a git folder of its own, so Talos did not use it. Nothing was kept."
    }
    // `init` is the one call without --git-dir/--work-tree: with them it would record core.worktree in the new config
    let made = ProcessRunner.run([git] + HardenedGit.hardening + ["init", "--quiet", dir], env: hardenedEnv(), timeout: 120)
    if !made.ok { return "Talos couldn't set up the download as a git checkout.\n\(Self.said(made))\nNothing was kept." }
    let added = g(["remote", "add", "origin", config.repoURL])
    if !added.ok { return "Talos couldn't set up the download as a git checkout.\n\(Self.said(added))\nNothing was kept." }
    // from the repository's address itself, over the allowed protocols only, with no helper or ssh command. Whole history, not
    // --depth 1: a shallow checkout is one the apply script's --preflight refuses (a `.git/shallow` file steers git), so the update
    // could never use it, and a second run of this setup would not reuse it either.
    let f = MacProxy.eitherWay(config.env) {
      SetupChildren.shared.run(
        HardenedGit.fetchArgv(
          git: git, checkout: dir, url: config.repoURL, schemes: config.allowedSchemes.sorted(), options: ["--quiet"],
          refspecs: [commit]),
        env: HardenedGit.env(from: $0), timeout: config.gitTimeout)
    }
    if !f.ok, let why = MacProxy.blocked(f.err, address: config.repoURL) { return why }
    guard f.ok else { return "Talos couldn't fetch the release's commit to check the download against it.\n\(Self.said(f))\nNothing was kept. Check the network connection, then press Retry." }
    // HEAD and the index to the commit, the files untouched
    let r = g(["reset", "--quiet", commit])
    guard r.ok else { return "Talos couldn't set the download to the release's commit.\n\(Self.said(r))\nNothing was kept." }
    // The release leaves build inputs out of the archive. Take only those folders from the commit we already fetched.
    // Use the commit's list, never one from the unpacked files. Don't overwrite any part of the download before comparing it.
    let list = g(["show", commit + ":apps/desktop/scripts/source-omit.txt"])
    let folders = list.out.split(separator: "\n").map(String.init)
    var info = stat()
    guard list.ok, !folders.isEmpty, folders.allSatisfy({
      $0.range(of: "^[a-zA-Z0-9_-]+(/[a-zA-Z0-9_-]+)*$", options: .regularExpression) != nil &&
        lstat(dir + "/" + $0, &info) != 0 && errno == ENOENT
    }), g(["restore", "--worktree", "--"] + folders).ok else {
      return "Talos couldn't finish putting the downloaded files in place. Nothing was kept. Press Retry."
    }
    let st = g(["status", "--porcelain", "--ignored"])
    guard st.ok else { return "Talos couldn't compare the download with the release's commit.\n\(Self.said(st))\nNothing was kept." }
    guard st.stdout.isEmpty else {
      let first = st.out.split(separator: "\n").prefix(3).joined(separator: ", ")
      return "The download is not exactly the release's commit (it differs at: \(first)), so Talos did not use it. Nothing was kept."
    }
    return nil
  }

  static func isSha256(_ s: String) -> Bool { s.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil }

  /// nil: the archive was downloaded over https (curl and tar by full path, no .curlrc, https only, size and time
  /// capped), its sha256 equals the stamped one BEFORE anything was unpacked, and it is unpacked in `staging/src`, made read-only for
  /// everyone else, and marked with the commit. Else why not (nothing is kept by the caller). `keep`: the archive an earlier pass checked and
  /// left there is copied and used instead of a download when the copy has that sha256; one that has not is thrown away.
  private func downloadSource(tag: String, sha256: String, setup: Bool, commit: String, staging: String, git: String?, keep: String, loading: (DownloadProgress) -> Void) -> String? {
    let fm = FileManager.default
    let url = setup ? config.sourceBase + "/" + tag + "/talos-setup-" + tag + ".tar.xz" : Self.sourceArchiveURL(base: config.sourceBase, tag: tag)
    guard let scheme = URLComponents(string: url)?.scheme?.lowercased(), config.allowedSchemes.contains(scheme) else {
      return "The Talos source address (\(url)) is not an https address, so Talos will not use it. Nothing was kept."
    }
    do { try fm.createDirectory(atPath: staging + "/src", withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) } catch {
      return "Talos couldn't make a folder to unpack into: \(error.localizedDescription). Nothing was kept."
    }
    let file = staging + (setup ? "/source.tar.xz" : "/source.tar.gz")
    func hash() -> String? { AutoUpdater.sha256(file) }
    if !takeKept(keep, to: file) || hash() != sha256 {
      unlink(keep)
      unlink(file)
      if let why = fetchSource(url, scheme: scheme, tag: tag, to: file, loading: loading) { return why }
      guard hash() == sha256 else {
        return "The download is not the one this version of Talos was released with (its checksum differs), so Talos did not unpack it. Nothing was kept. Press Retry; if it keeps failing, reinstall Talos."
      }
    }
    let x = ProcessRunner.run([config.tar, "-xf", file, "-C", staging + "/src", "--strip-components", "1"], env: ["PATH": "/usr/bin:/bin"], timeout: 300)
    guard x.ok else { return "The download could not be unpacked.\n\(Self.said(x))\nNothing was kept. Press Retry." }
    // Keep the verified archive for a retry, including a failure to fetch the commit.
    if rename(file, keep) != 0 { unlink(file) }
    if setup, !Self.restoreWeb(in: staging + "/src", from: Bundle.main.bundlePath + "/Contents/Resources/server/web") {
      return "Talos couldn't check some files in the app. Reinstall Talos and try again."
    }
    // A retry over a git checkout must keep using the git updater.
    if let git, let why = makeCheckout(at: staging + "/src", commit: commit, git: git) { return why }
    // nobody but the owner may write what Talos will run
    let m = ProcessRunner.run(["/bin/chmod", "-R", "go-w", staging + "/src"], timeout: 60)
    guard m.ok else { return "Talos couldn't lock the download's permissions.\n\(Self.said(m))\nNothing was kept." }
    // the released files, listed before adding packages or a marker (a list that can't be written does not stop setup)
    if let lists = config.fileLists { CodeFileList.write(of: staging + "/src", commit: commit, into: lists) }
    return git == nil ? markWithCommit(at: staging + "/src", commit: commit) : nil
  }

  /// Only paths named by the verified archive, each checked against the public commit's bytes before recording the tree.
  static func restoreWeb(in tree: String, from web: String) -> Bool {
    let target = tree + "/apps/web/public", list = target + ".sha256"
    guard let text = try? String(contentsOfFile: list, encoding: .utf8), !text.isEmpty, mkdir(target, 0o755) == 0 else { return false }
    do {
      for line in text.split(separator: "\n") {
        let pair = String(line).components(separatedBy: "  ")
        guard pair.count == 2, Self.isSha256(pair[0]), pair[1].range(of: #"^([a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$"#, options: .regularExpression) != nil
        else { return false }
        let file = target + "/" + pair[1]
        try FileManager.default.createDirectory(atPath: (file as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        try FileManager.default.copyItem(atPath: web + "/" + pair[1], toPath: file)
        var info = stat()
        guard lstat(file, &info) == 0, info.st_mode & S_IFMT == S_IFREG, AutoUpdater.sha256(file) == pair[0] else { return false }
      }
      return unlink(list) == 0
    } catch { return false }
  }

  /// Copies the kept archive, a plain file, to `file`: what is hashed and unpacked is the copy, never the file others know the name of.
  private func takeKept(_ kept: String, to file: String) -> Bool {
    var st = stat()
    guard lstat(kept, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_size <= off_t(Self.sourceMaxBytes) else { return false }
    return copyfile(kept, file, nil, copyfile_flags_t(COPYFILE_DATA | COPYFILE_NOFOLLOW | COPYFILE_EXCL)) == 0
  }

  /// The size in the last answer of a server's heads (the ones before it only sent curl on); nil when it names none.
  static func contentLength(_ heads: String) -> Int? {
    var size: Int?
    for line in heads.split(whereSeparator: \.isNewline) {
      if line.hasPrefix("HTTP/") { size = nil }
      let f = line.split(separator: ":", maxSplits: 1)
      if f.count == 2, f[0].lowercased() == "content-length" { size = Int(f[1].trimmingCharacters(in: .whitespaces)) }
    }
    return size
  }

  /// nil: the archive is at `file`, not yet checked.
  private func fetchSource(_ url: String, scheme: String, tag: String, to file: String, loading: (DownloadProgress) -> Void) -> String? {
    var args = [config.curl, "-q", "--proto", "=" + scheme, "-fsSL", "--max-time", String(Int(config.gitTimeout)), "--max-filesize", String(Self.sourceMaxBytes)]
    args += ["--connect-timeout", "20", "--speed-limit", "1", "--speed-time", "20"]  // a line that went dead ends the try, so the page can say so
    if scheme == "https" { args += ["--proto-redir", "=https", "--tlsv1.2"] }
    args += ["-w", "%{http_connect}"]  // the proxy's own answer: with -f curl's words don't say whose 403 it was
    let heads = file + ".heads"
    var told: DownloadProgress?
    let dl = MacProxy.eitherWay(config.env) { env in
      SetupChildren.shared.run(args + ["-D", heads, "-o", file, "--", url], env: ClaudeInstaller.minimalEnv(env), timeout: config.gitTimeout + 30) {
        var st = stat()
        if lstat(file, &st) == 0, let total = (try? String(contentsOfFile: heads, encoding: .utf8)).flatMap(Self.contentLength) {
          let p = DownloadProgress(received: Int(st.st_size), total: total)
          if p.isNews(after: told) { told = p; loading(p) }
        }
        return true
      }
    }
    unlink(heads)
    if dl.timedOut { return "The download took too long and was stopped. Nothing was kept. Check the network connection, then press Retry." }
    guard dl.status == 0 else {
      if let why = MacProxy.blocked(dl.err, proxyAnswer: dl.out.trimmingCharacters(in: .whitespacesAndNewlines), address: url) { return why }
      return "The download of Talos's code failed (\(tag)).\n\(Self.said(dl))\nNothing was kept. Check the network connection, then press Retry."
    }
    return nil
  }

  /// nil: `dir` holds `.talos-commit` (the commit and a newline, read-only) and no `.git` of its own: a repository that came out of the
  /// tarball would be one git runs in, with its own config, so none is accepted.
  private func markWithCommit(at dir: String, commit: String) -> String? {
    let fm = FileManager.default
    if fm.fileExists(atPath: dir + "/.git") || (try? fm.destinationOfSymbolicLink(atPath: dir + "/.git")) != nil {
      return "The download holds a git folder of its own, so Talos did not use it. Nothing was kept."
    }
    let marker = dir + "/" + Self.commitMarker
    unlink(marker)  // a stamp that came in the tarball (or a link) is replaced by the signed app's own
    guard fm.createFile(atPath: marker, contents: Data((commit + "\n").utf8), attributes: [.posixPermissions: 0o444]) else {
      return "Talos couldn't mark the download with its release. Nothing was kept."
    }
    return nil
  }

  /// Folders a run that was ended left behind: ours by name, a day old.
  static func sweepStale(_ prefix: String, in parent: String) {
    let fm = FileManager.default
    for name in (try? fm.contentsOfDirectory(atPath: parent)) ?? [] where name.hasPrefix(prefix) {
      let p = parent + "/" + name
      var st = stat()
      guard lstat(p, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR, st.st_uid == getuid() else { continue }
      if Date().timeIntervalSince1970 - Double(st.st_mtimespec.tv_sec) > 86_400 { try? fm.removeItem(atPath: p) }
    }
  }

  /// Writes `<clone>\n` to the record file through a temp file and a rename, mode 0600. nil on success.
  private func writeRecord(_ clone: String) -> String? {
    let file = config.recordFile
    let dir = (file as NSString).deletingLastPathComponent
    let tmp = dir + "/.checkout." + UUID().uuidString
    do {
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      guard FileManager.default.createFile(atPath: tmp, contents: Data((clone + "\n").utf8), attributes: [.posixPermissions: 0o600]) else {
        return "Talos couldn't write \(tmp)."
      }
      guard rename(tmp, file) == 0 else {
        try? FileManager.default.removeItem(atPath: tmp)
        return "Talos couldn't record the clone in \(file) (error \(errno)). The download is kept; press Retry."
      }
      return nil
    } catch {
      return "Talos couldn't record the clone in \(file): \(error.localizedDescription). The download is kept; press Retry."
    }
  }
}
