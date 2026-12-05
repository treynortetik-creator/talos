import Foundation

/// The Join a server screen as a state machine. Pure: no process and no window. The field, the confirm line, the answer of the command and
/// the buttons go in as events; what the app must now do (`Effect`) comes out, so a test can say "this press runs that and nothing else".
public struct JoinScreen: Equatable, Sendable {
  public enum Trouble: Equatable, Sendable { case timedOut, unreadable, cannotRun }

  public enum Phase: Equatable, Sendable {
    /// The field. The line under it says what the text is (or the question when it is an invite).
    case entering
    case joining(host: String)
    /// This Mac already works with another server: switching needs the owner's yes.
    case askReplace(why: String, currentHost: String)
    case joined(host: String)
    /// The command said no, in its own plain sentence. Try again goes back to the field with the text still there.
    case refused(why: String)
    case trouble(Trouble)
    /// "Go back to <to>?": this Mac would leave `from` for good (the invite it used is spent), so the owner is asked first.
    case askUndo(to: String, from: String?)
    case undoing
    case undone(host: String)
  }

  public enum Event: Equatable, Sendable {
    case edit(String)
    case join
    case outcome(JoinOutcome)
    case replaceYes
    case replaceNo
    case tryAgain
    case askUndo(to: String, from: String?)
    case undoYes
    case undoNo
    case undoOutcome(JoinOutcome)
  }

  /// What the app must do. The model is the only place that does any of it.
  public enum Effect: Equatable, Sendable {
    case runJoin(JoinInvite.Plan, replace: Bool)
    /// `expecting`: the server the owner agreed to go back to; the answer must name it. nil for the repair of an unfinished change.
    case runUndo(expecting: String?)
    /// The command may have changed which server this Mac works with: let the Talos window follow what it saved.
    case relayChanged
  }

  public private(set) var text = ""
  public private(set) var phase: Phase = .entering
  /// The invite being joined; dropped as soon as it is done with (a joined screen holds no code).
  private var plan: JoinInvite.Plan?
  /// The undo running is the repair of an earlier switch that did not finish, not the owner's "Undo join".
  private var repairing = false
  /// The server the owner agreed to go back to.
  private var undoTarget: String?

  public init() {}

  public var reading: JoinInvite.Reading { JoinInvite.read(text) }

  /// The line under the field while typing: the question for an invite, a short hint for text that is not one, nothing for an empty field.
  public var fieldLine: String? {
    guard phase == .entering else { return nil }
    switch reading {
    case .empty: return nil
    case .notALink: return JoinCopy.notALink
    case .noCode: return JoinCopy.noCode
    case .ready(let p): return p.confirmLine
    }
  }

  public var canJoin: Bool {
    guard phase == .entering, case .ready = reading else { return false }
    return true
  }

  /// Whether Back may leave the screen: not while the command runs.
  public var busy: Bool {
    switch phase {
    case .joining, .undoing: return true
    default: return false
    }
  }

  @discardableResult
  public mutating func apply(_ e: Event) -> [Effect] {
    switch e {
    case .edit(let t):
      guard phase == .entering else { return [] }
      text = t
      return []

    case .join:
      guard phase == .entering, case .ready(let p) = reading else { return [] }
      plan = p
      phase = .joining(host: p.host)
      return [.runJoin(p, replace: false)]

    case .outcome(let o):
      guard case .joining = phase else { return [] }
      switch o {
      case .joined(let host, _):
        // an answer for another server than the one she was asked about is not a join she agreed to
        let asked = plan?.host
        finish()
        phase = host == asked ? .joined(host: host) : .trouble(.unreadable)
        return [.relayChanged]
      case .refused(let why):
        phase = .refused(why: why)
      case .needsReplace(let current, let why):
        phase = .askReplace(why: why, currentHost: current)
      case .unfinished:
        repairing = true
        undoTarget = nil
        phase = .undoing
        return [.runUndo(expecting: nil)]
      case .timedOut: phase = .trouble(.timedOut)
      case .unreadable: phase = .trouble(.unreadable)
      case .cannotRun: phase = .trouble(.cannotRun)
      }
      return []

    case .replaceYes:
      guard case .askReplace = phase, let p = plan else { return [] }
      phase = .joining(host: p.host)
      return [.runJoin(p, replace: true)]

    case .replaceNo:
      guard case .askReplace = phase else { return [] }
      plan = nil
      phase = .entering
      return []

    case .tryAgain:
      switch phase {
      case .refused, .trouble:
        plan = nil
        phase = .entering
      default: break
      }
      return []

    case .askUndo(let to, let from):
      guard phase == .entering else { return [] }
      phase = .askUndo(to: to, from: from)
      return []

    case .undoNo:
      guard case .askUndo = phase else { return [] }
      phase = .entering
      return []

    case .undoYes:
      guard case .askUndo(let to, _) = phase else { return [] }
      repairing = false
      undoTarget = to
      phase = .undoing
      return [.runUndo(expecting: to)]

    case .undoOutcome(let o):
      guard phase == .undoing else { return [] }
      let wasRepair = repairing
      let target = undoTarget
      repairing = false
      undoTarget = nil
      switch o {
      case .joined(let host, _):
        phase = (target == nil || host == target) ? .undone(host: host) : .trouble(.unreadable)
        return [.relayChanged]
      case .refused(let why), .needsReplace(_, let why):
        let stuck = why == JoinCopy.nothingToUndoWhy || why == JoinCopy.undoFailedWhy
        phase = .refused(why: wasRepair && stuck ? JoinCopy.repairStuck : why)
      case .unfinished, .unreadable: phase = .trouble(.unreadable)
      case .timedOut: phase = .trouble(.timedOut)
      case .cannotRun: phase = .trouble(.cannotRun)
      }
      return []
    }
  }

  private mutating func finish() {
    plan = nil
    text = ""
  }
}
