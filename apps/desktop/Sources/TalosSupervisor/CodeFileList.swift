import Foundation
import TalosDesktopCore

/// The list of an unpacked release's files, as `list_files` of auto-update-apply-archive.sh writes it and `local_changes` reads it:
/// `<folder>/<commit>`, a line `<sha256> <path>` per file and `other <path>` for anything that is neither file nor folder;
/// `node_modules` is not looked into. First setup writes it, so the first update can already tell the person's changes apart.
enum CodeFileList {
  /// False: nothing was written (the update then keeps the old folder, as for any folder without a list).
  @discardableResult
  static func write(of tree: String, commit: String, into folder: String) -> Bool {
    let fm = FileManager.default
    guard let names = fm.enumerator(atPath: tree) else { return false }
    var lines: [String] = []
    while let rel = names.nextObject() as? String {
      let type = names.fileAttributes?[.type] as? FileAttributeType
      if (rel as NSString).lastPathComponent == "node_modules" {
        if type == .typeDirectory { names.skipDescendants() }
        continue
      }
      if type == .typeDirectory { continue }
      if type != .typeRegular {
        lines.append("other " + rel)
      } else if let sum = AutoUpdater.sha256(tree + "/" + rel) {
        lines.append(sum + " " + rel)
      } else {
        return false
      }
    }
    do {
      try fm.createDirectory(atPath: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      try AtomicFile.write(Data((lines.sorted().joined(separator: "\n") + "\n").utf8), to: folder + "/" + commit, mode: 0o600)
    } catch { return false }
    return true
  }
}
