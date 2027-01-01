import Foundation

/// What the update window and the menu say, in plain words. The updater (`AutoUpdater`) publishes one of these at every step; nothing
/// here decides anything, it only names the step. The words are the only place they are written, so a test can read them.
public enum UpdateStatus: Equatable, Sendable {
  /// Nothing asked yet since this app started.
  case idle
  case checking
  case upToDate(version: String)
  /// desktop.json has automatic updates off: a check is not made.
  case off
  /// `progress`: how much has arrived; nil before anything is known.
  case downloading(version: String, progress: DownloadProgress? = nil)
  /// The whole file is here and is being checked; nothing is installed yet.
  case verifying(version: String)
  /// Downloaded and verified; waiting for its moment. The menu offers it.
  case ready(version: String)
  /// Ready, but a session is working or someone is typing. `why` is the raw look (`UpdateWaitReason` log tokens); the window says it plainly.
  case waitingForQuiet(version: String, why: [String])
  /// #1873: an attempt stopped before anything moved (the app's own state, or a turn that began) and Talos tries again later. `why` is one plain
  /// clause. It replaces the "Getting ready" of the attempt, so the window never shows a spinner for work that is not running.
  case postponed(version: String, why: String)
  /// The owner pressed Update now, and the update goes in the moment the turn that is running ends (or typing stops).
  /// `why`: the quiet rule's raw reasons that still hold it (never Main's draft: the owner's ask overrides that). `draft`: what happens to
  /// the unsent text in Main's box (it is kept and put back after the restart, or Talos could not keep it).
  /// `threads`: Main is quiet and only thread agents (or their background work) are left; they are waited for like Main (the same
  /// 2 hours), and the window offers Update now anyway. nil whenever Main itself still holds the update: that wait cannot be skipped.
  case waitingForTurn(version: String, why: [String] = [], draft: DraftPlan = .none, threads: ThreadWait? = nil)
  /// The Talos code folder is moving to the new version and its packages are installing.
  case preparing(version: String)
  /// The new app is being put in place, then the agent restarts.
  case restarting(version: String)
  /// The agent is answering while the update still has to prove it stays healthy.
  case finishing(version: String)
  case done(version: String)
  /// A release is waiting, but the Talos code folder it would move was never accepted by the owner (`AllowUpdatesCopy`): the window
  /// offers Allow updates, and nothing runs until the owner really clicks it.
  case needsAllow(version: String, clone: String)
  /// `line`: one plain sentence; `logPath` and `cause` (the exact reason): shown behind Details.
  case failed(line: String, logPath: String, cause: String? = nil)
  /// The probe found a newer version and the full check (fetching and verifying it) has begun: no timeout runs, this stays until the
  /// updater says something else.
  case fetching(version: String)
  /// A newer version exists and Talos is not set up yet: it is installed after setup.
  case availableAfterSetup(version: String)
  /// A newer version exists, but Talos is not set to install it by itself (automatic updates are off): said, never silent.
  case available(version: String)
  /// This app is newer than the agent's code (a zip was put over an older Talos) and automatic updates are off (#1458): the window offers
  /// Finish update, which brings the code up to the app's own release and restarts the agent onto it. Never done on its own.
  case finishUpdate(version: String)
  /// The owner pressed Finish update and it waits for a quiet moment; `why` as in `waitingForQuiet`. The app itself is in already, so there
  /// is nothing to install and no button.
  case finishWaiting(version: String, why: [String])
  /// The check itself got no answer; the window says why in plain words and offers Try again.
  case couldntCheck(CheckProblem)

  /// The thread agents an Update now is still waiting for: their display names (empty when none is known). It waits as it waits for
  /// Main (the same 2-hour limit, then it says so); only the owner's Update now anyway goes ahead sooner.
  public struct ThreadWait: Equatable, Sendable {
    public var names: [String]
    /// What holds it is something running in the background, with no thread named.
    public var background: Bool
    public init(names: [String], background: Bool = false) {
      self.names = names
      self.background = background
    }
    /// "Waiting for Trip to finish", "Waiting for your thread agents to finish" for several or when none is named, or "Waiting for
    /// background work in your threads to finish" when only something running in the background is left.
    public var line: String {
      if names.isEmpty && background { return "Waiting for background work in your threads to finish" }
      if names.isEmpty { return "Waiting for your thread agents to finish" }
      let who = Set(names).count == 1 ? UpdateStatus.one(names[0]) : "your thread agents"
      return "Waiting for \(who) to finish"
    }
  }

