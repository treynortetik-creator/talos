import Foundation

/// What the menu under the Talos head shows, decided apart from SwiftUI so a test can walk it.
public enum StatusMenuModel {
  /// Where the agent stands, as far as the status line cares.
  public enum Agent: Equatable, Sendable {
    /// Nothing wrong with it.
    case up
    /// Not started, or the owner stopped it.
    case off
    /// A press is waiting for Talos's background window (or it is being checked or reset).
    case waitingToStart
    case starting
    case stopping
    case stopped
    case notAnswering
  }

  /// Everything the status line is decided from.
  public struct Facts: Equatable, Sendable {
    /// The agent is on another Mac now: the line that says so (`MovedAway.title`).
    public var moved: String?
    public var quitStopping = false
    /// Setup has still to be done (the same rule that opens the setup screens).
    public var setupNeeded = false
    public var configUnreadable = false
    /// Another agent holds the account, so a start is refused.
    public var blocked = false
    public var agent = Agent.up
    /// The agent's Claude sign-in is missing or lapsed, as the app has seen it on screen or been told by the background helper.
    public var signedOut = false
    /// The agent waits on a question at this Mac.
    public var needsYouHere = false
    /// That question has no Talos popup: only the agent's own screen takes the answer.
    public var answerOnScreen = false
    /// The Talos window is signed out, or signed in as a device this Mac does not know.
    public var notConnected = false
    public var serverUnreachable = false
    /// Talos knows why it can't connect to its server and what to do: Settings, Your agent says it.
    public var serverReasonKnown = false
    /// Another copy of Talos took this one's place at the server. That copy may be serving the phone.
    public var takenOver = false
    /// A notice or a helper problem that Settings explains.
    public var needsALook = false
    public var badge = 0
    /// A server is joined and this Mac is not carrying the agent's messages to it.
    public var phoneCut = false
    /// The Talos server is the one inside this app: there is no phone to speak of.
    public var thisMacOnly = false
    /// A server is joined and nothing has confirmed the connection yet.
    public var checking = false
    /// What the owner calls the agent.
    public var agentName = "Talos"
    public init() {}
  }

  /// The one button that may stand under the status line. None of them ends anything.
  public enum Fix: Equatable, Sendable, CaseIterable {
    case setUp, seeBlocked, startAgent, seeAgent, showScreen, signIn, connectMac, tryAgain, showWaiting, seeMoved
  }

  public struct Status: Equatable, Sendable {
    public var line: String
    public var fix: Fix?
    public init(_ line: String, _ fix: Fix? = nil) {
      self.line = line
      self.fix = fix
    }
  }

  private static let starting = "Talos is starting your agent\u{2026}"
  private static let stopping = "Talos is stopping your agent\u{2026}"
  private static let look = Status("Something needs a look", .seeAgent)

  /// First match wins: what stops Talos, then what waits for the owner, then what is worth a look, then "working".
  public static func status(_ f: Facts) -> Status {
    if let moved = f.moved { return Status(moved, .seeMoved) }
    if f.quitStopping { return Status(stopping) }
    if f.setupNeeded { return Status("Talos isn't set up yet", .setUp) }
    if f.configUnreadable { return look }  // nothing was started and nothing will be: never "off" with a Start that cannot work
    if f.blocked { return Status("Another agent is using your account", .seeBlocked) }
    switch f.agent {
    case .off: return Status("Your agent is off", .startAgent)
    case .waitingToStart: return Status(starting)
    case .stopping: return Status(stopping)
    case .stopped: return Status("Your agent has stopped", .seeAgent)
    case .notAnswering: return Status("Your agent isn't answering", .seeAgent)
    case .up, .starting: break
    }
    // A network block and an expired sign-in can look the same to the helper.
    if f.signedOut { return Status("Your agent can’t access Claude", .signIn) }
    if f.notConnected { return Status("This Mac isn't connected", .connectMac) }
    if f.serverUnreachable { return Status("Talos can't reach its server", f.serverReasonKnown ? .seeAgent : .tryAgain) }
    // before the phone: this Mac's own connection is down then too, but the other copy may have the phone
    if f.takenOver { return Status("Another copy of Talos took over", .seeAgent) }
    let question = f.answerOnScreen ? Fix.showScreen : .seeAgent
    // a question at this Mac is often why the phone is cut off: the line says the phone, and the button still leads to the question
    // not while the agent is still starting, when nothing can reach it yet
    if f.phoneCut, f.agent != .starting || f.needsYouHere { return Status(f.thisMacOnly ? "Your agent isn't connected yet" : "Your phone can't reach your agent", f.needsYouHere ? question : nil) }
    if f.needsYouHere { return Status("Your agent needs you on this Mac", question) }
    if f.agent == .starting { return Status(starting) }
    if f.badge > 0 { return Status(f.badge == 1 ? "1 thing is waiting for you" : "\(f.badge) things are waiting for you", .showWaiting) }
    if f.needsALook { return look }
    if f.checking { return Status("Talos is checking the connection\u{2026}") }
    return Status("\(f.agentName) is working")
  }

