import Foundation
import TalosDesktopCore

/// The launch catch-up (AutoUpdaterCatchup.swift) of a code folder without git: a version installed by hand brings only the app. The app's own
/// source tarball, held to the sha256 sealed in this signed app, goes the update's way: unpacked beside the folder, moved in by the same
/// renames, and kept or put back by the catch-up's proof. The app itself stays as it is.
extension AutoUpdater {
  /// The folder is a download of an older version than this app. Only forward: the same or a newer one is never moved.
  func archiveBehind(_ co: String) -> Bool {
    guard let commit = options.bundledCommit?.lowercased(), Self.isCommit(commit), let app = options.appVersion,
      !AutoUpdate.isTranslocated(options.appPath), Self.route(for: co) != .clone, let head = AgentFolderSetup.downloadCommit(co), head != commit,
      // first setup's mark names no version; a release's package.json always does
      let d = FileManager.default.contents(atPath: co + "/package.json"),
      let have = (try? JSONSerialization.jsonObject(with: d) as? [String: Any])?["version"] as? String
    else { return false }
    return ReleaseManifest.compare(have, app).map { $0 < 0 } ?? false
  }

  /// What a check says instead of "up to date". Any thread.
  func agentCodeBehind() -> Bool { hooks.checkout().map(archiveBehind) ?? false }

  /// Finish update with no run waiting (its tries are used up, or it failed): a new one, on the owner's press.
  func archiveCatchupRun() -> CatchupRun? {
    guard case .idle = phase, catchup == nil, let commit = options.bundledCommit?.lowercased(), let co = hooks.checkout(), archiveBehind(co),
      let head = codeHead(co)
    else { return nil }
    var run = CatchupRun(
      checkout: co, head: head, commit: commit, ref: head, key: commit + "|" + head, wait: QuietWait(since: hooks.awake()),
      owner: hooks.ownerActivity())
    run.archive = true
    return run
  }

  /// A move cut off before it was whole (there may be no folder at all) is put back first; nothing had been restarted yet. False: it could not be.
  func archiveCatchupMend(version: String) -> Bool {
    guard let p = catchupPendingRecord(), let co = p["checkout"], p["moved"] == nil, let old = p["old_head"] else { return true }
    // a folder on any other version was brought there since: the record is old news
    let ours = AgentFolderSetup.downloadCommit(co).map { $0 == old || $0 == p["commit"] } ?? true
    guard !ours || (stageScript(for: co) && restoreArchive(co, to: old)) else {
      let line = AutoUpdate.notPutBackLine(version)
      fail(line, why: .stopped)
      sayOnce("catchup|unmix|" + (p["key"] ?? ""), line)
      return false
    }
    catchupClearPending()
    return true
  }

  /// The first quiet moment downloads and unpacks beside the folder, which takes minutes; the next one moves it in and restarts.
  func archiveCatchupMove(_ run: CatchupRun, now: Double) {
    let version = options.appVersion ?? ""
    setStatus(.preparing(version: version))
    guard stageScript(for: run.checkout) else { return catchupTransient(run.key, .install, beforeMove: true) }
    if let why = archivePreflight(run.checkout) { return catchupTransient(run.key, why, beforeMove: true) }
    guard let tree = run.tree else {
      var r = run
      r.wait = QuietWait(since: now)
      switch archiveCatchupUnpack(run, version: version) {
      case .success(let t):
        r.tree = t
        catchup = r
        if !run.byOwner { setStatus(.finishUpdate(version: version)) }
      case .failure(.lowSpace):
        audit("catchup_offered", ["why": "no_space"])
        catchup = nil
        if hooks.settings().on { catchupBackoff = r; catchupRetryAt = now + Self.catchupRetryEvery } else { catchupOffer = r }
        return needsRoom(version)
      case .failure(.failed(let why)): catchupTransient(run.key, why, beforeMove: true)
      }
      return
    }
    guard catchupWritePending(run) else { return catchupTransient(run.key, .install, beforeMove: true) }  // before anything moves
    try? FileManager.default.removeItem(atPath: preparePath)
    let out = runArchive(
      [
        "--move-in", "--archive", "--checkout", run.checkout, "--commit", run.commit, "--version", version, "--tree-sha256", tree,
        "--result", preparePath,
      ], timeout: options.prepareTimeout)
    let res = readResult(preparePath)
    guard out.ok, res?.ok == true, catchupWritePending(run, moved: true) else {
      let back = restoreArchive(run.checkout, to: run.head)
      return catchupTransient(
        run.key, res?.why.flatMap(AutoUpdate.Failure.init(rawValue:)) ?? .checkout, line: back ? nil : AutoUpdate.notPutBackLine(version),
        clearPending: back)
    }
    noteKitWarning(res, version: version)
    catchupProve(run, now: now)
  }

  private enum Refused: Error {
    case lowSpace  // Only the space check before the download can wait without spending a try.
    case failed(AutoUpdate.Failure)
  }

  /// The digest of the app's own code, downloaded, checked and unpacked beside the folder.
  private func archiveCatchupUnpack(_ run: CatchupRun, version: String) -> Result<String, Refused> {
    guard let sum = options.bundledSourceSHA256, CloneProvisioner.isSha256(sum), let tag = CloneProvisioner.tag(forVersion: version) else {
      return .failure(.failed(.noSource))
    }
    let folder = dir + "/" + version
    try? FileManager.default.removeItem(atPath: folder)
    defer { try? FileManager.default.removeItem(atPath: folder) }
    guard (try? FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])) != nil
    else { return .failure(.failed(.install)) }
    if let why = fetchSource(sha256: sum, tag: tag, folder: folder) { return .failure(why == .noSpace ? .lowSpace : .failed(why)) }
    let plan = ArchivePlan(tarball: folder + "/source.tar.gz", sha256: sum, tag: tag, checkedZip: "")  // the app is in place: no zip
    let (out, res) = unpackBeside(run.checkout, plan, commit: run.commit, version: version)
    guard out.ok, res?.ok == true, let tree = res?.tree_sha256 else {
      return .failure(.failed(res?.why.flatMap(AutoUpdate.Failure.init(rawValue:)) ?? (out.timedOut ? .deps : .checkout)))
    }
    return .success(tree)
  }
}