  /// The button in the waiting line that skips the thread wait. It is never offered while Main's own turn runs.
  public static let skipThreadWaitButton = "Update now anyway"
  public var offersSkipThreadWait: Bool {
    if case .waitingForTurn(_, _, _, let t) = self { return t != nil }
    return false
  }

  /// What an Update now does with the unsent text in Main's input box.
  public enum DraftPlan: Equatable, Sendable {
    /// Nothing is typed there.
    case none
    /// A copy is saved before the update and shown to the owner after the restart (never typed back; it may be only part of the text).
    case keep
    /// It could not be read or saved safely: the update still goes ahead, and the text is lost.
    case cannotKeep
  }

  /// Why a check could not be answered. The words are plain: no server names, no file formats.
  public enum CheckProblem: Equatable, Sendable {
    case offline, server, unverified, timedOut, other
    /// The company's network: why, and what to ask its IT team (`MacProxy.blocked`).
    case network(String)
  }
  /// The request for the company's IT team, when the check was stopped by its network.
  public var forIT: String? { if case .couldntCheck(.network(let why)) = self { return JoinCopy.forIT(why) } else { return nil } }

  /// An update is downloaded and verified and not yet installed: the menu item turns into "Update to ...".
  public var pendingVersion: String? {
    switch self {
    case .ready(let v), .waitingForQuiet(let v, _), .postponed(let v, _), .waitingForTurn(let v, _, _, _): return v
    default: return nil
    }
  }

  /// The code folder that is waiting for the owner's OK, when this is that state.
  public var allowClone: String? {
    if case .needsAllow(_, let c) = self { return c }
    return nil
  }

  /// The update window's button for one update while automatic updates are off: this release only; the setting stays off (#1323).
  public static let installOnceButton = "Install this update"
  /// A newer release is known and automatic updates are off: the window offers installing just this one.
  public var offersInstallOnce: Bool {
    if case .available = self { return true }
    return false
  }

  /// This Talos is below the release's minimum: no check can ever install it, so the window offers the installer beside Try again.
  public static let downloadButton = "Download Talos for Mac"
  public static let downloadPage = URL(string: "https://github.com/treynortetik-creator/talos/releases/latest/download/Talos-Intel.dmg")!
  public var offersDownload: Bool {
    if case .failed(_, _, let cause) = self { return cause == AutoUpdate.cause(.tooOld) }
    return false
  }

  /// The window's button for the catch-up above.
  public static let finishUpdateButton = "Finish update"
  public var offersFinishUpdate: Bool {
    if case .finishUpdate = self { return true }
    return false
  }

  /// Whether "Check for Updates" may begin a check over this status: not while one is under way, an update waits, or the code folder
  /// waits for the owner's OK. And, with automatic updates OFF, not while the catch-up's "Finish update" is offered (#1463): a check
  /// would replace the offer and leave no way to press the button, so a newer release is looked for only after the finish. With them ON
  /// the offer is a shortcut beside the normal checks and never a gate.
  public func allowsNewCheck(updatesOn: Bool) -> Bool {
    !isBusy && pendingVersion == nil && allowClone == nil && (updatesOn || !offersFinishUpdate)
  }

  /// What the window says when a check was refused because the finish is pending (updates off).
  public static let finishFirstNote = "Finish the pending update first; Talos looks for newer versions after it."

  /// How full the window's download bar is, 0 to 1; nil when there is no bar (no download, or its size is not known).
  public var downloadFraction: Double? {
    if case .downloading(_, let p) = self { return p?.fraction }
    return nil
  }

  /// Still working: the window shows it is live.
  public var isBusy: Bool {
    switch self {
    case .checking, .downloading, .verifying, .preparing, .restarting, .finishing, .fetching, .finishWaiting: return true
    default: return false
    }
  }

  /// What an update does to the agents: a thread in the background helper stops with it and is woken afterwards, one in a terminal goes on.
  static let whatRestarts =
    "Your main agent and threads without a terminal window stop and start again; threads in a terminal window keep working."

