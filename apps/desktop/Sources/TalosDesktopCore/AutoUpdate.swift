import Foundation

/// The Mac app's own updater, the parts that decide (the live half is TalosSupervisor's `AutoUpdater`). On launch and about every hour,
/// while `desktop.json` `auto_update` is on: the signed manifest is fetched from the feed and checked against the pinned key
/// (`ReleaseManifest`); a newer release's zip is downloaded and checked (its sha256 here, then install.sh `--check-only`: codesign,
/// Gatekeeper and the Developer ID team); then it waits for quiet (`QuietWait`, `BackgroundWork`) and, when agents are mid-turn, gives them `graceWindow` before it installs and
/// restarts them anyway (#1827), and hands the
/// rest to `auto-update-apply.sh`, which moves the bridge checkout to the release's commit and swaps the app through install.sh.
public enum AutoUpdate {
  /// The public repo's releases, where release-publish.sh puts each one with its notes.
  public static let releasesPage = "https://github.com/treynortetik-creator/talos/releases"
  /// The feed when `update_feed_url` is not set: the public repo's newest release. The trust check never looks at it.
  public static let defaultFeed = releasesPage + "/latest/download/"
  public static let manifestName = "latest.json"
  public static let sigName = "latest.json.sig"
  /// How often a Mac looks for a release: every hour, so a release waits at most about an hour, not six. Each look moves by up to
  /// `checkJitter` either way (random per check) so a fleet does not ask the feed in the same second.
  public static let checkEvery: Double = 3600
  public static let checkJitter: Double = 600
  /// The longest the owner's Update now waits for typing to stop (an automatic update no longer gives up: #1827 forces it after `graceWindow`).
  public static let quietCap: Double = 2 * 3600
  /// #1827: when an update is due and an agent is mid-turn, the owner is told and the turns get this long (3 minutes) to end; then the update
  /// installs and restarts even if they have not. All idle sooner: it goes at once. Typing in a client, or a message from the owner, still holds it.
  public static let graceWindow: Double = 180
  /// A key in an attached client this recently: the owner may be typing.
  public static let keysQuiet: Double = 120
  /// The launch catch-up only (#1484): a thread session's draft, keys or busy read that has held on one unchanged pane, with no key in an
  /// attached client, for this long (30 minutes: about 120 times the 15 s a live turn needs to rewrite its pane) no longer holds the catch-up.
  public static let catchupStaleHold: Double = 1800
  /// Quiet must be seen this many looks in a row (a look every `quietPoll` seconds) before anything moves.
  public static let quietLooks = 2
  public static let quietPoll: Double = 30
  /// `UpdateWaitReason.mainDraft` as the quiet look carries it.
  public static let mainDraftReason = UpdateWaitReason.mainDraft.logToken
  /// An automatic update that waits on unsent text in Main's box goes anyway once the text has been the same this long (a copy is saved).
  public static let draftStaleAfter: Double = 2 * 3600
  /// How a quiet look's reason for background work under a thread's session begins.
  public static let threadBackgroundReason = UpdateWaitReason.threadBackgroundPrefix
  /// `UpdateWaitReason.isThread` of a quiet look's reason.
  public static func isThreadReason(_ why: String) -> Bool { UpdateWaitReason(logToken: why).isThread }
  /// `UpdateWaitReason.threadId` of a quiet look's reason.
  public static func threadId(in why: String) -> String? { UpdateWaitReason(logToken: why).threadId }
  /// The folder under the Talos home where the updater keeps its downloads and records (0700).
  public static let folder = "auto-update"
  /// The owner's warning before Talos quits for an update; a message from the owner in it postpones the update.
  public static let noticeFor: Double = 120
  /// From the notice to the install (#2070): the notice, then the last quiet looks. A slow prepare adds to it, so `noticeLine` says "about".
  public static let noticeToInstall: Double = noticeFor + Double(quietLooks) * quietPoll
  /// After a postponement (the owner wrote, or a session got busy), the earliest the next try may start.
  public static let postponeFor: Double = 30 * 60
  /// A release that failed is not tried again for this long.
  public static let retryFailedAfter: Double = 24 * 3600
  /// An update whose swap has not said how it ended by then is over: its group is stopped and the checkout put back.
  public static let applyCap: Double = 30 * 60