  /// The page the badge's number is counted from (the cards waiting for the owner).
  public static let waitingPath = "/"

  /// How an agent on the SDK stands, from the background helper's status file, and whether its Claude sign-in is known to be gone.
  /// The published phase is read before the live process: a process can be there while the helper is still starting it, or has
  /// given up on it. The sign-in is known gone only from the helper's login question or its `claudeSignInNeeded`: their absence says
  /// nothing (not "signed in").
  /// `downFor`: how long no process has been seen (`DownClock`). A restart, an update or a reboot leaves none until the new helper
  /// publishes its start, so it reads as starting for `downGrace` seconds before it reads as not answering.
  public static func sdkAgent(status data: Data?, running: Bool, stuck: Bool, helperProblem: Bool, downFor: Double) -> (agent: Agent, signedOut: Bool) {
    let pending = SdkMainStop.loginPending(data)
    let phase = data.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }?["phase"] as? String
    let agent: Agent
    if phase == "starting" || phase == "waiting_to_restart" {
      agent = .starting
    } else if phase == "blocked" {
      agent = .notAnswering
    } else if running {
      agent = stuck ? .notAnswering : .up
    } else if pending {
      agent = .up  // a start that stopped at the sign-in reads as signed out, not as a failure or as off
    } else if SdkMainStop.helperStopped(data) {
      agent = SdkMainStop.read(data) != nil ? .stopped : .off
    } else if data == nil && !helperProblem {
      agent = .starting
    } else {
      agent = downFor < downGrace ? .starting : .notAnswering
    }
    return (agent, pending || SdkMainStop.signInNeeded(data))
  }

  public static let downGrace: Double = 60

  /// How long an agent has been seen down, on a monotonic clock the caller reads. It starts again once the agent runs.
  public struct DownClock: Equatable, Sendable {
    private var since: Double?
    public init() {}
    public mutating func downFor(running: Bool, now: Double) -> Double {
      guard !running else {
        since = nil
        return 0
      }
      let first = since ?? now
      since = first
      return now - first
    }
  }

  /// The server's health checks. One failure says nothing: it asks for a second look soon, and two in a row count.
  public struct RelayChecks: Equatable, Sendable {
    public static let retrySeconds: Double = 5
    public private(set) var failures = 0
    private var retryDue = false
    public init() {}
    public var unreachable: Bool { failures >= 2 }
    /// Takes one answer. Returns the seconds after which to check again; nil when it was good or a recheck is already waiting.
    public mutating func answered(ok: Bool) -> Double? {
      guard !ok else {
        failures = 0
        return nil
      }
      failures += 1
      guard !retryDue else { return nil }
      retryDue = true
      return Self.retrySeconds
    }
    /// The waiting recheck is being made now.
    public mutating func retrying() { retryDue = false }
  }

  /// "Sign in to Claude…" under the status line's group. With the agent on the SDK it always stands, since the app cannot always
  /// tell that the sign-in ran out there; on the terminal only when one is needed. Never beside the same button above.
  public static func showsSignIn(onSdk: Bool, signedOut: Bool, fix: Fix?) -> Bool { (onSdk || signedOut) && fix != .signIn }

  /// "Connect this Mac…" stands in the menu whenever a set-up Mac's window is not connected, whatever the status line's button is: the
  /// window's page sends people to it by name. Never twice; before setup the menu's way on is "Set up Talos…".
  public static func showsConnect(setupNeeded: Bool, notConnected: Bool, fix: Fix?) -> Bool { !setupNeeded && notConnected && fix != .connectMac }

  /// The Your agent card's "Quit Talos and stop my agent": wherever its plain Stop cannot end the agent (a host that keeps it
  /// running, or the background helper running it). Elsewhere the card's Stop does.
  public static func offersQuitAndStop(keepsAgent: Bool, onSdk: Bool) -> Bool { keepsAgent || onSdk }

  /// A notice the Mac window can put away. An unreadable file (settings, or the threads' saved sessions) stands until it is fixed,
  /// and a question at this Mac until it is answered.
  public static func canDismiss(_ notice: String) -> Bool {
    !notice.isEmpty && !SupervisorNotice.isConfigUnreadable(notice) && !notice.hasPrefix(SupervisorNotice.needsYou)
      && !WorkersFileRead.isFileNotice(notice) && !notice.hasPrefix(WorkersFileRead.entriesNoticeLead)
  }

  public static func title(_ fix: Fix) -> String {
    switch fix {
    case .setUp: return OnboardingCopy.menuSetUp
    case .seeBlocked, .seeAgent, .showScreen, .seeMoved: return "See what to do\u{2026}"
    case .startAgent: return MacWords.startMyAgent
    case .signIn: return MacWords.signInToClaude
    case .connectMac: return MacWords.connectThisMac
    case .tryAgain: return "Try again"
    case .showWaiting: return "Show me"
    }
  }

  /// "Restart my agent" is hidden before setup, and while the fix button already starts the agent: one button for one thing.
  public static func showsRestart(configured: Bool, fix: Fix?) -> Bool { configured && fix != .startAgent }

  /// One Quit item, worded by what is running: a host that keeps the agent, or one that stops it with the app.
  public static func quitTitle(keepsAgent: Bool) -> String { keepsAgent ? MacWords.quitKeepsAgent : MacWords.quitStopsAgent }

  /// The lines Settings shows about an agent that is not running: the card's reason, then Talos's own notice.
  public static func noticeLines(card: String?, liveNotice: String) -> [String] {
    var lines: [String] = []
    if let card { lines.append(card) }
    if !liveNotice.isEmpty, liveNotice != card { lines.append(liveNotice) }
    return lines
  }

  /// "Connect a phone…": only once setup is done (before that the setup screen has the phone step).
  public static func connectPhoneTitle(setupDone: Bool) -> String? { setupDone ? MacWords.connectAPhone : nil }
}

