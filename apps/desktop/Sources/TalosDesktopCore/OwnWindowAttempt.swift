import Foundation

/// One try at pairing the app's own window without the four words, as a value: events and the time go in, what to do
/// comes out. It holds no process and no window. One press makes one attempt; an ended one takes no further event and
/// no further press.
public struct OwnWindowAttempt: Equatable, Sendable {
  public enum Phase: Equatable, Sendable {
    case idle, asked, ready, key, register, registered, pinned, unknown, loading, paired, manual
  }

  /// How the attempt ended. `words`: go on with the four words. `closed`: the setup window went. `quit`: the app is
  /// going.
  public enum End: Equatable, Sendable { case paired, words, closed, quit }

  public enum Event: Equatable, Sendable {
    case line(OwnWindowLine)
    case badLine
    case childEnded
    /// nil: the script refused, gave up or failed.
    case keyAnswer(OwnWindowKey?)
    case postAnswer(ok: Bool)
    /// The device the page's session is pinned as (nil: none, or no answer), and whether the bridge's own list holds
    /// this attempt's key.
    case pinnedAnswer(deviceId: String?, listed: Bool)
    /// Time passed: a step or script that is out of time ends here.
    case tick
    case pageSignedIn
    case navigationStarted
    case webViewReplaced
    /// The web content process ended, or a new document committed.
    case webProcessEnded
    case windowClosed
    case appQuitting
  }

  public enum Action: Equatable, Sendable {
    case startChild
    case runKeyScript
    /// The key the window has already, and its signature.
    case runAgainScript(OwnWindowAgain)
    /// A new key, and a signature with the one at the server's old port, if it is still there.
    case runMovedScript(OwnWindowAgain)
    case send(String)
    case runPostScript(OwnWindowRegister)
    case askPinned
    case loadEnroll
    case endChild
    /// `reload`: a key may have been written, so the window is loaded again before anything else.
    case finish(End, reload: Bool)
  }

  public static let stepLimit: TimeInterval = 20
  public static let totalLimit: TimeInterval = 45
  public static let afterYesLimit: TimeInterval = 30
  /// An ask with no answer for this long is made again: a navigation leaves a script unanswered for ever.
  public static let askLimit: TimeInterval = 6

  public private(set) var phase: Phase = .idle
  public private(set) var number = 0
  public private(set) var origin = ""
  public private(set) var deviceId: String?
  private var deadline: TimeInterval = 0
  private var totalDeadline: TimeInterval = 0
  private var keyAsked = false
  private var committed = false
  private var askedAt: TimeInterval = 0
  /// The program never said the pin is there, so the page's answer alone is not enough.
  private var needsList = false
  /// The program was told the page's requests went through: from here its yes may be on disk.
  public private(set) var askedForYes = false

  public init() {}

  public var isLive: Bool {
    switch phase {
    case .idle, .paired, .manual: return false
    default: return true
    }
  }

  /// Since the yes was asked for, only the session's own answer decides: nothing the page does ends the attempt.
  private var pastYes: Bool {
    switch phase {
    case .registered, .pinned, .unknown, .loading: return true
    default: return false
    }
  }

  /// The program has said its last word, or its word no longer counts.
  private var settled: Bool { pastYes && phase != .registered }

  /// The owner's press. `origin` is what the button showed. A second press does nothing.
  public mutating func press(origin: String, at now: TimeInterval) -> [Action] {
    guard phase == .idle else { return [] }
    number += 1
    self.origin = origin
    phase = .asked
    totalDeadline = now + Self.totalLimit
    deadline = now + Self.stepLimit
    return [.startChild]
  }