  /// The feed's base address from the setting (nil or empty: `defaultFeed`), ending in "/". https only; `allowLocal` (tests, never
  /// the app) also takes file:// and http on the loopback address.
  public static func feedBase(_ setting: String?, allowLocal: Bool = false) -> URL? {
    var s = (setting ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if s.isEmpty { s = defaultFeed }
    if !s.hasSuffix("/") { s += "/" }
    guard let u = URL(string: s), let scheme = u.scheme?.lowercased(), u.query == nil, u.fragment == nil, u.user == nil else {
      return nil
    }
    if scheme == "https", let h = u.host, !h.isEmpty { return u }
    if allowLocal, scheme == "file" { return u }
    if allowLocal, scheme == "http", u.host == "127.0.0.1" { return u }
    return nil
  }

  /// A file beside the manifest on the feed (the names are checked by the manifest's own rules first).
  public static func fileURL(_ base: URL, _ name: String) -> URL? { URL(string: name, relativeTo: base)?.absoluteURL }

  // MARK: the owner's one line

  /// The main chat's one line after an update. `restarted`: the update restarted Main, so a task it was in the middle of was stopped (#2071).
  /// `stoppedWork`: the names of the threads whose background work the helper's restart ended; the helper wakes each and tells it what is gone.
  public static func updatedLine(_ version: String, restarted: Bool, stoppedWork: [String] = []) -> String {
    let line = restarted ? restartedLine(version) : "Talos updated to \(oneLine(version))."
    guard !stoppedWork.isEmpty else { return line }
    let shown = stoppedWork.prefix(5).map { "\u{201C}\(oneLine($0))\u{201D}" }.joined(separator: ", ")
    let more = stoppedWork.count > 5 ? " and \(stoppedWork.count - 5) more" : ""
    let who = stoppedWork.count == 1 ? "that thread" : "those threads"
    return line + " This stopped background work in \(shown)\(more). Talos tells \(who) what was stopped, so it can be started again."
  }

  /// How the apply script's warnings about agent folders begin (`folders_warn` in auto-update-apply.sh). The script puts a warning about the kit
  /// release itself first, so a `kit_warning` that begins with this holds nothing else.
  public static let foldersWarningStart = "not every agent folder"

  /// The update went through but the apply script's kit step said something (`kit_warning`, #1893): a second plain line, so the owner knows the
  /// agent still has the tools it had. The raw reason ("sealed with other content; bump kit/VERSION", "no python3 for the kit release", ...) is
  /// for the audit row only. When the only thing said is that an agent folder did not follow, the tools ARE the new ones and the line says what is not;
  /// every other reason, known or not, is the first line, and the update tries the kit again at the next update.
  public static func kitWarningLine(_ version: String, warning: String) -> String {
    if warning.hasPrefix(foldersWarningStart) {
      return "Updated to \(oneLine(version)), but some of your agent's own files could not be updated. Talos will try again with the next update."
    }
    return "Updated to \(oneLine(version)), but your agent's tools could not be updated, so it keeps the previous ones. Talos will try again with the next update."
  }

  /// Automatic updates are off and this app is newer than the agent's code (#1458): said once; the update window offers Finish update.
  public static func finishUpdateLine(_ version: String) -> String {
    "Talos \(oneLine(version)) is installed, but your agent still runs the code of an older version. Open the Talos update window and press "
      + "\(UpdateStatus.finishUpdateButton) to bring it up to date."
  }

  /// A build for the owner's eyes: a commit's first 7 characters, or the text itself (one line, at most 24 characters).
  public static func shortBuild(_ build: String) -> String {
    let b = oneLine(build).trimmingCharacters(in: .whitespaces)
    let hex = b.count >= 7 && b.allSatisfy { $0.isHexDigit && $0.isASCII }
    return hex ? String(b.prefix(7)) : String(b.prefix(24))
  }

  /// The relay is on an older build than the update: said plainly, with who can do something about it. The relay does not follow releases by
  /// itself, and nothing waits for it.
  public static let relayBehindLine =
    "Your Talos server is on an older version. Ask whoever runs your server to update it. Until then your phone may say that Talos is newer than the app. "
      + "Talos on this Mac doesn\u{2019}t wait for it: it installs when nothing is going on, or when you press \(AboutCopy.installButton)."

  /// Behind Details: both builds and the step for whoever runs the server. `relay`: the build the relay reports; `app`: the update's.
  public static func relayBehindDetails(version: String, relay: String, app: String) -> String {
    "The Talos server is on build \(shortBuild(relay)). Talos \(oneLine(version)) is build \(shortBuild(app)). "
      + "To update a server in Railway, open its project, then Deployments, then Redeploy, and check again here."
  }

  // The lines the update window shows for a check that could not finish. Plain words; the details are in the log.
  public static let draftLostLine = "Talos couldn\u{2019}t keep your unsent text in the main chat while it updated, so it is gone. Sorry."
  public static let noKeyLine = "This copy of Talos can\u{2019}t check for updates (it is a development build)."
  public static let badFeedLine = "Talos can\u{2019}t use the update address that is set. Clear it in the Talos settings file to use the default."
  public static let unreachableLine = "Talos couldn\u{2019}t reach the update server. Check your internet connection and try again."
  public static let downloadFailedLine = "The download didn\u{2019}t finish. Check your internet connection and try again."
  public static func cloneNeedsOKLine(_ clone: String) -> String {
    "Talos needs your OK before it can update: it has not used the Talos code folder \(oneLine(clone)) before. "
      + "\(AllowUpdatesCopy.whereToAnswer) Allow updates only if it is the folder you installed from."
  }
  public static let notHealthyLine = "Talos can\u{2019}t update right now because your agent isn\u{2019}t running normally. To install it anyway, press \(AboutCopy.tryAgainButton), then \(AboutCopy.installButton)."
  /// The agent runs, only its link to the server is down (#1618): the menu says "Agent: running", so the window must not blame the agent.
  public static let notConnectedLine =
    "Talos can\u{2019}t update right now because this Mac isn\u{2019}t connected to your Talos server. Check your internet connection, choose \(MacWords.restartMyAgent) in the Talos menu, then try again."
  public static let sdkRestartLine = "Talos will close and reopen to install the update. Your agent restarts right after, so it runs the new version."
  public static let cannotRestartLine =
    "Talos can\u{2019}t update right now because your agent might not come back after a restart. Check the Talos window, then try again."
  public static func busyLine(_ version: String, old: String) -> String {
    "Talos couldn\u{2019}t update to \(oneLine(version)): your agent was busy for 2 hours. Still on \(oneLine(old)). Try again when it is idle."
  }
  /// An Update now anyway that could not save the list of the threads it would cut off: it stops before it changes anything.
  public static func interruptedListLine(_ version: String, old: String) -> String {
    "Talos didn\u{2019}t update to \(oneLine(version)): it couldn\u{2019}t save the list of the threads it would interrupt, so it stopped before changing anything. Still on \(oneLine(old)). Try again."
  }
  /// An update failed and Talos could not check that the app and its code went back together: the record stays until Try again passes.
  public static func repairLine(_ version: String, old: String) -> String {
    "Talos couldn\u{2019}t update to \(oneLine(version)), and it couldn\u{2019}t check that everything went back to \(oneLine(old)), so Talos may not work properly. Choose Check for Updates in the Talos menu, then press Try again."
  }
  /// The launch catch-up failed or was cut off, and its files could not be put back: which version they are of is not known until a later launch
  /// manages it, so the line names none.
  public static func notPutBackLine(_ version: String) -> String {
    "Talos couldn\u{2019}t update your agent to \(oneLine(version)), and it couldn\u{2019}t put its own files back, so Talos may not work properly. It tries again the next time you open Talos."
  }
  public static func pausedLine(_ version: String, old: String) -> String {
    "Talos \(oneLine(version)) didn\u{2019}t start properly on this Mac, so updates to it are paused for a week. Still on \(oneLine(old))."
  }
  public static func triedLine(_ version: String, old: String) -> String {
    "Talos couldn\u{2019}t update to \(oneLine(version)) a short while ago. It tries again within a day. Still on \(oneLine(old))."
  }

  /// The commit a relay build names: a bare sha (7 to 40 hex), or the hex of a `git describe` (`tag-N-g<hex>`, maybe `-dirty`), lowercase.
  /// Anything else (a tag, a package version) names no commit, so nothing is claimed about it.
  public static func relayHex(_ build: String) -> String? {
    let b = oneLine(build).trimmingCharacters(in: .whitespaces).lowercased()
    func hex(_ s: String) -> Bool { (7...40).contains(s.count) && s.allSatisfy { $0.isASCII && $0.isHexDigit } }
    if hex(b) { return b }
    let core = b.hasSuffix("-dirty") ? String(b.dropLast(6)) : b
    guard let r = core.range(of: "-g", options: .backwards) else { return nil }
    let tail = String(core[r.upperBound...])
    return hex(tail) ? tail : nil
  }

  public static func postponedLine(_ version: String) -> String {
    "Talos postponed the update to \(oneLine(version)); it tries again when nothing is going on."
  }

  /// The health gate put the previous app back.
  public static func unhealthyLine(_ version: String, old: String) -> String {
    "Talos \(oneLine(version)) didn't start properly, so it went back to \(oneLine(old)). The update is paused for a week."
  }

  /// The same way back after the owner's own press with an agent that was down already: that says nothing against the release, so it is not paused.
  public static func agentStillDownLine(_ version: String, old: String) -> String {
    "Your agent didn\u{2019}t start with Talos \(oneLine(version)) either, so Talos went back to \(oneLine(old)). "
      + "Check the Talos window for what stops your agent, then try again."
  }
  /// Finish update's form: the app stays, only the agent's code went back, and the next launch takes the step up again.
  public static func agentStillDownFinishLine(_ version: String) -> String {
    "Your agent didn\u{2019}t start with Talos \(oneLine(version)) either, so it went back to its older code. "
      + "Check the Talos window for what stops your agent. Once it runs, quit Talos and open it again to finish the update."
  }
  /// The cause behind Details for both.
  public static let agentWasDownCause = "your agent was not running before the update either"

  /// The health gate could not put the previous app back: the kept copy is still there.
  public static func rollbackFailedLine(_ version: String, old: String) -> String {
    "Talos \(oneLine(version)) didn't start properly, and going back to \(oneLine(old)) failed. The previous version is kept as "
      + ".Talos.app.previous beside Talos.app in your Applications folder; the update is paused for a week."
  }

  /// The grace window's warning (`graceWindow`): what really happens. Main restarts; a thread on the Mac keeps working through the swap; a thread
  /// running in the background helper has its current turn cut off (and resent, or the owner told).
  public static func graceLine(_ version: String) -> String {
    "Talos \(oneLine(version)) is ready. It installs in \(Int(graceWindow / 60)) minutes, or sooner if your agents are idle. Your main agent restarts. "
      + "Threads keep working, except a thread that runs in the background helper: its current turn is cut off, and Talos sends it again or tells you."
  }

  /// The most an update that cannot start (the app or Main is not in a state to restart) waits between tries: it doubles from `postponeFor`.
  public static let gateBackoffCap: Double = 6 * 3600

  /// #1873: the clause the window gives for a postponed attempt (`UpdateStatus.postponed`).
  /// `agentUp`: the agent itself runs, so what is not healthy is this Mac's connection.
  public static func postponedWhy(notHealthy: Bool, agentUp: Bool = false) -> String {
    if notHealthy, agentUp { return "This Mac isn\u{2019}t connected to your Talos server." }
    return notHealthy ? "Your agent isn\u{2019}t running normally." : "Your main agent might not come back after a restart."
  }

  /// Said once when the update cannot go in because of the app's own state (`reason`: not healthy, or Main may not come back).
  public static func gateLine(_ version: String, notHealthy: Bool, agentUp: Bool = false) -> String {
    let why =
      !notHealthy
      ? "your main agent might not come back after a restart"
      : agentUp ? "this Mac isn\u{2019}t connected to your Talos server" : "your agent isn\u{2019}t running normally"
    let ready = "Talos \(oneLine(version)) is ready, but it can\u{2019}t install right now because \(why). Talos tries again later, less often each time. "
    // a new version may be what gets the agent running again, so the owner's own press does not wait for it
    if notHealthy, !agentUp { return ready + "To install it anyway, choose Check for Updates in the Talos menu, then press \(AboutCopy.installButton)." }
    return ready + "Check the Talos window; once that is fixed, Check for Updates installs it."
  }

  /// One line into each thread the update really restarted in the middle of a turn (a thread in the background helper), from the new app; the
  /// main chat gets it too when Main was restarted (`updatedLine`).
  public static func restartedLine(_ version: String) -> String { "Updated to \(oneLine(version)), your agent restarted." }

  public static func noticeLine(_ version: String) -> String {
    "Talos will update to \(oneLine(version)) in about \(Int(noticeToInstall / 60)) minutes. Your main agent restarts then. Send any message to make it wait."
  }

  /// Said once when the running app is a translocated copy (`isTranslocated`): no update is tried until it is moved and reopened.
  public static let translocatedLine =
    "Talos is running from a temporary copy; move it to Applications and reopen it, then updates can install."

  /// macOS runs a downloaded app that still carries its download flag from a read-only temporary copy (App Translocation:
  /// `.../AppTranslocation/<id>/d/Talos.app`). An update swapped into the folder that copy came from would never be the app that runs,
  /// and start at login would point at the temporary path. Decided by the bundle's path: one folder in it named `AppTranslocation`.
  public static func isTranslocated(_ bundlePath: String) -> Bool {
    let parts = (bundlePath as NSString).standardizingPath.split(separator: "/", omittingEmptySubsequences: true)
    return parts.dropLast().contains { $0 == "AppTranslocation" }
  }

  /// One plain sentence (`Failure.plain`); the exact cause is `cause`. `detail` is added only to a `.noSpace` refusal (`spaceDetail`).
  public static func failedLine(_ version: String, why: Failure, old: String, detail: String? = nil) -> String {
    let space = why == .noSpace ? detail.map(oneLine).flatMap { $0.isEmpty ? nil : " (\($0))" } ?? "" : ""
    return "Talos couldn't update to \(oneLine(version)): \(why.plain)\(space). It's still on \(oneLine(old))."
      + (why == .noSpace ? " Free up some space, then try again." : "")
  }

  /// The exact cause, for Details: the reason in full and, for a changed folder, the files the clean check named.
  public static func cause(_ why: Failure, detail: String? = nil) -> String {
    why.words + (detail.map(oneLine).flatMap { $0.isEmpty ? nil : " (\($0))" } ?? "")
  }

  /// The few file names the apply script's clean check printed on stderr ("...has changes of its own[ (or hides some)]: a, b and 2
  /// more; nothing was changed"), cut to 120 characters; nil when the text has no such list.
  public static func dirtyDetail(fromScriptError err: String) -> String? {
    guard let r = err.range(of: "has changes of its own") else { return nil }
    var rest = Substring(err[r.upperBound...])
    if let nl = rest.firstIndex(of: "\n") { rest = rest[..<nl] }
    if rest.hasPrefix(" (or hides some)") { rest = rest.dropFirst(" (or hides some)".count) }
    guard rest.hasPrefix(": ") else { return nil }
    rest = rest.dropFirst(2)
    if let e = rest.range(of: "; nothing was changed") { rest = rest[..<e.lowerBound] }
    let t = oneLine(String(rest))
    return t.isEmpty ? nil : String(t.prefix(120))
  }

  /// "it needs about 0.9 GB" out of install.sh's line for a disk that is too full; nil when it named no amount.
  public static func spaceDetail(fromInstallError err: String) -> String? {
    err.range(of: "it needs about [0-9.]+ GB", options: .regularExpression).map { String(err[$0]) }
  }

  /// The Talos code folder is an unpacked download: no `.git` of any kind, and a marker saying which release it is. Only such a folder
  /// is updated from the release's source tarball; a git checkout is moved by git, always.
  public static func isDownloadedCopy(_ checkout: String) -> Bool {
    var st = stat()
    if lstat(checkout + "/.git", &st) == 0 { return false }
    return AgentFolderSetup.downloadCommit(checkout) != nil
  }

  /// Why an update did not happen. The raw value is what the audit log, the apply script's result file and the
  /// once-per-version record carry.
  public enum Failure: String, Sendable, CaseIterable {
    case signature, manifest, fetch, download, sha256, notarized = "app_check", tooOld = "too_old", dirty, checkout, deps, relay, commit
    case install, notQuit = "not_quit", identity, stopped, location, busy, unhealthy, rollbackFailed = "rollback_failed"
    case checkoutConfig = "checkout-config", localCommits = "local-commits", olderRelease = "older-release", noSpace = "no_space"
    case archive, tarball, noSource = "no_source"
    /// What the owner reads. `words` is the exact cause, for Details.
    public var plain: String {
      switch self {
      case .signature, .sha256, .notarized, .identity: return "the update couldn't be verified, so Talos didn't use it"
      case .manifest: return "the update couldn't be read"
      case .fetch, .download: return "the download didn't finish"
      case .dirty, .localCommits, .checkoutConfig: return "Talos's own files on this Mac were changed, so it left them alone"
      case .checkout, .deps, .install, .olderRelease, .archive, .tarball, .noSource: return "it couldn't be installed"
      case .commit: return "the new version isn't fully available yet"
      case .relay: return "your Talos server isn't on the new version yet"
      case .noSpace, .tooOld, .notQuit, .stopped, .location, .busy, .unhealthy, .rollbackFailed: return words
      }
    }
    public var words: String {
      switch self {
      case .signature: return "the release's signature did not check out"
      case .manifest: return "the release's description could not be read"
      case .fetch: return "the release could not be fetched"
      case .download: return "the download failed"
      case .sha256: return "the download is not the file the release names"
      case .notarized: return "the app in the release is not signed and notarized by its publisher"
      case .noSpace: return "there isn't enough free space on this Mac"
      case .tooOld: return "this version is too old to update itself; install the new one by hand"
      case .dirty: return "the Talos code folder has changes of its own"
      case .checkout: return "the Talos code folder could not be moved to the new version"
      case .checkoutConfig: return "the Talos code folder has settings of its own that Talos does not trust, so it was left alone"
      case .localCommits: return "the Talos code folder has changes of its own that are not in the new version"
      case .olderRelease: return "the new version is older than the Talos code folder"
      case .archive: return "the downloaded code of the new version did not check out"
      case .tarball: return "the downloaded code of the new version could not be read"
      case .noSource: return "the new version does not say which code download belongs to it"
      case .commit: return "the new version's code is not in the public repository yet"
      case .deps: return "the new version's packages could not be installed"
      case .relay: return "the relay is not on the new version yet"
      case .install: return "the new app could not be put in place"
      case .notQuit: return "Talos did not quit for the update"
      case .identity: return "the new app is signed by another identity"
      case .stopped: return "the update stopped before it finished"
      case .location: return "Talos is not installed in your own Applications folder"
      case .busy: return "it waited 2 hours and Talos was never idle"
      case .unhealthy: return "the new version didn't start properly"
      case .rollbackFailed: return "the new version didn't start properly, and going back failed"
      }
    }
  }

  /// The folder was already on the new version's code when it turned out to have settings of its own that Talos does not trust: Talos
  /// leaves it alone, so it cannot be put back for the owner.
  public static func movedAndUntrustedLine(_ version: String, old: String) -> String {
    "Talos couldn\u{2019}t finish updating to \(oneLine(version)). The Talos code folder has settings of its own that Talos does not trust, so it was left alone, and its files are now on the new version\u{2019}s code while Talos is still on \(oneLine(old)). To put it back, move that folder aside (for example to talos.old) and open Talos again: it downloads a fresh copy."
  }

  /// install.sh's exit codes as a failure (its header lists them).
  public static func installFailure(exit code: Int32) -> Failure {
    switch code {
    case 2: return .location
    case 3, 6: return .notQuit
    case 8: return .relay
    case 9: return .notarized
    case 10: return .identity
    case 11: return .noSpace
    default: return .install
    }
  }

  /// A value on one line: each run of CR, LF, U+2028 and U+2029 is one space.
  static func oneLine(_ s: String) -> String { UpdateRestartLine.oneLine(s) }

  // MARK: the records

  /// Written before the apply script starts (0600): what the update moves from and to. A launch that finds it settles it: the app's
  /// own version says whether the new one is running.
  public struct Pending: Codable, Equatable, Sendable {
    public var v: Int = 1
    public var version: String
    public var old_version: String
    public var checkout: String
    /// What the checkout was on: a branch name, or a commit.
    public var old_ref: String
    public var old_head: String
    public var helper_pid: Int32
    /// The swap process's own start time (seconds since 1970, the kernel's), so a pid used again by another process is never it.
    public var helper_started: Double?
    /// The release's commit (the public one), which the new app's bridge must run before it counts as healthy.
    public var commit: String?
    /// The checkout was found untrusted after the prepare and could not be put back: the owner has been told (once), so the next look
    /// only closes the record and tries nothing again.
    public var moved_untrusted: Bool?
    /// The update failed and the check that the app and the code went back together did not pass: the record stays, the owner has been
    /// told, and nothing looks again until the owner presses Try again (a restart keeps it too).
    public var repair: Bool?
    /// The code folder is an unpacked download (no git): the way back is the folder kept beside it, and `old_head` is its stamp's commit.
    public var archive: Bool?
    /// #1871: what the OLD app saw right before the swap started: the live bridge already ran the release's commit, and the background helper
    /// already ran it (the kit had been put on that commit by hand). Such a component is not restarted by the update, so it cannot show a start
    /// after the swap; the commit it already runs is the proof instead (`healthyAfterUpdate`). nil (an older record): not on it.
    public var bridge_on_target: Bool?
    public var helper_on_target: Bool?
    /// What Main ran as when the swap began (`sdk` or `cli`): a release that was reached from Main on the SDK is not healthy on a pane the SDK fell back to (`healthyAfterUpdate`).
    public var main_runtime: String?
    /// #1872: setup had never finished when the update was prepared (Main has never come up), so the old app skipped its Main gates and the new app
    /// proves itself by being up on this version (`AutoUpdater.healthyOnNewApp`) unless Main is up. nil (an older record): as before.
    public var setup_unfinished: Bool?
    /// The owner pressed Install while the agent did not run: a new app that never got healthy is then no proof against the release. nil (an
    /// older record): it ran.
    public var agent_was_down: Bool?
    /// Whether this update, once it went through, restarted Main (#2071). Not when setup never finished (no Main), and not when Main already
    /// ran the release's commit (#1871); on the SDK, Main also restarts with the helper.
    public var restartedMain: Bool {
      if setup_unfinished == true { return false }
      return bridge_on_target != true || (main_runtime == "sdk" && helper_on_target != true)
    }
    public var started_at: String
    public init(
      version: String, old_version: String, checkout: String, old_ref: String, old_head: String, helper_pid: Int32, started_at: String,
      helper_started: Double? = nil
    ) {
      self.helper_started = helper_started
      self.version = version
      self.old_version = old_version
      self.checkout = checkout
      self.old_ref = old_ref
      self.old_head = old_head
      self.helper_pid = helper_pid
      self.started_at = started_at
    }
  }

  /// Written by the apply script at its end (`auto-update-apply.sh`): its own outcome.
  public struct Result: Codable, Equatable, Sendable {
    public var v: Int = 1
    public var ok: Bool
    /// A `Failure` raw value when not ok.
    public var why: String?
    public var restored: Bool?
    /// One line the apply script wrote when the kit step had a problem it did not let block the update (ok stays true). #1893: it was
    /// read and thrown away, so a kit that never reached the Mac went unseen.
    public var kit_warning: String?
    /// What `--prepare-archive` digested: the swap moves in only that very tree.
    public var tree_sha256: String?
    public init(ok: Bool, why: String? = nil, restored: Bool? = nil, kit_warning: String? = nil) {
      self.ok = ok
      self.why = why
      self.restored = restored
      self.kit_warning = kit_warning
    }
  }

  public enum Settled: Equatable, Sendable {
    /// The apply script is still at work: look again later.
    case waiting
    case updated
    /// `restoreCheckout`: the script did not say it put the checkout back (it was stopped outright), so the app does.
    case failed(Failure, restoreCheckout: Bool)
  }

  /// Whether the swap process of a pending update is still at work: its pid alive with the start time recorded for it, and the update
  /// awake for less than `applyCap`. `processStart`: the kernel's start time of a pid (nil: gone). `awakeStart`: that start on the `awake`
  /// clock. Awake time, or a night with the lid closed uses the cap up and a good update is rolled back (#2301).
  public static func helperAlive(_ p: Pending, awake: Double, processStart: (Int32) -> Double?, awakeStart: (Int32) -> Double?) -> Bool {
    guard p.helper_pid > 1, let want = p.helper_started, let got = processStart(p.helper_pid), abs(got - want) < 0.001 else { return false }
    guard let began = awakeStart(p.helper_pid) else { return true }  // unreadable: never a reason to roll back
    return awake - began < applyCap
  }

  /// A failed release is not tried again within `retryFailedAfter` of its failure. `record`: version to when it failed (seconds).
  public static func recentlyFailed(_ record: [String: Double], version: String, now: Double) -> Bool {
    guard let at = record[version] else { return false }
    return now - at < retryFailedAfter && now >= at
  }

  /// What a pending update came to. The running version decides success; the script's result only says why it did not.
  /// The swap's result decides, once there is one: ok only after the new app reported healthy (the health gate), so the new app
  /// never calls itself updated before that. `healthy`: this app's own health report for the pending version is written.
  public static func settle(pending: Pending, result: Result?, running: String?, helperAlive: Bool, healthy: Bool = false) -> Settled {
    let isNew = running.map { ReleaseManifest.compare($0, pending.version) == 0 } ?? false
    if pending.moved_untrusted == true { return .failed(.checkoutConfig, restoreCheckout: false) }
    if let result {
      // ok, yet this app is not the new version: the swap said done and something else is running; the checkout matches the app on disk
      if result.ok { return isNew ? .updated : .failed(.install, restoreCheckout: false) }
      let why = result.why.flatMap(Failure.init(rawValue:)) ?? .stopped
      // restored nil: the checkout never moved; false: the script could not put it back, so the app tries once more. Never after a
      // failed rollback: the checkout then belongs with the app that is still installed. Never for checkout-config either: the swap
      // refused a folder it will not touch (restored:false), and the way back would refuse it just the same.
      return .failed(why, restoreCheckout: result.restored == false && why != .rollbackFailed && why != .checkoutConfig)
    }
    if helperAlive { return .waiting }
    // the new version running with its swap gone and no result (the swap was killed): it counts once it reports healthy itself
    if isNew { return healthy ? .updated : .waiting }
    return .failed(.stopped, restoreCheckout: true)
  }

  /// Why the new app's bridge said its start failed (`start-failed.json` in the Talos home, bridge `start-failure.ts`), for this very
  /// update only: the release's commit, written after the swap began. supervisor.log is read by agents and the file is anyone's on
  /// this Mac to write, so a reason with any other character than those of a plain sentence (a path, say) is only a fixed word.
  public static func startFailure(_ data: Data?, pending: Pending) -> String? {
    struct Note: Decodable {
      let commit: String
      let at_ms: Double
      let reason: String
    }
    guard let data, data.count < 4096, let n = try? JSONDecoder().decode(Note.self, from: data), n.commit.count >= 7,
      let c = pending.commit?.lowercased(), c.hasPrefix(n.commit.lowercased()), let began = ISOTime.parse(pending.started_at),
      n.at_ms / 1000 >= began
    else { return nil }
    let plain = !n.reason.isEmpty && n.reason.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) || " _-.,:;()='\u{2026}".contains($0) }
    return plain ? String(n.reason.prefix(160)) : "bridge_start_failed"
  }

  /// The new app's own report that it came up healthy, named for its version (the swap waits for it; no other version's counts).
  public static func healthFileName(_ version: String) -> String { "healthy-\(version).json" }

  /// Healthy now: the supervisor has Main running (started, past its start-up questions), and the live bridge's fresh status.json
  /// says it is connected to the relay (it had the relay's `ready`). `bridge` is nil when unreadable. The old app must be this right
  /// before a swap: one that is not could not tell a bad release from its own trouble.
  public static func healthy(mainRunning: Bool, bridge: BridgeStatus?, now: Date, pidAlive: (Int32) -> Bool) -> Bool {
    guard mainRunning, let b = bridge else { return false }
    return b.health(now: now, pidAlive: pidAlive) == .healthy
  }

  /// What the app counts as "Main running" for `healthy`: the pane's phase on the pane runtime; on the SDK this app runs no Main and its
  /// phase is pinned to idle, so it is the helper's Main being up (#1387).
  public static func mainRunningForHealth(onSdk: Bool, sdkMainUp: Bool, phaseRunning: Bool) -> Bool { onSdk ? sdkMainUp : phaseRunning }

  /// What the SDK runtime shows of itself after a swap (#1449): Main's host is up, and when the background helper (the launchd job that
  /// runs the bun supervisor) and SDK Main's child last started. nil: unknown, which never proves a restart.
  public struct SdkProof: Equatable, Sendable {
    public var mainUp: Bool
    public var helperStart: Date?
    public var mainStart: Date?
    public init(mainUp: Bool, helperStart: Date?, mainStart: Date?) {
      self.mainUp = mainUp
      self.helperStart = helperStart
      self.mainStart = mainStart
    }
  }

  /// Healthy after an update, as the NEW app judges itself: healthy now, AND the live bridge runs the release's code (its
  /// `bridge_commit` is the release's commit), started after the swap began (a Main left running across the swap, as tmux keeps it,
  /// is not it), under this app's own Main (`bridgeUnderMain`: its process is the supervisor's child or below it).
  /// On the SDK (`sdk` given) Main runs under the launchd helper, not under this app, so the proof is the helper's own: the bridge
  /// is live on the relay with the release's commit, and the bridge, the helper and SDK Main's child all started after the swap (#1449).
  public static func healthyAfterUpdate(
    mainRunning: Bool, bridge: BridgeStatus?, now: Date, pidAlive: (Int32) -> Bool, commit: String, since: Date, bridgeUnderMain: Bool,
    sdk: SdkProof? = nil, bridgeWasOnTarget: Bool = false, helperWasOnTarget: Bool = false, fellBackFromSdk: Bool = false
  ) -> Bool {
    // Main was on the SDK when the update began and the SDK has given up since: the pane that runs now proves nothing about the release's SDK Main
    if fellBackFromSdk { return false }
    if let sdk {
      guard sdk.mainUp, let b = bridge, b.health(now: now, pidAlive: pidAlive) == .healthy else { return false }
      guard let c = b.bridgeCommit, c.count >= 7, commit.lowercased().hasPrefix(c.lowercased()) else { return false }
      // a component that already ran the release's commit before the swap is not restarted by it (#1871): its commit is the proof, as above.
      // SDK Main's child then must at least have been started by that helper (not before it).
      guard let started = b.startedAt, started > since || bridgeWasOnTarget else { return false }
      guard let h = sdk.helperStart, h > since || helperWasOnTarget, let m = sdk.mainStart, m > since || (helperWasOnTarget && m >= h)
      else { return false }
      return true
    }
    guard healthy(mainRunning: mainRunning, bridge: bridge, now: now, pidAlive: pidAlive), let b = bridge, bridgeUnderMain else { return false }
    guard let c = b.bridgeCommit, c.count >= 7, commit.lowercased().hasPrefix(c.lowercased()) else { return false }
    guard let started = b.startedAt, started > since || bridgeWasOnTarget else { return false }
    return true
  }

  /// What the old app recorded before the swap about components already on `commit` (`Pending.bridge_on_target`, `helper_on_target`), read from
  /// the pending record's bytes. Only a record for this very release counts: any other, or an unreadable one, proves nothing.
  public static func priorProof(_ pending: Data?, commit: String) -> (bridge: Bool, helper: Bool, onSdk: Bool) {
    guard let pending, pending.count < 8192, let p = try? JSONDecoder().decode(Pending.self, from: pending), let c = p.commit, c.count >= 7,
      c.lowercased() == commit.lowercased()
    else { return (false, false, false) }
    return (p.bridge_on_target == true, p.helper_on_target == true, p.main_runtime == "sdk")
  }

  /// The line when the background helper could not be restarted onto the release (#1449): the update goes back, and the owner is told.
  public static let helperRestartFailedLine =
    "Talos could not restart your agent's background helper onto the new version, so the update is being undone and Talos goes back to the previous version. Restart your Mac to be sure your agent runs the version Talos ends on."

  /// The line when, at launch, the background helper still runs an older version and could not be restarted: nothing is undone.
  public static let staleHelperLine = "A part of Talos in the background still runs the old version. Restart your Mac to finish the update."

  /// The bridge's commit is not the release's yet: Main still runs older code and must restart onto it.
  public static func bridgeOnOlderCode(_ bridge: BridgeStatus?, commit: String) -> Bool {
    guard let c = bridge?.bridgeCommit, c.count >= 7 else { return true }
    return !commit.lowercased().hasPrefix(c.lowercased())
  }

  /// What asking the supervisor to restart Main onto the checkout's code came to.
  public enum MainRestart: Equatable, Sendable { case started, notNeeded, notYet, refused }

  /// The health gate put the app back while Main may still run the release's bridge: the line says so when Main could not be
  /// restarted onto the previous code.
  public static func restartByHandLine(_ line: String) -> String { line + " Restart Talos from the menu to finish going back." }

  /// A version the health gate rolled back is skipped this long, then tried once more.
  public static let skipFor: Double = 7 * 24 * 3600

  public static func skipped(_ record: [String: Double], version: String, now: Double) -> Bool {
    guard let at = record[version] else { return false }
    return now >= at && now - at < skipFor
  }
}

