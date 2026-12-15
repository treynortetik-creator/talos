import Foundation

/// `<talos home>/run/app-quit`: written at every deliberate quit of the app (the top menu, the menu bar, the Dock menu, the system), cleared when
/// the app starts. The background helper reads it so it never takes a Main that waits for the app (the seal is the app's to prove) for a login
/// launch that macOS ended: with this file there, the owner closed Talos on purpose and nothing is said to them. JSON `{"at": <wall ms>}`.
public enum AppQuitMarker {
  public static let file = "run/app-quit"

  public static func path(talosHome: String) -> String { talosHome + "/" + file }

  public static func encode(atMs: Double) -> Data { Data(#"{"at":\#(Int64(atMs))}"#.utf8) }

  /// Writes the marker; a failure is silent (a quit never waits on it, and the helper then says its one plain line, which is the safe side).
  public static func write(talosHome: String, atMs: Double, write: (Data, String) throws -> Void = { try AtomicFile.write($0, to: $1, mode: 0o600) }) {
    let p = path(talosHome: talosHome)
    try? FileManager.default.createDirectory(atPath: (p as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try? write(encode(atMs: atMs), p)
  }

  public static func clear(talosHome: String) {
    try? FileManager.default.removeItem(atPath: path(talosHome: talosHome))
  }
}
