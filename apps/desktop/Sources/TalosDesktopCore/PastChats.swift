import Foundation

/// The setup's "Bring in past chats": what `talos-app chats` says, and every word the screen shows. The list holds a folder, a time
/// and a title for each chat; the command reads them from the chat's file, on this Mac. Nothing here opens a file or a connection.
public struct PastChat: Equatable, Identifiable, Sendable {
  public var id: String
  public var folder: String
  public var at: Date
  /// What the chat is about, in the chat's own words: shown verbatim, never as markup or a link.
  public var title: String?
  public init(id: String, folder: String, at: Date, title: String? = nil) {
    self.id = id
    self.folder = folder
    self.at = at
    self.title = title
  }

  /// The row's main line.
  public var shownTitle: String { title ?? PastChatsCopy.untitled }

  /// `chats list --json`: one JSON object. nil when it is not one (no data is not "no chats"). A row that does not read is left out.
  public static func parseList(_ data: Data) -> [PastChat]? {
    guard let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let rows = o["chats"] as? [[String: Any]] else { return nil }
    return rows.compactMap { r in
      guard let id = r["id"] as? String, UUID(uuidString: id) != nil, let folder = r["folder"] as? String, !folder.isEmpty,
        let at = r["at"] as? Double
      else { return nil }
      let title = (r["title"] as? String).flatMap { $0.isEmpty ? nil : $0 }
      return PastChat(id: id, folder: folder, at: Date(timeIntervalSince1970: at / 1000), title: title)
    }
  }
}

/// What `chats add` came to.
public struct PastChatsAdded: Equatable, Sendable {
  public var added: Int
  public var already: Int
  public var skipped: Int
  public var full: Bool
  public init(added: Int, already: Int = 0, skipped: Int = 0, full: Bool = false) {
    self.added = added
    self.already = already
    self.skipped = skipped
    self.full = full
  }

  public static func parse(_ data: Data) -> PastChatsAdded? {
    guard let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let added = o["added"] as? Int,
      let already = o["already"] as? Int, let skipped = o["skipped"] as? Int, let full = o["full"] as? Bool
    else { return nil }
    return PastChatsAdded(added: added, already: already, skipped: skipped, full: full)
  }
}

public enum PastChatsCopy {
  public static let row = "Past chats"
  public static let rowDetail = "Optional: bring in recent Claude chats from this Mac."
  public static let choose = "Choose\u{2026}"
  public static let title = "Bring in past chats"
  public static let body = "Tick the chats you want. To show what each one is about, Talos reads its start and end here on this Mac. Only the ones you tick are copied, and each becomes a thread you can open on your devices. Their text goes through your Talos server when one of your devices opens the thread."
  public static let untitled = "Chat without a title"
  public static let looking = "Looking for recent chats\u{2026}"
  public static let none = "There are no Claude chats from the last 30 days on this Mac."
  public static let couldNotLook = "Talos could not look for past chats. Close this and try again, or go on without them."
  public static let couldNotAdd = "Talos could not bring those chats in, and changed nothing. Try again, or go on without them."
  public static let noRoom = "There is not enough room for that many threads. Tick fewer chats."
  public static let adding = "Bringing them in\u{2026}"
  public static let cancel = "Not now"
  public static let done = "Done"

  public static func addButton(_ n: Int) -> String { n == 0 ? "Bring in" : (n == 1 ? "Bring in 1 chat" : "Bring in \(n) chats") }

  /// A row as VoiceOver reads it.
  public static func spoken(_ chat: PastChat, date: String) -> String { "\(chat.shownTitle), \(chat.folder), \(date)" }

  /// The plain result. Every chat that was ticked is accounted for.
  public static func result(_ r: PastChatsAdded) -> String {
    if r.full { return noRoom }
    var parts: [String] = []
    if r.added > 0 { parts.append(r.added == 1 ? "1 chat is now a thread in Talos." : "\(r.added) chats are now threads in Talos.") }
    if r.already > 0 { parts.append(r.already == 1 ? "1 was brought in before." : "\(r.already) were brought in before.") }
    if r.skipped > 0 { parts.append(r.skipped == 1 ? "1 had nothing Talos could bring in." : "\(r.skipped) had nothing Talos could bring in.") }
    return parts.isEmpty ? couldNotAdd : parts.joined(separator: " ")
  }

  /// Everything above that a screen can show, for the words guard.
  static var all: [String] {
    [
      row, rowDetail, choose, title, body, untitled, looking, none, couldNotLook, couldNotAdd, noRoom, adding, cancel, done, addButton(0), addButton(1), addButton(3),
      result(.init(added: 1, already: 1, skipped: 1)), result(.init(added: 2, already: 2, skipped: 2)),
    ]
  }
}