/// Waiting for quiet: `quietLooks` quiet looks in a row start the update; past `cap` since the wait began (the release was ready, or
/// the first look) it gives up until the next check. On the awake clock, so a sleep does not use the wait up.
public struct QuietWait: Equatable, Sendable {
  public var since: Double?
  public var streak = 0
  /// How many looks so far.
  public var looked = 0
  public init(since: Double? = nil) { self.since = since }

  public enum Step: Equatable, Sendable { case go, wait, gaveUp }

  public mutating func look(quiet: Bool, now: Double, cap: Double = AutoUpdate.quietCap, looks: Int = AutoUpdate.quietLooks) -> Step {
    let start = since ?? now
    since = start
    looked += 1
    streak = quiet ? streak + 1 : 0
    if streak >= looks { return .go }
    return now - start >= cap ? .gaveUp : .wait
  }
}

/// Live background work under a session's pane: anything there other than claude and what claude runs for itself (its MCP servers,
/// its own helpers). A shell that claude started is the Bash tool, a command still running (in the background or not), and so is
/// everything under it; anything under the pane that is not claude's is too. Claude's own long-lived git helper is not (`isIdleHelper`).
public enum BackgroundWork {
  public struct Proc: Equatable, Sendable {
    public var pid: Int32
    public var ppid: Int32
    /// The executable's own name (the kernel's `p_comm`, at most 16 bytes).
    public var name: String
    /// Read only for the names `wantsArgv` lists (a runtime that may be claude, a version name, a shell, git); nil otherwise.
    public var argv: [String]?
    public init(pid: Int32, ppid: Int32, name: String, argv: [String]? = nil) {
      self.pid = pid
      self.ppid = ppid
      self.name = name
      self.argv = argv
    }
  }

