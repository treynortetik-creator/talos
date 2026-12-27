import Foundation

/// The owner let another Mac take the agent over, and this is the old one. The bridge writes the note once the server has said so about this
/// Mac's own key (apps/bridge/src/moved-away.ts: change both); it counts while this Mac has that key.
public struct MovedAway: Equatable, Sendable {
  public static let file = "moved-away.json"
  public var key: String
  public var at: Date?
  /// What the new Mac calls itself.
  public var name: String?

  public init(key: String, at: Date?, name: String?) {
    self.key = key
    self.at = at
    self.name = name
  }

  /// `note` and `bridgeKey`: the two files' contents. Of the key file only the id is read.
  public static func read(note: Data?, bridgeKey: Data?) -> MovedAway? {
    func object(_ d: Data?) -> [String: Any]? { d.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] } }
    guard let o = object(note), o["v"] as? Int == 1, let key = o["key_id"] as? String, object(bridgeKey)?["key_id"] as? String == key else { return nil }
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let name = (o["name"] as? String).map { String($0.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }.prefix(40)) }
    return MovedAway(key: key, at: (o["at"] as? String).flatMap(iso.date(from:)), name: name?.isEmpty == false ? name : nil)
  }

  public static func load(home: String) -> MovedAway? {
    guard let note = FileManager.default.contents(atPath: home + "/" + file) else { return nil }
    return read(note: note, bridgeKey: FileManager.default.contents(atPath: home + "/bridge.key"))
  }

  /// This Mac was connected again from outside the window: the bridge takes the note away once that is done.
  public static func isOver(home: String) -> Bool { !FileManager.default.fileExists(atPath: home + "/" + file) }

  // MARK: the words

  public var title: String { "Your agent moved to " + (name.map { "\u{201C}\($0)\u{201D}" } ?? "another Mac") }

  /// "On December 26, 2026 at 4:05 PM." Empty when the server did not say.
  public func when(timeZone: TimeZone = .current) -> String {
    guard let at else { return "" }
    let d = DateFormatter()
    d.locale = Locale(identifier: "en_US")
    d.timeZone = timeZone
    d.dateStyle = .long
    d.timeStyle = .short
    return "On \(d.string(from: at).replacingOccurrences(of: "\u{202F}", with: " "))."
  }

  public static let off = "This Mac is disconnected and its schedules are off. Your agent\u{2019}s folder is still here."
  public static let stopping = "This Mac is disconnected. Talos is turning your agent and its schedules off here. This can take a minute."
  public static let stillOn = "This Mac is disconnected, but something of Talos is still on here. Try again. If that doesn\u{2019}t help, restart this Mac and open Talos."
  public static let remove = "Remove Talos from this Mac\u{2026}"
  public static let setUpAgain = "Bring my agent back to this Mac"
  public static let againBody = "If you bring it back, your agent is here again as it was when it moved. What it did on the other Mac since then stays there."
  public static let againNote = "The other Mac is disconnected as soon as you say yes."
  public static let againFailed = "This Mac did not take over"
  public static let removeServer =
    "The Talos server on this Mac goes off too. Your phones and browsers can\u{2019}t reach your agent through it any more."
  public static let menuLine = "Your agent moved to another Mac"

  public static func all(_ m: MovedAway) -> [String] {
    [m.title, m.when(), off, stopping, stillOn, remove, setUpAgain, againBody, againNote, againFailed, removeServer, menuLine, MacWords.removedMovedBody]
  }
}
