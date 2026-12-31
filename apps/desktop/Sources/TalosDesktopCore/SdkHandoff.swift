import Foundation

/// The hand-over of one thread between the app's pane engine and the bridge's SDK runner, as files. The contract is the bridge's
/// (`apps/bridge/src/worker-lifecycle/switch.ts`); nothing here adds a file or a field.
///
///   `<home>/workers/<thread>/session-handoff`  The session id, whether a message is owed and, when known, the folder it ran in. 0600. Whoever takes it removes it.
///   `<home>/sdk-workers.json`                  the runner's own entries. A thread with an entry in it is the runner's until the runner
///                                              deletes the entry, which it does only after it left `session-handoff` (the id first, then the entry).
///
/// To `sdk`: the app lets the pane end (after its turn), writes `session-handoff` with the pane's session id and whether a message is
/// owed, and only then drops the thread from workers.json; the runner takes the file and resumes the id. Back to `cli`: the runner ends
/// its session, writes `session-handoff`, deletes its entry; the app takes the file once the runner no longer lists the thread.
public enum SdkHandoff {
  public static let fileName = "session-handoff"
  public static let workersFileName = "sdk-workers.json"

  public struct Handoff: Equatable, Sendable {
    public var sessionId: String?
    public var owed: Bool
    public var folder: String?
    public init(sessionId: String?, owed: Bool, folder: String? = nil) {
      self.sessionId = sessionId
      self.owed = owed
      self.folder = folder.flatMap { sessionId != nil && FolderPath.isValid($0) ? $0 : nil }
    }
  }

  public static func path(talosHome: String, thread: String) -> String { talosHome + "/workers/" + thread + "/" + fileName }
  public static func workersPath(talosHome: String) -> String { talosHome + "/" + workersFileName }

  /// The bridge's own test of an id: a lowercase UUID. Anything else is no id (a new conversation), never half an id.
  public static func isSessionId(_ s: String) -> Bool {
    s.range(of: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", options: .regularExpression) != nil
  }

  /// Leaves the session id (and whether a message is owed) for the runner. Nothing is written when there is neither (true: nothing was
  /// to be left). false: the write failed, and the thread must not be let go yet.
  public static func give(talosHome: String, thread: String, sessionId: String?, owed: Bool, folder: String? = nil) -> Bool {
    guard WorkerSpec.isThreadId(thread) else { return false }
    let id = sessionId.flatMap { isSessionId($0) ? $0 : nil }
    if id == nil && !owed { return true }
    let idText = id.map { "\"\($0)\"" } ?? "null"
    do {
      var text = "{\"session_id\":\(idText),\"owed\":\(owed ? "true" : "false")"
      if let path = Handoff(sessionId: id, owed: owed, folder: folder).folder {
        let encoded = try JSONSerialization.data(withJSONObject: path, options: [.fragmentsAllowed, .withoutEscapingSlashes])
        text += ",\"folder\":" + String(decoding: encoded, as: UTF8.self)
      }
      try AtomicFile.write(Data((text + "}\n").utf8), to: path(talosHome: talosHome, thread: thread), mode: 0o600)
      return true
    } catch {
      return false
    }
  }

  /// What is left for this thread, or nil (nothing is removed). A file that does not parse is no hand-over.
  public static func peek(talosHome: String, thread: String) -> Handoff? {
    guard WorkerSpec.isThreadId(thread), let data = FileManager.default.contents(atPath: path(talosHome: talosHome, thread: thread)) else {
      return nil
    }
    return parse(data)
  }

  /// The file's text as the runner's reader takes it: an id that is not a lowercase UUID reads as no id, `owed` is true only for `true`.
  public static func parse(_ data: Data) -> Handoff? {
    // as the bridge's reader: JSON that is not an object (a list, a number) says nothing and is still taken; only text that is not JSON, or `null`, is no file
    guard let any = try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed), !(any is NSNull) else { return nil }
    let raw = any as? [String: Any] ?? [:]
    let id = (raw["session_id"] as? String).flatMap { isSessionId($0) ? $0 : nil }
    let owed = (raw["owed"] as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() && $0.boolValue } ?? false
    return Handoff(sessionId: id, owed: owed, folder: raw["folder"] as? String)
  }

  public static func remove(talosHome: String, thread: String) {
    unlink(path(talosHome: talosHome, thread: thread))
  }

  /// Does the runner list this thread in `sdk-workers.json`? `unknown`: the file is there and cannot be read as a registry: the runner may
  /// hold the thread, so nobody starts for it (the bridge's own rule for a torn file).
  public enum Owner: Equatable, Sendable { case free, owns, unknown }

  public static func owner(talosHome: String, thread: String) -> Owner {
    switch SdkWorkers.read(talosHome: talosHome) {
    case .absent: return .free
    case .torn: return .unknown
    case .ok(let all): return all[thread] != nil ? .owns : .free
    }
  }
}