  static let shells: Set<String> = ["sh", "bash", "zsh", "dash", "fish", "ksh", "tcsh", "csh", "nu", "elvish"]
  /// Names whose argv is read to see whether they are claude.
  public static let runtimes: Set<String> = ["node", "bun"]

  static func base(_ s: String) -> String {
    let b = (s as NSString).lastPathComponent
    return b.hasPrefix("-") ? String(b.dropFirst()) : b
  }

  /// A name made of numbers and dots ("2.1.325"). Claude Code's native install runs a file named for its version
  /// (`~/.local/share/claude/versions/2.1.325`, reached through the `~/.local/bin/claude` link), so that is the name the kernel
  /// gives the process, not "claude". Measured on a real session on 2026-11-15.
  static func isVersionName(_ s: String) -> Bool {
    let parts = s.split(separator: ".", omittingEmptySubsequences: false)
    return parts.count >= 2 && parts.allSatisfy { !$0.isEmpty && $0.allSatisfy(\.isASCII) && $0.allSatisfy(\.isNumber) }
  }

  /// Whether the process table reads this process's argv: a runtime that may be running claude, a native install's version name, or a
  /// shell or git (whose argv tells claude's own long-lived helper from a command that is work: `isIdleHelper`).
  public static func wantsArgv(_ name: String) -> Bool {
    runtimes.contains(base(name)) || isVersionName(base(name)) || shells.contains(base(name)) || base(name) == "git"
  }

