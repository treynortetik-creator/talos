import Darwin
import Foundation
import TalosDesktopCore

/// The update of a Talos code folder that is an unpacked download (no `.git`; `AutoUpdate.isDownloadedCopy`). Same steps as the git
/// route, with the release's source tarball in place of the fetch, and no git or python of this app's own anywhere. `--prepare-archive`
/// unpacks into `<folder>.next` and leaves the folder itself alone; `--swap --archive` renames the folder to `<folder>.previous` and
/// `.next` into its place, installs the app, waits for its healthy report, and only then lets `.previous` go. Without the report both
/// go back. The guard (`--resume`) is the same one.
/// The chain of trust: the signed manifest names the zip's sha256, the zip holds an app signed by our team, and its sealed
/// Info.plist names the tarball's sha256: the same value first setup trusts.
extension AutoUpdater {
  /// What a release that waits needs for the archive route.
  struct ArchivePlan: Equatable {
    var tarball: String
    /// The sha256 the new app's sealed Info.plist names, and the only one the tarball is ever held to.
    var sha256: String
    var tag: String
    /// What `--prepare-archive` digested; the swap moves in only that tree. Set early (`preparedEarly`) or at the press.
    var tree = ""
    var stamp: String?
    /// The digest of the list of files that was written with it.
    var list = ""
    /// The sha256 of the zip that passed `--check-only` in this run of the app. The swap tells install.sh, which then makes the checks once, on
    /// the copy it moves in, and not on the unpacked one as well.
    var checkedZip: String
  }

  /// `.clone`: a git checkout (or anything that is not a download), moved by git as ever. `.archive`: an unpacked download, which
  /// never needs git.
  static func route(for checkout: String) -> SourceRoute {
    AutoUpdate.isDownloadedCopy(checkout) ? .archive(git: nil) : .clone
  }

  /// The commit the code folder holds, asked the way its route allows.
  func codeHead(_ co: String) -> String? {
    Self.route(for: co) == .clone ? git(co, ["rev-parse", "HEAD"])?.lowercased() : AgentFolderSetup.downloadCommit(co)
  }

  /// The environment of the archive modes: nothing of git's. The script cleans it again for itself, and keeps these. TALOS_PYTHON and
  /// TALOS_APP_HOME are for the kit step: on a Mac without Apple's tools the python they name is the only one (the script vets it).
  /// `download`: with the Mac's own proxy, as in `applyEnv`.
  func archiveEnv(download: Bool = false) -> [String: String] {
    let base = download ? MacProxy.adding(to: hooks.env()) : hooks.env()
    var e: [String: String] = ["PATH": BundledTools.appending(toPath: base["PATH"], dir: BundledTools.dir) ?? base["PATH"] ?? "/usr/bin:/bin"]
    for k in ["HOME", "USER", "LOGNAME", "TMPDIR", "TALOS_PYTHON", "TALOS_APP_HOME", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", MacProxy.mark] {
      if let v = base[k] { e[k] = v }
    }
    // the app's own python and the home it stands in, as on the git route: the script takes that python only from inside <TALOS_APP_HOME>/python
    if let py = hooks.appPython() { e.merge([BundledPython.envKey: py, "TALOS_APP_HOME": options.talosHome]) { _, new in new } }
    return e.merging(hooks.testScriptEnv()) { _, new in new }
  }

  /// pnpm and bun by full path, from the same PATH first setup chooses them from (the app's own bun is last on it).
  private func packageTools(_ path: String) -> [String] {
    var out: [String] = []
    for name in ["pnpm", "bun"] {
      let found = path.split(separator: ":").map { $0 + "/" + name }.first { $0.hasPrefix("/") && FileManager.default.isExecutableFile(atPath: $0) }
      if let found { out += ["--" + name, found] }
    }
    return out
  }

  /// One run of an archive mode. `-p`: the script refuses these modes without it. `early`: at low priority, and ended as a group at its limit.
  func runArchive(_ args: [String], timeout: Double, early: Bool = false) -> RunResult {
    let argv = ["/bin/bash", "-p", applyScriptNow()] + args, env = archiveEnv(download: args.first == "--prepare-archive")
    return early ? hooks.runGroup(["/usr/bin/nice", "-n", "10"] + argv, env, timeout) : hooks.run(argv, env, timeout)
  }

