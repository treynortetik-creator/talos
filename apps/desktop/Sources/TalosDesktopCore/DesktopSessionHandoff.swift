import Foundation

/// The bridge's hand-off of Main's new session id to this app (docs/desktop-settings-handoff.md). With Main on the SDK there is no pane to report
/// the id, so the bridge leaves `<Talos home>/desktop-session-handoff.json` (written whole and atomically, newer replaces older) and the app
/// adopts it. Like `DesktopHandoff`, the app only reads it: it takes the file aside, reads it, applies it and deletes it; it never writes it.
public enum DesktopSessionHandoff {
  public static let fileName = "desktop-session-handoff.json"
  /// Where the file waits while it is read. A crash between the rename and the delete leaves it here, and the next look finishes it.
  public static let takenName = "desktop-session-handoff.json.taken"

  public struct Handoff: Equatable, Sendable {
    public var id: String
    /// Ids Main left, oldest first (the bridge's own list; the app merges it into its own).
    public var previousIds: [String]
    /// The id whose conversation file the bridge has seen on disk; nil, or equal to `id`.
    public var conversationSeen: String?
    /// When the bridge wrote it (ISO 8601, text as given; it parses).
    public var at: String
  }

  /// What one taken file was: a valid hand-off, or a file that must not be applied (the caller audits it).
  public enum Taken: Equatable, Sendable {
    case handoff(Handoff)
    case bad
  }

  public static func path(talosHome: String) -> String { talosHome + "/" + fileName }
  static func takenPath(talosHome: String) -> String { talosHome + "/" + takenName }

  public static func isPending(talosHome: String) -> Bool {
    let fm = FileManager.default
    return fm.fileExists(atPath: path(talosHome: talosHome)) || fm.fileExists(atPath: takenPath(talosHome: talosHome))
  }

  /// A lowercase UUID in its canonical 36-character form: the one spelling the bridge writes and Claude Code names its conversation files by.
  static func isLowercaseUUID(_ s: String) -> Bool { s == s.lowercased() && s.count == 36 && ResumeRewrite.isUUID(s) }

  /// The hand-off a file's bytes hold, or nil when it is torn or does not fit the contract: `v` is 1, `id` and every `previous_ids` entry a
  /// lowercase UUID, `conversation_seen` null or equal to `id`, and `at` an ISO 8601 time.
  public static func parse(_ data: Data) -> Handoff? {
    guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], JSONValue.int(root["v"]) == 1,
      let id = root["id"] as? String, isLowercaseUUID(id),
      let previous = root["previous_ids"] as? [Any], let at = root["at"] as? String, ISOTime.parse(at) != nil,
      root.keys.contains("conversation_seen")
    else { return nil }
    var ids: [String] = []
    for p in previous {
      guard let s = p as? String, isLowercaseUUID(s) else { return nil }
      ids.append(s)
    }
    var seen: String?
    if !(root["conversation_seen"] is NSNull) {
      guard let s = root["conversation_seen"] as? String, s == id else { return nil }
      seen = s
    }
    return Handoff(id: id, previousIds: ids, conversationSeen: seen, at: at)
  }

  /// Takes the file by renaming it aside (one atomic step, so the bridge's next whole-file write lands in a fresh file), hands what it was to
  /// `apply`, then deletes what was taken. A file that cannot be read or does not fit the contract is deleted and handed over as `.bad`. A leftover
  /// of an earlier take is finished first, so a newer file is applied after it. True when a file was taken.
  @discardableResult
  public static func consume(talosHome: String, apply: (Taken) -> Void) -> Bool {
    let fm = FileManager.default
    let file = path(talosHome: talosHome)
    let taken = takenPath(talosHome: talosHome)
    var any = false
    for step in 0..<2 {
      if step == 1, rename(file, taken) != 0 { break }  // no file (or no right to move it): nothing more to do
      guard let data = fm.contents(atPath: taken) else {
        if fm.fileExists(atPath: taken) {  // present and unreadable: it must not wedge every look
          try? fm.removeItem(atPath: taken)
          any = true
          apply(.bad)
        }
        continue
      }
      any = true
      apply(parse(data).map { .handoff($0) } ?? .bad)
      try? fm.removeItem(atPath: taken)
    }
    return any
  }
}