  /// The `sh -c` script of claude's git helper wrapper, as read from Claude Code 2.1.345.
  static let helperScript = "exec 3<&0; \"$@\" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper"

  /// Claude's own git helper (#1803): a `sh -c 'exec 3<&0; "$@" & watcher=$! ...'` wrapper around `git ... fsmonitor--daemon run`, or that
  /// git itself. It lives for as long as the session and does nothing for the turn, so it is never work: held as work it kept the switch to
  /// the SDK, Main's inbound, a park and the update waiting for ever. One rule for all of them (`offenders`). Only a process whose argv was read.
  public static func isIdleHelper(_ p: Proc) -> Bool {
    guard let argv = p.argv else { return false }
    if base(p.name) == "git" { return runsFsmonitorDaemon(argv) }
    // The wrapper: `sh -c '<claude's script>' sh <git> <args...>`. The script must be claude's own, word for word (`helperScript`): a
    // script that merely starts like it can run anything beside the git, and the subtree is skipped. A changed script reads as work.
    guard isShell(p), argv.count >= 5, argv[1] == "-c", argv[2] == helperScript, argv[3] == "sh" else { return false }
    return runsFsmonitorDaemon(Array(argv.dropFirst(4)))
  }

  /// `git [-c key=value ...] fsmonitor--daemon run`: argv[0] is git, only `-c key=value` pairs come before the subcommand, and the
  /// subcommand is exactly `fsmonitor--daemon run` (no other verb such as `stop`, and no further argument).
  static func runsFsmonitorDaemon(_ argv: [String]) -> Bool {
    guard let first = argv.first, base(first) == "git" else { return false }
    var i = 1
    while i + 1 < argv.count, argv[i] == "-c" { i += 2 }
    return Array(argv[i...]) == ["fsmonitor--daemon", "run"]
  }