/// Where "Settings…" goes, always in the Talos window: the page where it can show This Mac, else this app's own Settings over the window
/// (the cover). A page that is still loading gets a moment first.
public enum SettingsDoor: Equatable, Sendable {
  case page(String), cover, waitThenCover

  public static let path = "/settings"
  /// A tab of "This Mac" there (apps/web settingsSections.ts): "general", "agent", "accounts", "permissions" or "setup".
  public static func path(_ tab: String) -> String { "\(path)/this-mac?section=mac-\(tab)" }

  public struct Facts: Sendable {
    public var hasRelay, servesMac, moved, partShows: Bool
    public var sinceAsked: Double
    public var page: PageState
    /// `servesMac`: the page says it shows This Mac. `moved`: the agent is on another Mac. `partShows`: a native part of Settings is on
    /// screen. `sinceAsked`: seconds since "Settings…" last went to the page.
    public init(hasRelay: Bool, servesMac: Bool, moved: Bool, partShows: Bool, sinceAsked: Double, page: PageState) {
      (self.hasRelay, self.servesMac, self.moved, self.partShows, self.sinceAsked, self.page) = (hasRelay, servesMac, moved, partShows, sinceAsked, page)
    }
  }

  public static func choose(tab: String?, _ f: Facts) -> SettingsDoor {
    // chosen again within 10 s with no part on screen: this app's own, whatever the page says
    guard f.hasRelay, !f.moved, f.partShows || f.sinceAsked >= 10 else { return .cover }
    if f.page == .loading { return .waitThenCover }
    return f.page == .signedIn && f.servesMac ? .page(tab.map { path($0) } ?? path) : .cover
  }
}
