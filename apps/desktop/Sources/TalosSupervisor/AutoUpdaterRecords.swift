import Foundation
import TalosDesktopCore

/// The updater's small records on disk (split from AutoUpdater.swift to keep that file under its size limit).
extension AutoUpdater {
  func writePending(_ p: AutoUpdate.Pending) -> Bool {
    guard let d = try? JSONEncoder().encode(p) else { return false }
    return (try? AtomicFile.write(d, to: pendingPath, mode: 0o600)) != nil
  }

  func readPending() -> AutoUpdate.Pending? {
    guard let d = FileManager.default.contents(atPath: pendingPath), d.count < 8192 else { return nil }
    return try? JSONDecoder().decode(AutoUpdate.Pending.self, from: d)
  }

  /// The swap went through but its kit step said something (#1893: the kit release was not made, or it is sealed with other content): a warning row.
  func noteKitWarning(_ result: AutoUpdate.Result?, version: String) {
    if let w = result?.kit_warning, !w.isEmpty { audit("kit_warning", ["level": "warn", "version": version, "why": w]) }
  }

  /// The same warning as a second plain line to the owner, after the "updated" line, without the raw reason (that stays in the audit row).
  func sayKitWarning(_ result: AutoUpdate.Result?, version: String) {
    if let w = result?.kit_warning, !w.isEmpty { hooks.post(AutoUpdate.kitWarningLine(version, warning: w)) }
  }

  /// A pending update names this very version and its health file is not written: the gate still decides, so the SDK's give-up is not answered by a fall-back (R1-2).
  public func healthGateOpen() -> Bool {
    guard let v = options.appVersion, let p = readPending(), ReleaseManifest.compare(p.version, v) == 0 else { return false }
    return !FileManager.default.fileExists(atPath: healthPath(v))
  }

  func removePending() {
    try? FileManager.default.removeItem(atPath: pendingPath)
    disarmGuard()
  }

  func readResult(_ path: String) -> AutoUpdate.Result? {
    FileManager.default.contents(atPath: path).flatMap { $0.count < 4096 ? $0 : nil }
      .flatMap { try? JSONDecoder().decode(AutoUpdate.Result.self, from: $0) }
  }

  /// The new bridge's own reason for not starting, when it left one for this update (`AutoUpdate.startFailure`).
  private func startFailure(_ p: AutoUpdate.Pending) -> String? {
    AutoUpdate.startFailure(FileManager.default.contents(atPath: options.talosHome + "/start-failed.json"), pending: p)
  }

  /// The audit row's cause of a failed update: the reason the bridge gave, not a bare `unhealthy`.
  func failureCause(_ p: AutoUpdate.Pending, _ why: AutoUpdate.Failure) -> String {
    (why == .unhealthy ? startFailure(p).map { "bridge_start: " + $0 } : nil) ?? why.rawValue
  }

  /// The line for a version the health gate rolled back, with the cause behind Details, and the bridge's own reason when it left one.
  /// With none, an agent that was down before the update is the cause.
  func failUnhealthy(_ line: String, _ p: AutoUpdate.Pending) {
    let reason = startFailure(p)
    if p.agent_was_down == true, reason == nil {
      return setStatus(.failed(line: line, logPath: logPathForOwner, cause: AutoUpdate.agentWasDownCause))
    }
    fail(line, why: .unhealthy, detail: reason)
  }

  /// Version to when it last failed (wall seconds).
  func failedRecord() -> [String: Double] {
    guard let d = FileManager.default.contents(atPath: failedPath), d.count < 16_384,
      let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    else { return [:] }
    return o.compactMapValues { ($0 as? NSNumber)?.doubleValue }
  }

  func noteFailed(_ version: String) {
    var r = failedRecord()
    r[version] = hooks.wall()
    if r.count > 20 { r = [version: r[version]!] }
    if let d = try? JSONSerialization.data(withJSONObject: r, options: [.sortedKeys]) {
      try? AtomicFile.write(d, to: failedPath, mode: 0o600)
    }
  }

  /// Versions the health gate rolled back, to when (wall seconds): skipped for `AutoUpdate.skipFor`, then tried once more.
  func skippedVersions() -> [String: Double] {
    guard let d = FileManager.default.contents(atPath: skippedPath), d.count < 16_384,
      let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    else { return [:] }
    return o.compactMapValues { ($0 as? NSNumber)?.doubleValue }
  }

  func skip(_ version: String) {
    var s = skippedVersions()
    s[version] = hooks.wall()
    if s.count > 20 { s = [version: s[version]!] }
    if let d = try? JSONSerialization.data(withJSONObject: s, options: [.sortedKeys]) {
      try? AtomicFile.write(d, to: skippedPath, mode: 0o600)
    }
  }

  func diskFree() -> Int? {
    (try? FileManager.default.attributesOfFileSystem(forPath: options.talosHome))?[.systemFreeSize] as? Int
  }

