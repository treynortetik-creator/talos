import Foundation

/// What the menu says whenever the agent is not running, or cannot be started or stopped: ONE plain reason line and ONE button. Never a bare
/// "stopping" or "not running". Pure, so every state is tested without a window.
public struct NotRunningCard: Equatable, Sendable {
  public enum Action: Equatable, Sendable {
    case start, tryAgain, startNewConversation, startAnyway, resetAndStart
  }

  /// Where the agent stands, in the words the app has for it.
  public enum State: Equatable, Sendable {
    case notStarted
    case stoppedByOwner
    /// A stop the owner did not ask for: Talos's own sentence for why, and whether trying again can work at all.
    case failed(sentence: String, retryCannotWork: Bool)
    /// Another agent holds the account; `safeToStartAnyway` is `BlockedText.offersStartAnyway`.
    case blocked(safeToStartAnyway: Bool)
    /// Start was pressed (or Talos is opening) while its background window does not answer, inside the deadline.
    case waitingToStart(canStartAnyway: Bool)
    /// A stop that is waiting for the background window, inside the deadline.
    case waitingToStop
    /// The background window did not answer for the whole deadline (or a reset did not work).
    /// `endsThreads`: thread agents are running too, and a reset ends them with everything else on that background window.
    case tmuxUnanswered(sentence: String, endsThreads: Bool = false)
    /// Talos opened and its background window has not answered yet: an agent may be running.
    case checking
    case resetting
  }

  public var reason: String
  /// nil only while a bounded wait or a reset is under way (it ends in a stated reason, never silently).
  public var action: Action?
  public var button: String?

  public static func make(_ s: State) -> NotRunningCard {
    switch s {
    case .notStarted: return .init(reason: TmuxUnansweredText.notStarted, action: .start)
    case .stoppedByOwner: return .init(reason: TmuxUnansweredText.stoppedByOwner, action: .start)
    case .failed(let sentence, let cannot):
      return .init(reason: sentence, action: cannot ? .startNewConversation : .tryAgain)
    case .blocked(let safe): return .init(reason: MacWords.anotherAgentRunning + ".", action: safe ? .startAnyway : .tryAgain)
    case .waitingToStart(let can): return .init(reason: TmuxUnansweredText.waitingToStart, action: can ? .startAnyway : nil)
    case .waitingToStop: return .init(reason: TmuxUnansweredText.waitingToStop, action: nil)
    case .tmuxUnanswered(let sentence, let threads):
      return .init(reason: sentence + " " + TmuxUnansweredText.resetWarning(endsThreads: threads), action: .resetAndStart)
    case .checking: return .init(reason: TmuxUnansweredText.checking, action: .start)
    case .resetting: return .init(reason: TmuxUnansweredText.resetting, action: nil)
    }
  }

  init(reason: String, action: Action?) {
    self.reason = reason
    self.action = action
    self.button = action.map(Self.label)
  }

  static func label(_ a: Action) -> String {
    switch a {
    case .start: return MacWords.startAgent
    case .tryAgain: return "Try again"
    case .startNewConversation: return "Start a new conversation"
    case .startAnyway: return BlockedText.startAnywayButton
    case .resetAndStart: return TmuxUnansweredText.resetButton
    }
  }
}

/// The owner's words for a background window that does not answer. No engineer words (the menu guard checks them).
public enum TmuxUnansweredText {
  public static let unanswered = "Talos can't reach its background window, so your agent can't start or stop."
  public static let resetFailed = "Talos couldn't reset its background window. Restarting your Mac clears it, then choose Start your agent."
  public static let waitingToStart = "Starting. Talos is waiting for its background window to answer, for up to half a minute."
  public static let waitingToStop = "Stopping. Talos is waiting for its background window to answer, for up to half a minute."
  public static let resetting = "Resetting Talos's background window, then starting your agent."
  public static let resetButton = "Reset and start"
  public static let checking = "Talos is checking whether your agent is already running. Its background window hasn't answered yet."
  /// What the button does, said where the button is: it ends whatever runs in that window (a running agent too), then starts the agent.
  public static func resetWarning(endsThreads: Bool) -> String {
    "Your agent may still be running. Reset and start ends anything Talos is running in the background, then starts your agent."
      + (endsThreads ? " Your thread agents that are running will end too." : "")
  }
  public static let notStarted = "Your agent hasn't been started."
  public static let stoppedByOwner = "You stopped your agent."
  /// The setup screen's line for the same states.
  public static let setupUnanswered = unanswered + " Choose Reset and start in " + MacWords.path(MacWords.tabAgent) + "."
  public static let setupWaiting = "Waiting for Talos's background window to answer, for up to half a minute\u{2026}"
  public static var all: [String] {
    [checking, resetWarning(endsThreads: false), resetWarning(endsThreads: true), unanswered, resetFailed, waitingToStart, waitingToStop, resetting, resetButton, notStarted, stoppedByOwner, setupUnanswered, setupWaiting]
  }
}
