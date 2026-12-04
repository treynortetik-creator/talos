import Foundation

/// Env helpers for tests that must put the environment back. The run's leak guard (LeakGuard.swift) fails a run that leaves an env key
/// changed and has no allowlist, so a fixture that changes the env saves it first and restores it when it is done.

/// How a scope reads and writes the environment; the process's own by default, a dictionary in the tests of the scope itself.
public struct EnvBackend {
  public var get: (String) -> String?
  public var set: (String, String) -> Void
  public var unset: (String) -> Void
  public init(get: @escaping (String) -> String?, set: @escaping (String, String) -> Void, unset: @escaping (String) -> Void) {
    (self.get, self.set, self.unset) = (get, set, unset)
  }
  public static var process: EnvBackend {
    EnvBackend(
      get: { getenv($0).map { String(cString: $0) } }, set: { setenv($0, $1, 1) }, unset: { unsetenv($0) })
  }
}

/// One key's value as it was (set or not), to put back. `let saved = SavedEnv("X"); defer { saved.restore() }` around a `setenv`.
public struct SavedEnv {
  public let key: String
  public let old: String?
  private let backend: EnvBackend
  public init(_ key: String, backend: EnvBackend = .process) {
    (self.key, self.backend) = (key, backend)
    old = backend.get(key)
  }
  /// Back to what it was: set to the old value, or unset when it had none.
  public func restore() {
    if let old { backend.set(key, old) } else { backend.unset(key) }
  }
}

/// Env changes held for as long as something needs them (a suite's scratch home, a suite that must not see the session's own keys).
/// Counted per key: the first holder of a key saves its value and applies the change, later holders of the same key only count (the
/// first change stands), and the last one to let go puts the key back, a key that was not set before is unset again. Holders may
/// overlap in any order. It holds nothing past that: a later change to any of those keys is a leak like any other.
public final class EnvScope: @unchecked Sendable {
  public static let process = EnvScope(.process)
  private let backend: EnvBackend
  private let lock = NSLock()
  private var holders: [String: (saved: SavedEnv, count: Int)] = [:]

  public init(_ backend: EnvBackend) { self.backend = backend }

  /// A hold: the keys it counted, to give back to `leave`.
  public struct Hold {
    fileprivate let keys: [String]
  }

  /// The keys held now, sorted.
  public var heldKeys: [String] {
    lock.lock()
    defer { lock.unlock() }
    return holders.keys.sorted()
  }

  /// True while `key` is held by someone.
  public func isHeld(_ key: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return holders[key] != nil
  }

  /// `plan` gets a reader of the values from before and answers each key's value inside the hold (nil: unset); it runs under the lock,
  /// so it reads the values as they are when it is the first holder of nothing yet.
  public func enter(_ plan: (_ old: (String) -> String?) -> [String: String?]) -> Hold {
    lock.lock()
    defer { lock.unlock() }
    let wanted = plan(backend.get)
    for (k, v) in wanted {
      if let h = holders[k] {
        holders[k] = (h.saved, h.count + 1)
      } else {
        holders[k] = (SavedEnv(k, backend: backend), 1)
        if let v { backend.set(k, v) } else { backend.unset(k) }
      }
    }
    return Hold(keys: Array(wanted.keys))
  }

  public func leave(_ hold: Hold) {
    lock.lock()
    defer { lock.unlock() }
    for k in hold.keys {
      guard let h = holders[k] else { continue }
      if h.count > 1 {
        holders[k] = (h.saved, h.count - 1)
      } else {
        h.saved.restore()
        holders[k] = nil
      }
    }
  }
}
