import Foundation

/// The bridge's SDK runner keeps its own entries in `<home>/sdk-workers.json` (`apps/bridge/src/sdk-thread/store.ts`): the runner is the only
/// writer, this app only reads. Same shape as workers.json (`{"v":1,"threads":{<id>:{state,...}}}`, the file's words for the states), plus
/// flat runner keys. A thread is in exactly one of workers.json and this file.
public enum SdkWorkers {
  /// What the menu shows of one SDK thread.
  public struct Thread: Equatable, Sendable {
    public var id: String
    /// workers.json's word: off, starting, live (idle), busy (in a turn), parking, stopping, parked, failed.
    public var state: String
    public var errorCode: String?
    /// ISO time of the last turn or message, as the entry has it.
    public var lastActiveAt: String?
    /// End of the runner's switch hold (ms since 1970), while the thread changes runtime.
    public var switchingUntil: Double?
    public init(id: String, state: String, errorCode: String? = nil, lastActiveAt: String? = nil, switchingUntil: Double? = nil) {
      self.id = id
      self.state = state
      self.errorCode = errorCode
      self.lastActiveAt = lastActiveAt
      self.switchingUntil = switchingUntil
    }
  }

  public enum Read: Equatable, Sendable {
    case absent
    /// There, but not a registry: nothing is said of any thread, and none is written over.
    case torn
    case ok([String: Thread])
  }

  public static func read(talosHome: String) -> Read {
    let path = SdkHandoff.workersPath(talosHome: talosHome)
    switch WorkersFileRead.look(atPath: path) {
    case .missing: return .absent
    case .unreadable: return .torn
    case .empty: return .torn
    case .bytes(let d): return parse(d)
    }
  }

  public static func parse(_ data: Data) -> Read {
    guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return .torn }
    guard let raw = root["threads"] else { return .ok([:]) }
    guard let threads = raw as? [String: Any] else { return .torn }
    var out: [String: Thread] = [:]
    for (id, v) in threads where WorkerSpec.isThreadId(id) {
      // an entry that is not an object still means the runner lists the thread: it holds it, state unknown
      let e = v as? [String: Any] ?? [:]
      let err = (e["error"] as? [String: Any])?["code"] as? String
      out[id] = Thread(
        id: id, state: e["state"] as? String ?? "unknown", errorCode: err, lastActiveAt: e["last_active_at"] as? String,
        switchingUntil: (e["sdk_switching_until"] as? NSNumber)?.doubleValue)
    }
    return .ok(out)
  }
}
