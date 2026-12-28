import Foundation
import TalosDesktopCore

/// The list of an unpacked release's files, as `list_files` of auto-update-apply-archive.sh writes it and `local_changes` reads it:
/// `<folder>/<commit>`, a line `<sha256> <path>` per file and `other <path>` for anything that is neither file nor folder;
/// `node_modules` is not looked into. First setup writes it, so the first update can already tell the person's changes apart.
enum CodeFileList {
  /// False: nothing was written (the update then keeps the old folder, as for any folder without a list).
  @discardableResult
  static func write(of tree: String, commit: String, into folder: String) -> Bool {
    guard let lines = Self.lines(of: tree, skipping: [".git"]) else { return false }
    do {
      try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      try AtomicFile.write(Data((lines.joined(separator: "\n") + "\n").utf8), to: folder + "/" + commit, mode: 0o600)
    } catch { return false }
    return true
  }

  /// The list itself, sorted. `skipping`: names at the top of the tree that are left out. nil: something could not be read.
  static func lines(of tree: String, skipping: Set<String> = []) -> [String]? {
    guard let names = FileManager.default.enumerator(atPath: tree) else { return nil }
    var lines: [String] = []
    while let rel = names.nextObject() as? String {
      let type = names.fileAttributes?[.type] as? FileAttributeType
      if skipping.contains(rel) {
        if type == .typeDirectory { names.skipDescendants() }
        continue
      }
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
        return nil
      }
    }
    return lines.sorted()
  }
}
