import Darwin
import Foundation
import TalosDesktopCore

extension AutoUpdater {
  private var appDest: String { (options.appPath as NSString).deletingLastPathComponent }
  private var stageFolder: String { appDest + "/.Talos.app.stage" }
  private var stageRecord: String { dir + "/app-stage" }

  private var stageID: Data? {
    var st = stat()
    guard lstat(stageFolder, &st) == 0, st.st_mode & S_IFMT == S_IFDIR, st.st_uid == getuid() else { return nil }
    return Data("\(st.st_ino)".utf8)  // not the device: its number can change with a restart
  }

  /// The record permits cleanup only. Neither it nor anything else on disk is accepted as proof of a checked app.
  func discardStagedApp() {
    stagedApp = nil
    guard let id = stageID, Self.fileSize(stageRecord) == id.count, id == FileManager.default.contents(atPath: stageRecord),
      (try? FileManager.default.removeItem(atPath: stageFolder)) != nil else { return }
    unlink(stageRecord)
  }

  private var stageFree: Int {
    (try? FileManager.default.attributesOfFileSystem(forPath: appDest))?[.systemFreeSize] as? Int ?? 0
  }

  /// Leave room on the app's volume for a second bundle as well as the source update. A missing tool, older installer,
  /// another folder in the way or unknown free space just leaves the ordinary install at the press.
  private func reserveStage(_ script: String) -> Bool {
    rmdir(stageFolder)  // only ever an empty one: the power went before the record was written
    guard stageFree >= options.minFreeForSource + 500_000_000,
      FileManager.default.isExecutableFile(atPath: "/usr/sbin/mtree"),
      (try? String(contentsOfFile: script, encoding: .utf8))?.contains("--stage-app) ") == true,
      mkdir(stageFolder, 0o700) == 0 else { return false }
    guard let id = stageID, (try? AtomicFile.write(id, to: stageRecord, mode: 0o600)) != nil else {
      rmdir(stageFolder)
      return false
    }
    return true
  }

  /// Both routes use their usual trusted check script. Only a successful check of this release can give its swap a seal.
  func checkApp(_ m: ReleaseManifest, zip: String, script: String, env: [String: String], info: String? = nil) -> RunResult {
    var argv = ["/bin/bash", script, "--from-release", zip, "--sha256", m.zipSha256, "--team", m.teamId, "--check-only"]
    if let info { argv += ["--print-info", info] }
    let stage = reserveStage(script)
    if stage { argv += ["--stage-app", "--dest", appDest] }
    let start = hooks.awake()
    let result = hooks.run(argv, env, options.checkTimeout)
    guard result.ok else {
      if stage { discardStagedApp() }
      return result
    }
    if stage {
      let prefix = "app-seal "
      let line = result.out.split(separator: "\n").last { $0.hasPrefix(prefix) }
      if let seal = line.map({ String($0.dropFirst(prefix.count)) }), CloneProvisioner.isSha256(seal), stageFree >= options.minFreeForSource {
        stagedApp = (m.zipSha256, seal)
      } else { discardStagedApp() }
    }
    audit("app_checked", ["staged": stagedApp == nil ? "0" : "1", "version": m.version, "ms": "\(Int((hooks.awake() - start) * 1000))"])
    return result
  }
}
