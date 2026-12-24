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
    /// `need:"discard_unfinished"`: the command's sentence, and the owner's yes to clearing the unfinished change.
    case askDiscard(why: String)
    case discarding
    /// `need:"undo"`: the command's sentence and the button that runs the undo.
    case needUndo(why: String)
    /// `need:"rejoin"`: the command's sentence and the way back to an empty invite field.
    case needRejoin(why: String)
    /// A `need` this app does not know: the command's sentence and a Close.
    case stuck(why: String)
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
    case discardYes
    /// "Not now" on the discard question and on the undo the command asks for: back to the field, the text still there.
    case notNow
    case discardOutcome(JoinOutcome)
    /// The undo the command asked for (`need:"undo"`).
    case undoNeeded
    /// "Paste a new invite" (`need:"rejoin"`): the field, empty.
    case rejoin
  }

  /// What the app must do. The model is the only place that does any of it.
  public enum Effect: Equatable, Sendable {
    case runJoin(JoinInvite.Plan, replace: Bool)
    /// `expecting`: the server the owner agreed to go back to; the answer must name it. nil for the repair of an unfinished change.
    case runUndo(expecting: String?)
    /// `talos-app join --discard-unfinished`, after the owner's yes.
    case runDiscard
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
  /// What the owner was doing when the command asked to clear an unfinished change: it goes on with that after the clearing worked.
  private enum Resume: Equatable, Sendable { case join, undo(String?) }
  private var resume: Resume?

  public init() {}

  public var reading: JoinInvite.Reading { JoinInvite.read(text) }

  /// The line under the field while typing: the question for an invite, a short hint for text that is not one, nothing for an empty field.
  public var fieldLine: String? {
    guard phase == .entering else { return nil }
    switch reading {
    case .empty: return nil
    case .notALink: return JoinCopy.notALink
    case .noCode: return JoinCopy.noCode
    case .ready: return JoinCopy.confirm
    }
  }

  /// The server the question is about, shown small under it; nil when there is no question.
  public var fieldHost: String? {
    guard phase == .entering, case .ready(let p) = reading else { return nil }
    return p.host
  }

  public var canJoin: Bool {
    guard phase == .entering, case .ready = reading else { return false }
    return true
  }

  /// Whether Back may leave the screen: not while the command runs.
  public var busy: Bool {
    switch phase {
    case .joining, .undoing, .discarding: return true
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
      case .needsDiscard, .needsUndo, .needsRejoin, .unknownNeed:
        routeNeed(o, resume: .join)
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
      case .refused, .trouble, .stuck:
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
      case .needsDiscard, .needsUndo, .needsRejoin, .unknownNeed:
        routeNeed(o, resume: .undo(target))
      case .unfinished, .unreadable: phase = .trouble(.unreadable)
      case .timedOut: phase = .trouble(.timedOut)
      case .cannotRun: phase = .trouble(.cannotRun)
      }
      return []

    case .discardYes:
      guard case .askDiscard = phase else { return [] }
      phase = .discarding
      return [.runDiscard]

    case .notNow:
      switch phase {
      case .askDiscard, .needUndo:
        resume = nil
        phase = .entering
      default: break
      }
      return []

    case .undoNeeded:
      guard case .needUndo = phase else { return [] }
      repairing = false
      undoTarget = nil
      resume = nil
      phase = .undoing
      return [.runUndo(expecting: nil)]

    case .rejoin:
      guard case .needRejoin = phase else { return [] }
      resume = nil
      finish()
      phase = .entering
      return []

    case .discardOutcome(let o):
      guard phase == .discarding else { return [] }
      let then = resume
      resume = nil
      switch o {
      case .joined:
        // the unfinished change is cleared: go on with what the owner was doing
        switch then {
        case .join?:
          guard let p = plan else {
            phase = .entering
            return []
          }
          phase = .joining(host: p.host)
          return [.runJoin(p, replace: false)]
        case .undo(let t)?:
          undoTarget = t
          repairing = false
          phase = .undoing
          return [.runUndo(expecting: t)]
        case nil:
          phase = .entering
        }
      case .refused(let why), .needsReplace(_, let why): phase = .refused(why: why)
      case .needsDiscard, .needsUndo, .needsRejoin, .unknownNeed:
        routeNeed(o, resume: then)
      case .unfinished, .unreadable: phase = .trouble(.unreadable)
      case .timedOut: phase = .trouble(.timedOut)
      case .cannotRun: phase = .trouble(.cannotRun)
      }
      return []
    }
  }

  /// A `need` from the command becomes the screen that asks for it. `resume`: what to go on with once an unfinished change is cleared.
  private mutating func routeNeed(_ o: JoinOutcome, resume r: Resume?) {
    switch o {
    case .needsDiscard(let why):
      resume = r
      phase = .askDiscard(why: why)
    case .needsUndo(let why): phase = .needUndo(why: why)
    case .needsRejoin(let why): phase = .needRejoin(why: why)
    case .unknownNeed(let why): phase = .stuck(why: why)
    default: phase = .trouble(.unreadable)
    }
  }

  private mutating func finish() {
    plan = nil
    text = ""
  }
}
