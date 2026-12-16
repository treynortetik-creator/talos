import Foundation
import TalosDesktopCore

/// The release keys the updater trusts: the pinned ones, and what verified rotations added or retired (`keys.json`).
extension AutoUpdater {
  var keysPath: String { dir + "/keys.json" }

  /// The keys trusted now: the pinned ones, plus what verified rotations added, minus every kid retired. Only a build that pins at
  /// least one key gets here.
  func keyring() -> ReleaseKeyring {
    var stored = ReleaseKeyring(keys: [], retired: [])
    if let d = FileManager.default.contents(atPath: keysPath), d.count < 65_536,
      let r = try? JSONDecoder().decode(ReleaseKeyring.self, from: d)
    {
      stored = r
    }
    var all = options.keys
    for k in stored.keys where !all.contains(where: { $0.kid == k.kid }) && ReleaseKey.kid(of: k.publicKey) == k.kid { all.append(k) }
    let retired = Set(stored.retired)
    return ReleaseKeyring(keys: all.filter { !retired.contains($0.kid) }, retired: retired.sorted())
  }

  func saveKeyring(_ k: ReleaseKeyring) {
    guard !k.keys.isEmpty, let d = try? JSONEncoder().encode(k) else { return }
    do {
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      try AtomicFile.write(d, to: keysPath, mode: 0o600)
      audit("keys_updated", ["keys": k.keys.map(\.kid).joined(separator: ","), "retired": k.retired.joined(separator: ",")])
    } catch {
      audit("keys_not_written")
    }
  }
}