  public static func isClaude(_ p: Proc) -> Bool {
    if base(p.name) == "claude" { return true }
    if isVersionName(base(p.name)) {
      // the native install: its argv[0] is the path it was started by (the `claude` link), or the versions file itself
      guard let first = p.argv?.first else { return false }
      return base(first) == "claude" || first.contains("/claude/versions/")
    }
    guard runtimes.contains(base(p.name)), let argv = p.argv else { return false }
    return argv.dropFirst().prefix(3).contains { $0.hasSuffix("/claude") || $0.hasSuffix("claude-code/cli.js") }
  }

  public static func isShell(_ p: Proc) -> Bool { shells.contains(base(p.name)) }

  /// The processes that are live work, under each pane root (the pane's own process). Each offender is named once, at the top of its
  /// own subtree. A root that is gone gives nothing.
  public static func offenders(_ table: [Proc], panes: [Int32]) -> [Proc] {
    var kids: [Int32: [Proc]] = [:]
    for p in table where p.pid != p.ppid { kids[p.ppid, default: []].append(p) }
    for k in kids.keys { kids[k]?.sort { $0.pid < $1.pid } }
    let byPid = Dictionary(table.map { ($0.pid, $0) }, uniquingKeysWith: { a, _ in a })
    var out: [Proc] = []
    func underClaude(_ c: Proc) {
      for k in kids[c.pid] ?? [] where (isShell(k) || isClaude(k)) && !isIdleHelper(k) { out.append(k) }
    }
    func underPane(_ p: Proc) {
      for k in kids[p.pid] ?? [] where !isIdleHelper(k) {
        if isClaude(k) { underClaude(k) } else if isShell(k) { underPane(k) } else { out.append(k) }
      }
    }
    for root in Set(panes).sorted() {
      guard root > 1, let r = byPid[root] else { continue }
      if isClaude(r) { underClaude(r) } else { underPane(r) }
    }
    return out
  }
}
