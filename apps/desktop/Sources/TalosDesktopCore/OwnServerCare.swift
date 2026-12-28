import Foundation

/// What the app does about the server inside it, look by look (`OwnServerHost`), and what the person reads when it can't run.
public struct OwnServerCare: Equatable, Sendable {
  public enum Step: Equatable, Sendable {
    case nothing
    /// `talos-app own-server on`: it starts the server, and puts damaged data aside first.
    case repair
  }

  public static let look: TimeInterval = 3
  /// How long a look waits. A server that ended refuses at once; one that is only slow has this long.
  public static let wait: TimeInterval = 10
  /// While the small chat stands in, the whole app is tried again this often.
  public static let again: TimeInterval = 900
  /// What `own-server on` says when the server was well and nothing had to be started.
  public static let wasWell = "was running already"
  /// One look can meet a server that is only just starting again.
  static let badLooks = 2
  static let repairs = 3
  static let within: TimeInterval = 600
  private var bad = 0
  private var repaired: [TimeInterval] = []

  public init() {}

  public mutating func saw(answers: Bool, at now: TimeInterval) -> Step {
    bad = answers ? 0 : bad + 1
    guard bad >= Self.badLooks else { return .nothing }
    bad = 0
    return .repair
  }

  /// After a repair of a server that had really ended, or gave no answer to `on` either. True: it ends again and again, and this Mac goes
  /// on with the small chat window. A server that was only slow never counts.
  public mutating func hadToStart(at now: TimeInterval) -> Bool {
    repaired = repaired.filter { now - $0 < Self.within } + [now]
    guard repaired.count > Self.repairs else { return false }
    repaired = []
    return true
  }
}

public enum OwnServerCopy {
  public static let portTaken = "The whole Talos app can\u{2019}t open: another program is in its way. Restart your Mac, then press Try again."
  public static let notRunning = "The whole Talos app can\u{2019}t open right now. This small chat has your messages and works as usual."
  public static let phoneNotRunning = "A part of Talos on this Mac isn\u{2019}t running. Press Try again before you set up your phone."
  public static let tryAgain = "Try again"
  public static let trying = "Trying again\u{2026}"
  public static let mending = "Talos is starting again. Your messages are kept."
  public static let disconnect = "Talos runs only on this Mac, so there is nothing to disconnect."
}