  public mutating func apply(_ event: Event, attempt: Int, at now: TimeInterval) -> [Action] {
    guard attempt == number, isLive else { return [] }
    switch event {
    case .windowClosed: return end(.closed)
    case .appQuitting: return end(.quit)
    default: break
    }
    if now >= deadline { return expire(at: now) }
    switch event {
    case .line(let line): return settled ? [] : took(line, at: now)
    case .badLine:
      if settled { return [] }
      return phase == .registered ? askAfterYes(.unknown, at: now) : fail()
    case .childEnded: return childEnded(at: now)
    case .keyAnswer(let key):
      guard phase == .ready else { return [] }
      guard let key else { return fail() }
      deviceId = key.deviceId
      enter(.key, at: now)
      return [.send(key.line)]
    case .postAnswer(let ok):
      guard phase == .register else { return [] }
      guard ok else { return [.send(OwnWindowProtocol.registeredLine(false))] + fail() }
      phase = .registered
      askedForYes = true
      deadline = now + Self.stepLimit + Self.afterYesLimit
      return [.send(OwnWindowProtocol.registeredLine(true))]
    case .pinnedAnswer(let id, let listed):
      guard phase == .pinned || phase == .unknown else { return [] }
      guard let id, id == deviceId, listed || !needsList else { return ask(at: now) }
      phase = .loading
      deadline = now + Self.stepLimit
      return [.loadEnroll]
    case .pageSignedIn:
      guard phase == .loading, committed else { return [] }
      phase = .paired
      return [.endChild, .finish(.paired, reload: false)]
    case .navigationStarted: return pastYes ? [] : fail()
    case .webViewReplaced:
      guard pastYes else { return fail() }
      guard phase == .loading else { return [] }  // the asking goes on in the new view
      committed = false
      return [.loadEnroll]
    case .webProcessEnded:
      guard pastYes else { return fail() }
      if phase == .loading { committed = true }
      return []
    case .tick:
      guard phase == .pinned || phase == .unknown, now >= askedAt + Self.askLimit else { return [] }
      return ask(at: now)
    case .windowClosed, .appQuitting: return []
    }
  }

  private mutating func took(_ line: OwnWindowLine, at now: TimeInterval) -> [Action] {
    switch (phase, line) {
    case (.asked, .ready(let said, let again, let moved)) where said == origin:
      enter(.ready, at: now)
      keyAsked = true
      if let moved { return [.runMovedScript(moved)] }
      return [again.map { .runAgainScript($0) } ?? .runKeyScript]
    case (.key, .register(let r)):
      guard r.deviceId == deviceId else { return [.send(OwnWindowProtocol.stopLine)] + fail() }
      enter(.register, at: now)
      return [.runPostScript(r)]
    case (.registered, .pinned): return askAfterYes(.pinned, at: now)
    case (.registered, .unknown): return askAfterYes(.unknown, at: now)
    default: return fail()
    }
  }

  private mutating func childEnded(at now: TimeInterval) -> [Action] {
    switch phase {
    case .registered: return askAfterYes(.unknown, at: now)  // the yes may be on disk
    case .pinned, .unknown, .loading: return []
    default: return fail()
    }
  }

  private mutating func expire(at now: TimeInterval) -> [Action] {
    phase == .registered ? askAfterYes(.unknown, at: now) : fail()
  }

  private mutating func askAfterYes(_ next: Phase, at now: TimeInterval) -> [Action] {
    phase = next
    if next == .unknown { needsList = true }
    deadline = now + Self.stepLimit
    return ask(at: now)
  }

  private mutating func ask(at now: TimeInterval) -> [Action] {
    askedAt = now
    return [.askPinned]
  }

  /// A step before the yes: its own limit, and never past the whole run's.
  private mutating func enter(_ next: Phase, at now: TimeInterval) {
    phase = next
    deadline = min(now + Self.stepLimit, totalDeadline)
  }

  private mutating func fail() -> [Action] {
    phase = .manual
    return [.endChild, .finish(.words, reload: keyAsked)]
  }

  private mutating func end(_ how: End) -> [Action] {
    phase = .manual
    return [.endChild, .finish(how, reload: keyAsked)]
  }
}

extension OwnWindowAttempt.Event {
  /// What may be logged of an event: fixed words only. A line and an answer can hold what was made from the code.
  public var logText: String {
    switch self {
    case .line(let line): return "line " + line.logText
    case .badLine: return "line not understood"
    case .childEnded: return "program ended"
    case .keyAnswer(let key): return key == nil ? "no key" : "key"
    case .postAnswer(let ok): return "requests ok: \(ok)"
    case .pinnedAnswer(_, let listed): return "pinned answer, listed: \(listed)"
    case .tick: return "out of time"
    case .pageSignedIn: return "page signed in"
    case .navigationStarted: return "page navigated"
    case .webViewReplaced: return "window replaced"
    case .webProcessEnded: return "page process ended"
    case .windowClosed: return "setup closed"
    case .appQuitting: return "app quitting"
    }
  }
}