  public struct Words: Equatable, Sendable {
    public var headline: String
    public var detail: String
    /// What the window shows only behind Details: the exact cause, builds, the log.
    public var more: String? = nil
  }

  public var words: Words {
    switch self {
    case .idle:
      return Words(headline: "Check for updates", detail: "Talos looks for a new version when it starts and about every hour.")
    case .checking:
      return Words(headline: "Checking for a new version", detail: "This takes a few seconds.")
    case .upToDate(let v):
      return Words(headline: "Talos is up to date (\(UpdateStatus.one(v)))", detail: "You have the newest version.")
    case .off:
      return Words(
        headline: "Automatic updates are off",
        detail: "Turn on \(MacSettingKey.autoUpdate.title) in \(MacWords.path(MacWords.tabGeneral)), then check again.")
    case .downloading(let v, let progress):
      let amount = progress.map { $0.line + " " } ?? ""
      return Words(headline: "Downloading Talos \(UpdateStatus.one(v))", detail: amount + "Talos checks the download is genuine before it uses it.")
    case .verifying(let v):
      return Words(
        headline: "Checking Talos \(UpdateStatus.one(v))",
        detail: "The download is finished. Talos is making sure it is genuine; nothing is installed yet.")
    case .ready(let v):
      return Words(
        headline: "Talos \(UpdateStatus.one(v)) is ready",
        detail: "Install it now, or Talos installs it by itself. \(UpdateStatus.whatRestarts)")
    case .waitingForQuiet(let v, let why):
      return Words(
        headline: "Waiting for a quiet moment",
        detail:
          "Talos \(UpdateStatus.one(v)) is ready, but \(UpdateStatus.quietReason(why)). Talos updates when nothing is going on, and if your agents are still working after \(Int(AutoUpdate.graceWindow / 60)) minutes it installs anyway. \(UpdateStatus.whatRestarts) Install does not wait.")
    case .postponed(let v, let why):
      let memory = why == UpdateMemory.waitingWhy || why == UpdateMemory.laterWhy  // #2115: not the doubling wait of the other holds
      return Words(
        headline: "Update to Talos \(UpdateStatus.one(v)) is waiting",
        detail: memory
          ? "\(why) Press \(AboutCopy.installButton) to install right away."
          : "\(UpdateStatus.one(why)) Talos tries again later, less often each time. Press \(AboutCopy.installButton) to try right away.")
    case .waitingForTurn(let v, let why, let draft, let threads):
      let note: String
      switch draft {
      case .none: note = ""
      case .keep: note = " Talos will keep a copy of your unsent text and show it to you after the restart."
      case .cannotKeep: note = " Talos couldn\u{2019}t keep a copy of your unsent text, so it will be lost when your agent restarts."
      }
      if let threads {
        return Words(
          headline: threads.line,
          detail:
            "Talos \(UpdateStatus.one(v)) goes in when they finish. To go now, press Update now anyway: anything they were still working on is cut off. After the update they go on with it, or ask you first.\(note)"
        )
      }
      return Words(
        headline: UpdateStatus.waitHeadline(why),
        detail: "Talos \(UpdateStatus.one(v)) goes in the moment this is over. If your agent is working then, that work is cut off, and Talos sends it again or tells you.\(note)")
    case .preparing(let v):
      return Words(headline: "Getting ready for Talos \(UpdateStatus.one(v))", detail: "Updating your Talos code folder and its packages.")
    case .restarting(let v):
      return Words(
        headline: "Restarting your agent",
        detail: "Installing Talos \(UpdateStatus.one(v)). Your agent then picks up its conversation where it left off.")
    case .finishing:
      return Words(headline: "Your agent is ready. Finishing the last checks.", detail: "You can send a message now.")
    case .done(let v):
      return Words(headline: "Done", detail: "Talos is now on \(UpdateStatus.one(v)).")
    case .needsAllow(_, let clone):
      return Words(headline: AllowUpdatesCopy.title, detail: AllowUpdatesCopy.body(clone))
    case .failed(let line, let logPath, let cause):
      return Words(
        headline: "The update didn\u{2019}t work", detail: UpdateStatus.one(line),
        more: (cause.map { "The exact reason: \(UpdateStatus.one($0)). " } ?? "") + "The log is \(UpdateStatus.one(logPath)).")
    case .fetching(let v):
      return Words(headline: "Getting Talos \(UpdateStatus.one(v))\u{2026}", detail: "Talos is fetching the update and checking it is genuine.")
    case .availableAfterSetup(let v):
      return Words(headline: "Talos \(UpdateStatus.one(v)) is available", detail: "It will be installed after setup.")
    case .available(let v):
      return Words(
        headline: "Talos \(UpdateStatus.one(v)) is available",
        detail:
          "Automatic updates are off. Press \(UpdateStatus.installOnceButton) to install just this one, or turn on \(MacSettingKey.autoUpdate.title) in \(MacWords.path(MacWords.tabGeneral)).")
    case .finishUpdate(let v):
      return Words(
        headline: "Finish updating Talos",
        detail:
          "Talos \(UpdateStatus.one(v)) is installed, but your agent is still running the code of an older version. Press \(UpdateStatus.finishUpdateButton) to bring it up to date; your agent restarts once.")
    case .finishWaiting(let v, let why):
      let next =
        why.contains(UpdateWaitReason.setupInUse.logToken)
        ? "Finish setup or close its window, and the update goes on by itself." : "The update goes on by itself when nothing is going on."
      return Words(
        headline: "Waiting for a quiet moment", detail: "Talos \(UpdateStatus.one(v)) is installed, but \(UpdateStatus.quietReason(why)). \(next)")
    case .couldntCheck(let why):
      let headline = "Talos couldn\u{2019}t check for updates"
      switch why {
      case .offline: return Words(headline: headline, detail: "You seem to be offline. Connect to the internet, then try again.")
      case .server: return Words(headline: headline, detail: "Talos couldn\u{2019}t reach the update server. Try again in a little while.")
      case .unverified:
        return Words(headline: headline, detail: "The update file couldn\u{2019}t be verified, so Talos did not use it. Try again later.")
      case .timedOut: return Words(headline: headline, detail: "It took too long to get an answer. Check your internet connection, then try again.")
      case .network(let why): return Words(headline: headline, detail: why)
      case .other: return Words(headline: headline, detail: "Something went wrong while checking. Try again in a little while.")
      }
    }
  }

