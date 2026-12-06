import Foundation

/// The bridge's hand-off of four desktop.json switches to this app (docs/desktop-settings-handoff.md). The phone and the agent may change them
/// through the ordinary settings flow; the bridge never edits desktop.json, it leaves `<Talos home>/desktop-settings-handoff.json` and the app
/// applies it here. The app only ever reads that file (it takes it aside and deletes it); it never writes it.
public enum DesktopHandoff {
  public static let fileName = "desktop-settings-handoff.json"
  /// Where the file waits while it is read. A crash between the rename and the delete leaves it here, and the next look finishes it
  /// (applying a boolean twice changes nothing).
  public static let takenName = "desktop-settings-handoff.json.taken"

  /// The four switches, in the order they are applied. Each is one toggle in the app's settings.
  public enum Key: String, CaseIterable, Sendable {
    case sdkDefault = "sdk_default"
    case autoUpdate = "auto_update"
    case unstickMain = "unstick_main"
    case keepAwakeOnAC = "keep_awake_on_ac"

    /// The three that are fields of `DesktopConfig`, laid on a config exactly as their toggles do. `sdk_default` is not a field of the config
    /// (the file is its one truth: `SdkDefault`), so this does nothing for it.
    public func apply(_ on: Bool, to c: inout DesktopConfig) {
      switch self {
      case .sdkDefault: break
      case .autoUpdate: c.autoUpdate = on
      case .unstickMain: c.unstickMain = on
      case .keepAwakeOnAC: c.keepAwakeOnAC = on
      }
    }
  }

  public static func path(talosHome: String) -> String { talosHome + "/" + fileName }
  static func takenPath(talosHome: String) -> String { talosHome + "/" + takenName }

  /// Whether there is anything to take: the file, or the leftover of a take that was cut short.
  public static func isPending(talosHome: String) -> Bool {
    let fm = FileManager.default
    return fm.fileExists(atPath: path(talosHome: talosHome)) || fm.fileExists(atPath: takenPath(talosHome: talosHome))
  }

  /// The values a file's bytes ask for: version 1, a `set` object, and of its keys only the four known ones with a real JSON boolean.
  /// A file that is torn, of another version or of the wrong shape asks for nothing.
  public static func parse(_ data: Data) -> [(key: Key, on: Bool)] {
    guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], JSONValue.int(root["v"]) == 1,
      let set = root["set"] as? [String: Any]
    else { return [] }
    return Key.allCases.compactMap { k in JSONValue.bool(set[k.rawValue]).map { (k, $0) } }
  }

  /// Takes the file by renaming it aside (one atomic step, so the bridge's next whole-file write lands in a fresh file), hands each
  /// value to `apply` (the code the toggles use), then deletes what was taken. A file that cannot be read is deleted all the same.
  /// A leftover of an earlier take is finished first. True when a file was taken.
  @discardableResult
  public static func consume(talosHome: String, apply: (Key, Bool) -> Void) -> Bool {
    let fm = FileManager.default
    let file = path(talosHome: talosHome)
    let taken = takenPath(talosHome: talosHome)
    var any = false
    for step in 0..<2 {
      if step == 1, rename(file, taken) != 0 { break }  // no file (or no right to move it): nothing more to do
      guard let data = fm.contents(atPath: taken) else {
        if fm.fileExists(atPath: taken) { try? fm.removeItem(atPath: taken) }  // present and unreadable: it must not wedge every look
        continue
      }
      any = true
      for (key, on) in parse(data) { apply(key, on) }
      try? fm.removeItem(atPath: taken)
    }
    return any
  }
}