  /// nil: the folder is a download with no changes of its own. Otherwise why not, as `preflight` says it for a git checkout.
  func archivePreflight(_ co: String) -> AutoUpdate.Failure? {
    try? FileManager.default.removeItem(atPath: preflightPath)
    let start = hooks.awake()
    let out = runArchive(["--preflight", "--archive", "--checkout", co, "--result", preflightPath], timeout: options.gitTimeout)
    audit("archive_preflight", ["ms": "\(Int((hooks.awake() - start) * 1000))"])
    let res = readResult(preflightPath)
    if out.ok, res?.ok == true {
      dirtyDetail = nil
      return nil
    }
    dirtyDetail = res?.why == AutoUpdate.Failure.dirty.rawValue ? AutoUpdate.dirtyDetail(fromScriptError: out.err) : nil
    audit("preflight_refused", ["exit": "\(out.status)", "why": res?.why ?? "none"].merging(dirtyDetail.map { ["files": $0] } ?? [:]) { a, _ in a })
    return res?.why.flatMap(AutoUpdate.Failure.init(rawValue:)) ?? .checkout
  }

  /// The check of a release for a downloaded copy, after the zip's size and sha256 passed. nil: refused or put off, and said.
  func archivePlan(_ m: ReleaseManifest, _ co: String, zip: String, folder: String, quiet: Bool) -> ArchivePlan? {
    func no(_ why: AutoUpdate.Failure, space: String? = nil) -> ArchivePlan? {
      refuse(m, why, space: space)
      return nil
    }
    // this app's own install.sh: the folder's copy is a file an agent can write, and the release's is inside what is not yet trusted
    guard let install = options.installScript, FileManager.default.fileExists(atPath: install) else { return no(.install) }
    let info = folder + "/app-info.plist"
    var env = archiveEnv()
    env["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
    let r = checkApp(m, zip: zip, script: install, env: env, info: info)
    guard r.ok else {
      audit("app_check_failed", ["exit": "\(r.status)", "timed_out": r.timedOut ? "1" : "0", "said": String(r.err.suffix(300))])
      return no(AutoUpdate.installFailure(exit: r.status), space: AutoUpdate.spaceDetail(fromInstallError: r.err))
    }
    guard let plist = NSDictionary(contentsOfFile: info) else { return no(.notarized) }
    guard plist["CFBundleShortVersionString"] as? String == m.version else {
      audit("app_info_mismatch", ["version": m.version, "what": "version"])
      return no(.identity)
    }
    guard plist["TalosSourceCommit"] as? String == m.gitSha else {
      audit("app_info_mismatch", ["version": m.version, "what": "commit"])
      return no(.commit)
    }
    guard let sum = plist["TalosSourceSHA256"] as? String, CloneProvisioner.isSha256(sum), let tag = CloneProvisioner.tag(forVersion: m.version)
    else { return no(.noSource) }
    switch fetchSource(sha256: sum, tag: tag, folder: folder) {
    case nil: return preparedEarly(m, co, ArchivePlan(tarball: folder + "/source.tar.gz", sha256: sum, tag: tag, checkedZip: m.zipSha256))
    case .fetch?:
      audit("download_failed", ["version": m.version, "what": "source"])
      if quiet { clearAndRetrySoon() } else { fail(AutoUpdate.downloadFailedLine) }
      return nil
    case let why?: return no(why)
    }
  }

  /// A release's source tarball into `folder`, held to the sha256 a signed app names. nil: it is there. `.fetch`: the download did not finish.
  func fetchSource(sha256 sum: String, tag: String, folder: String) -> AutoUpdate.Failure? {
    let free = (try? FileManager.default.attributesOfFileSystem(forPath: folder))?[.systemFreeSize] as? Int
    if let free, free < options.minFreeForSource { return .noSpace }
    let address = CloneProvisioner.sourceArchiveURL(base: options.sourceBase, tag: tag)
    let allowed = options.allowLocalFeed ? ["https", "file"] : ["https"]
    guard let url = URL(string: address), allowed.contains(url.scheme?.lowercased() ?? "") else { return .download }
    let tarball = folder + "/source.tar.gz"
    guard hooks.download(url, tarball, CloneProvisioner.sourceMaxBytes, options.downloadTimeout, { _ in }) else { return .fetch }
    return Self.sha256(tarball) == sum ? nil : .sha256
  }

  /// `--prepare-archive`: the release's code, built beside the folder. Nothing of the folder moves.
  /// A plan that has a tree already names it: the script keeps DIR.next only when it still is exactly that tree with that list, and builds it again otherwise.
  func unpackBeside(
    _ co: String, _ plan: ArchivePlan, commit: String, version: String, early: Bool = false
  ) -> (out: RunResult, res: AutoUpdate.Result?) {
    try? FileManager.default.removeItem(atPath: preparePath)
    let stamp = early ? "save" : plan.stamp
    let reuse = plan.tree.isEmpty ? [] : ["--tree-sha256", plan.tree, "--list-sha256", plan.list]
    let out = runArchive(
      [
        "--prepare-archive", "--checkout", co, "--tarball", plan.tarball, "--sha256", plan.sha256, "--commit", commit,
        "--tag", plan.tag, "--version", version, "--result", preparePath,
      ] + reuse + (stamp.map { ["--tree-stamp", $0] } ?? []) + packageTools(archiveEnv()["PATH"] ?? ""),
      timeout: early ? min(options.prepareTimeout, Self.earlyLimit) : options.prepareTimeout, early: early)
    return (out, readResult(preparePath))
  }

  /// How long the early build may take: the release is offered only after it. A Mac that needs longer (a slow network) builds at the press.
  static let earlyLimit: Double = 120

  /// The slow half of the prepare before anybody waits for it: `.next` is built as part of the check, before the release is offered, so a press
  /// never finds the updater's queue taken by it. The press runs the same prepare as ever and names this tree. Nothing depends on this run: when
  /// it cannot be made, or fails, the log has it and the press builds the folder.
  private func preparedEarly(_ m: ReleaseManifest, _ co: String, _ plan: ArchivePlan) -> ArchivePlan {
    func skip(_ why: String) -> ArchivePlan {
      audit("prepare_early_skipped", ["version": m.version, "why": why])
      return plan
    }
    guard catchup == nil, catchupOffer == nil, catchupBackoff == nil else { return skip("catchup") }  // its own `.next` may be waiting
    guard !once else { return skip("pressed") }  // somebody pressed Install this update and waits: a build that runs into its limit would cost them that time
    var st = stat()
    guard lstat(co + ".next", &st) != 0 || nextIsOurs(co) else { return skip("not_ours") }  // the press sets such a folder aside; a check moves nothing
    guard !FileManager.default.fileExists(atPath: co + "/apps/relay/dist/index.js") else { return skip("own_relay") }  // the script reuses none there
    if let free = hooks.freeMemory(), free < UpdateMemory.floor { return skip("memory") }
    if let free = diskFree(), free < options.minFreeForSource { return skip("no_space") }
    let (out, res) = unpackBeside(co, plan, commit: m.gitSha, version: m.version, early: true)
    try? FileManager.default.removeItem(atPath: preparePath)
    guard out.ok, res?.ok == true, let tree = res?.tree_sha256, let list = res?.list_sha256 else {
      discardFailed(co, out, res)
      audit("prepare_early_failed", ["version": m.version, "why": out.timedOut ? "time" : res?.why ?? "exit_\(out.status)"])
      return plan
    }
    audit("prepared_early", ["version": m.version])
    var done = plan
    (done.tree, done.list) = (tree, list)
    done.stamp = res?.tree_stamp
    return done
  }

  /// A `.next` no waiting release needs: built before a restart of the app, or updates are off. Never one of a catch-up.
  func discardUnusedNext() {
    if case .applying = phase { return }  // switching off cannot take either folder from a running swap
    discardStagedApp()
    guard catchup == nil, catchupOffer == nil, catchupBackoff == nil, let co = hooks.checkout(), Self.route(for: co) != .clone else { return }
    discardNext(co)
  }

  // MARK: the prepare, the swap and the way back

  /// The git route's `prepare`, for a download: the new tree is built beside the folder. Nothing of the folder moves.
  func prepareArchive(_ r: Ready, owner: String?) {
    let m = r.manifest
    guard var plan = r.archive else { return refuseApply(m, .install) }
    func refused(_ why: AutoUpdate.Failure) {
      discardNext(r.checkout)  // built early, and nothing moves it in now
      refuseApply(m, why)
    }
    guard stageScript(for: r.checkout) else {
      discardNext(r.checkout)
      keepZipForRetry(m)
      return refuseWrite(m, r.checkout)
    }
    if let why = archivePreflight(r.checkout) { return refused(why) }
    guard let head = AgentFolderSetup.downloadCommit(r.checkout) else { return refused(.checkout) }
    for f in [resultPath, preparePath] { try? FileManager.default.removeItem(atPath: f) }
    var p = AutoUpdate.Pending(
      version: m.version, old_version: options.appVersion ?? "", checkout: r.checkout, old_ref: head, old_head: head, helper_pid: 0,
      started_at: ISOTime.string(hooks.wall()))
    p.commit = m.gitSha
    p.archive = true
    if skipsMainGates { p.setup_unfinished = true }
    guard writePending(p) else { return refused(.install) }
    phase = .final(r, QuietWait(), owner: owner, ref: head)
    let start = hooks.awake()
    let (out, res) = unpackBeside(r.checkout, plan, commit: m.gitSha, version: m.version)
    guard out.ok, res?.ok == true, let tree = res?.tree_sha256 else {
      discardFailed(r.checkout, out, res)
      removePending()
      phase = .idle(next: nextCheck(r.checkedAt))
      return refuseApply(m, res?.why.flatMap(AutoUpdate.Failure.init(rawValue:)) ?? (out.timedOut ? .deps : .checkout))
    }
    (plan.tree, plan.list) = (tree, res?.list_sha256 ?? "")
    if res?.reused != true { plan.stamp = nil }
    var ready = r
    ready.archive = plan
    phase = .final(ready, QuietWait(), owner: owner, ref: head)
    audit("prepared", [
      "version": m.version, "commit": String(m.gitSha.prefix(12)), "route": "archive", "early": res?.reused == true ? "1" : "0",
      "ms": "\(Int((hooks.awake() - start) * 1000))",
    ])
    startFinalLooks()  // an Update now does not wait a whole quiet poll for its last look (AutoUpdaterLooks.swift)
  }

  func archiveSwapArgv(_ r: Ready, _ plan: ArchivePlan) -> [String] {
    let m = r.manifest
    return [
      "/bin/bash", "-p", scriptPath, "--swap", "--archive", "--checkout", r.checkout, "--commit", m.gitSha, "--version", m.version,
      "--tree-sha256", plan.tree, "--zip", r.zip, "--sha256", m.zipSha256, "--checked-sha256", plan.checkedZip, "--team", m.teamId, "--dest", r.dest, "--result", resultPath,
      "--health-file", healthPath(m.version), "--health-wait", String(Int(options.healthWait)),
    ]
  }

  /// The inode of the `.next` the script made last (it writes this before it unpacks, and removes it once the folder has moved in).
  var nextRecordPath: String { dir + "/next-folder" }

  /// `.next` is the very folder the script made, whole or half deleted. Any other folder of that name is somebody's own.
  func nextIsOurs(_ co: String) -> Bool {
    var st = stat()
    guard lstat(co + ".next", &st) == 0, st.st_mode & S_IFMT == S_IFDIR, st.st_uid == getuid(),
      let d = FileManager.default.contents(atPath: nextRecordPath), d.count < 32
    else { return false }
    return String(decoding: d, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) == "\(st.st_ino)"
  }

  /// A run of the script holds the lock now: one can outlive the app that started it. Read as the script reads it (`take_lock`).
  var applyAtWork: Bool {
    guard let d = FileManager.default.contents(atPath: dir + "/apply.lock"), d.count < 32,
      let pid = Int32(String(decoding: d, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)), pid > 1
    else { return false }
    return ProcessInspect.snapshot(pid)?.argv.contains { $0.contains("auto-update-apply.sh") } == true
  }

  /// The unpacked next release, when nothing is going to move it in: only the updater's own, and never under a run that may be filling it.
  func discardNext(_ co: String) {
    guard nextIsOurs(co), !applyAtWork else { return }
    guard (try? FileManager.default.removeItem(atPath: co + ".next")) != nil else { return }  // half deleted: the record stays, so the rest can go later
    try? FileManager.default.removeItem(atPath: nextRecordPath)
  }

  /// After a prepare that failed. `stopped`: another run was at work, and the folder is that one's; the next check looks again.
  private func discardFailed(_ co: String, _ out: RunResult, _ res: AutoUpdate.Result?) {
    if out.timedOut || res?.why != AutoUpdate.Failure.stopped.rawValue { discardNext(co) }
  }

  /// The way back for a download: the folder that was moved aside is the folder again. True: it holds what it held before.
  func restoreArchive(_ co: String, to head: String) -> Bool {
    discardNext(co)
    if AgentFolderSetup.downloadCommit(co) == head {
      audit("restore_not_needed")
      return true
    }
    let r = runArchive(["--restore", "--archive", "--checkout", co, "--result", dir + "/restore.json"], timeout: 900)
    audit("restore", ["ok": r.ok ? "1" : "0", "exit": "\(r.status)"])
    return r.ok && AgentFolderSetup.downloadCommit(co) == head
  }

  /// After a healthy update (the swap does this itself; this covers a swap that was cut before it got there).
  func cleanupArchive(_ co: String) {
    let r = runArchive(["--cleanup", "--archive", "--checkout", co, "--result", dir + "/cleanup.json"], timeout: 300)
    audit("previous_cleanup", ["ok": r.ok ? "1" : "0", "exit": "\(r.status)"])
    try? FileManager.default.removeItem(atPath: dir + "/cleanup.json")
  }
}