  /// The plain headline for what an Update now still waits for (first reason first). Main's draft is not one: the owner's ask overrides it.
  static func waitHeadline(_ why: [String]) -> String { UpdateWaitReason.words(for: why).headline }

  /// A version or a line on one line, with no control characters (these come from a feed or a log).
  static func one(_ s: String) -> String { UpdateRestartLine.oneLine(s) }

  /// The first reason Talos is waiting, as a clause.
  static func quietReason(_ why: [String]) -> String { UpdateWaitReason.words(for: why).clause }
}

/// The menu item that opens the update window.
public enum UpdateMenu {
  public static let checkTitle = "Check for Updates\u{2026}"

  public static func title(_ s: UpdateStatus) -> String {
    guard let v = s.pendingVersion else { return checkTitle }
    if case .waitingForTurn(_, _, _, let t?) = s {
      return "Update to \(UpdateStatus.one(v)): w\(t.line.dropFirst())\u{2026}"
    }
    if case .waitingForTurn(_, let why, _, _) = s {
      return "Update to \(UpdateStatus.one(v)): \(UpdateStatus.waitHeadline(why).replacingOccurrences(of: "Waiting: ", with: "").lowercasedFirst)\u{2026}"
    }
    if case .postponed(_, let why) = s {
      return "Update to \(UpdateStatus.one(v)) is waiting: \(UpdateStatus.one(why).lowercasedUnlessName.trimmingCharacters(in: CharacterSet(charactersIn: ".")))\u{2026}"
    }
    return "Update to \(UpdateStatus.one(v))\u{2026}"
  }

  /// The dot beside the title: an update is waiting for the owner.
  public static func showsDot(_ s: UpdateStatus) -> Bool { s.pendingVersion != nil }
}

