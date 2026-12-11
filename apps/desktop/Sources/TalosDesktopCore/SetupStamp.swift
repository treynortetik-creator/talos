import Foundation

/// The `setup_by` stamp the app writes into desktop.json when its setup creates the file: `{"app_version": "0.1.19", "at": "<UTC time>"}`.
/// It says "this app line made this file". Files written before the stamp existed have none and are still good (`StaleConfig`); a stamp
/// that is present but not an object with a version (hand-edited, or another tool's) is not.
public enum SetupStamp {
  public static let key = "setup_by"

  public enum Look: Equatable, Sendable {
    case missing
    case valid(version: String)
    case malformed
  }

  /// desktop.json's bytes to what the stamp says. No bytes, or bytes that are not a JSON object, say nothing (`missing`): the file's own
  /// readability is `ConfigFile`'s question.
  public static func read(_ data: Data?) -> Look {
    guard let data, let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let raw = root[key] else { return .missing }
    guard let stamp = raw as? [String: Any], let v = stamp["app_version"] as? String, isVersion(v) else { return .malformed }
    return .valid(version: v)
  }

  /// Digits and dots only, starting and ending with a digit (`0.1.19`, `1.0`): what the app's own version is.
  static func isVersion(_ s: String) -> Bool {
    s.range(of: #"^[0-9]+(\.[0-9]+)*$"#, options: .regularExpression) != nil
  }

  /// Sets the stamp, keeping every other key as it is (one atomic rewrite, as `SdkDefault.write`). A file that is not there is not made.
  public static func write(version: String, at date: Date = Date(), atPath path: String) -> SdkDefault.WriteResult {
    guard let data = FileManager.default.contents(atPath: path) else { return .noFile }
    guard var root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return .unreadable }
    let f = ISO8601DateFormatter()
    root[key] = ["app_version": version, "at": f.string(from: date)]
    do {
      let out = try JSONSerialization.data(withJSONObject: root, options: [.sortedKeys, .prettyPrinted, .withoutEscapingSlashes])
      try AtomicFile.write(out, to: path)
      return .written
    } catch { return .failed }
  }
}