  /// Before the download, the next check can try again. After it, the caller records the failure.
  func needsRoom(_ version: String, bytes: Int? = nil, detail: String? = nil) {
    let need = ToolsSpace.gb(Int64(bytes ?? options.minFreeForSource) + 99_999_999)
    let free = diskFree().map { " Your Mac has \(ToolsSpace.gb(Int64($0))) GB free." } ?? ""
    let amount = detail ?? "it needs about \(need) GB"
    let line = "Talos couldn't update because \(amount) of free space.\(free) Free up some space, then try again."
    fail(line, why: .noSpace)
    sayOnce(version + "|no_space", line)
  }

  /// A failed release: said once per version and reason, and not tried again for a day.
  func refuse(_ m: ReleaseManifest, _ why: AutoUpdate.Failure, space: String? = nil) {
    audit("refused", ["version": m.version, "why": why.rawValue])
    noteFailed(m.version)
    if why == .noSpace { return needsRoom(m.version, detail: space) }
    let line = AutoUpdate.failedLine(m.version, why: why, old: options.appVersion ?? "this version", detail: space)
    fail(line, why: why, detail: why == .dirty ? dirtyDetail : nil)
    sayOnce(m.version + "|" + why.rawValue, line)
  }

  /// Talos runs from a system folder. Each launch moves it to the owner's Applications folder (`AppMover`); when that folder is closed to
  /// Talos, the line says who can help. Not kept as a failed release: once Talos has moved, the next check goes on.
  func refuseLocation(_ m: ReleaseManifest) {
    let folder = AppLocation.destinationFolder(home: NSHomeDirectory())
    let closed = FileManager.default.fileExists(atPath: folder) && !FileManager.default.isWritableFile(atPath: folder)
    audit("refused", ["version": m.version, "why": AutoUpdate.Failure.location.rawValue])
    let line = closed
      ? AppMoveCopy.noWriteFromSystemFolder(folder)
      : AutoUpdate.failedLine(m.version, why: .location, old: options.appVersion ?? "this version")
    fail(line, why: .location)
    sayOnce(m.version + "|" + AutoUpdate.Failure.location.rawValue, line)
  }

  /// The updater's own folder took no file (`writeError`): a full disk and a folder that is closed to Talos are said as what they are.
  /// Nothing was downloaded or moved, so the next check tries again.
  func refuseWrite(_ m: ReleaseManifest, _ co: String) {
    guard let e = writeError else { return refuse(m, .install) }
    audit("write_failed", ["version": m.version, "why": "\((e as NSError).domain) \((e as NSError).code)"])
    if AppMover.isOutOfSpace(e) { return needsRoom(m.version, bytes: m.size + (Self.route(for: co) == .clone ? 0 : options.minFreeForSource)) }
    guard AppMover.isNoPermission(e) else { return refuse(m, .install) }
    let folder = FileManager.default.fileExists(atPath: dir) ? dir : options.talosHome
    let line = AutoUpdate.noAccessLine((folder as NSString).abbreviatingWithTildeInPath)
    fail(line, why: .install, detail: e.localizedDescription)
    sayOnce(m.version + "|no_access", line)
  }

  /// A line said once per key (a check runs about every hour); the log has every one.
  func sayOnce(_ key: String, _ line: String) {
    var said = (FileManager.default.contents(atPath: saidPath).flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]
    if said[key] != nil || !saidHere.insert(key).inserted { return }
    said[key] = ISOTime.string(hooks.wall())
    if said.count > 50 { said = [key: said[key]!] }
    if let d = try? JSONSerialization.data(withJSONObject: said, options: [.sortedKeys]) {
      try? AtomicFile.write(d, to: saidPath, mode: 0o600)
    }
    (hooks.postKept ?? hooks.post)(line)
  }

  /// The checkout back where it was (`--restore`), its packages installed again.
  func restore(_ r: Ready, ref: String) {
    // nothing of a downloaded folder moved yet, and the next release beside it stays for the next try, which looks whether it is still the same
    if r.archive != nil { return removePending() }
    let out = runApply(
      ["--restore", "--checkout", r.checkout, "--commit", r.manifest.gitSha, "--to", ref, "--repo-url", options.repoURL, "--release-version", r.manifest.version, "--result", dir + "/restore.json"], deps: true,
      timeout: options.prepareTimeout)
    audit("restore", ["ok": out.ok ? "1" : "0", "exit": "\(out.status)"])
    // called only while this process owns the record; one that could not be put back stays, and the next look settles it
    if out.ok { removePending() }
  }

  func refuseApply(_ m: ReleaseManifest, _ why: AutoUpdate.Failure) {
    if readPending() == nil { keepZipForRetry(m) }
    audit("apply_refused", ["version": m.version, "why": why.rawValue])
    noteFailed(m.version)
    if why == .noSpace { return needsRoom(m.version) }
    let line = AutoUpdate.failedLine(m.version, why: why, old: options.appVersion ?? "this version")
    fail(line, why: why, detail: why == .dirty ? dirtyDetail : nil)
    sayOnce(m.version + "|" + why.rawValue, line)
  }
}