/// The one-time banner: shown once per version, the first time it is ready. "Later" keeps it pending without asking again.
public enum UpdateBanner {
  public static func announce(_ s: UpdateStatus, announced: Set<String>) -> String? {
    guard let v = s.pendingVersion, !announced.contains(v) else { return nil }
    if case .postponed(_, let why) = s { return "Talos \(UpdateStatus.one(v)) is waiting to update. \(UpdateStatus.one(why))" }  // #1872: never "ready" while the app's own gate holds it
    return "Talos \(UpdateStatus.one(v)) is ready to update."
  }
}

/// Every word of the question "Allow Talos to update itself?" and of the places that point at it (the update window, the menu bar menu,
/// Help, the line in the default thread). One place, so a test can check that no screen sends the owner to a window that is not there.
public enum AllowUpdatesCopy {
  public static let title = "Allow Talos to update itself?"
  public static let allowButton = "Allow updates"
  public static let notNowButton = "Not now"
  /// The Talos menu bar menu's item; it shows only while an answer is owed.
  public static let menuItem = "Allow updates\u{2026}"
  public static func body(_ clone: String, home: String = NSHomeDirectory()) -> String {
    "Talos keeps itself up to date from this folder: \(shownPath(clone, home: home)). Allow it if this is where you installed Talos."
  }
  /// The folder on one line, with the home folder as ~ and the middle cut out when it is long (the ends are what the owner recognises).
  public static func shownPath(_ clone: String, home: String = NSHomeDirectory(), limit: Int = 56) -> String {
    var p = UpdateRestartLine.oneLine(clone)
    if !home.isEmpty && home != "/" && (p == home || p.hasPrefix(home + "/")) { p = "~" + p.dropFirst(home.count) }
    guard p.count > limit, limit > 8 else { return p }
    let keep = limit - 1
    let head = keep / 3
    return String(p.prefix(head)) + "\u{2026}" + String(p.suffix(keep - head))
  }
  /// The Keychain could not be read, so Talos cannot tell whether updates were allowed (it does not ask a question it cannot check).
  public static func keychainUnreadable(_ status: Int32) -> String {
    "Talos couldn't read its saved answer from the Keychain (error \(status)), so it can't tell whether you allowed updates. "
      + "Check that the login keychain is unlocked, then choose Check for Updates again."
  }
  /// Where the owner finds the question again after Not now.
  public static let whereToAnswer = "Choose \(menuItem) in the Talos menu bar menu, or press \(allowButton) in the update window."
}

/// The words of the About window: the version, and the update check's answer inline. The update words themselves are `UpdateStatus.words`.
public enum AboutCopy {
  public static let checkButton = "Check for Updates"
  public static let tryAgainButton = "Try again"
  public static let installButton = "Install"
  /// The check button reads Try again after a check that got no answer.
  public static func checkButtonTitle(_ s: UpdateStatus) -> String {
    switch s {
    case .couldntCheck, .failed: return tryAgainButton
    default: break
    }
    return checkButton
  }
  public static func version(_ v: String) -> String { "Version \(UpdateRestartLine.oneLine(v))" }
  /// The build number, smaller under the version; nil when there is none or it only repeats the version.
  public static func build(_ b: String?, version: String) -> String? {
    guard let b, !b.isEmpty, b != version else { return nil }
    return "Build \(UpdateRestartLine.oneLine(b))"
  }
  /// Nothing is said until the owner has checked (or an update is already known).
  public static func headline(_ s: UpdateStatus) -> String {
    switch s {
    case .idle: return ""
    case .checking: return "Checking\u{2026}"
    default: return s.words.headline
    }
  }
  public static func detail(_ s: UpdateStatus) -> String? {
    switch s {
    case .idle, .checking: return nil
    default: return s.words.detail
    }
  }
  /// Update now is offered while an update waits for the owner (ready, or waiting for a quiet moment); not once it is going in.
  public static func offersUpdateNow(_ s: UpdateStatus) -> Bool {
    switch s {
    case .ready, .waitingForQuiet, .postponed: return true
    default: return false
    }
  }
}

extension String {
  fileprivate var lowercasedFirst: String { prefix(1).lowercased() + dropFirst() }
  /// A reason that begins with a name ("Talos stopped because...") keeps its capital inside a sentence; any other loses it.
  fileprivate var lowercasedUnlessName: String { hasPrefix("Talos") ? self : lowercasedFirst }
}
