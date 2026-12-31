import Foundation

/// The sentences the menu and Session window show for supervisor events, and when one has gone stale (audit D41, D42).
/// Pure so the wording and the clearing rules are tested without the app.
public enum SupervisorNotice {
  public static let needsYou = "Talos needs you at the Mac"
  /// Told to the phone, and shown, only after the agent's terminal has not answered for a while (`Supervisor.unreachableReads`): Talos
  /// neither stops nor starts the agent on a guess. `name` is the agent's name when it has one.
  public static func agentUnreachable(name: String?) -> String {
    "Talos can't check on \(name ?? "your agent") right now. It's leaving it as it is and will keep trying."
  }
  public static func agentReachable(name: String?) -> String { "Talos can check on \(name ?? "your agent") again." }
  /// Told to the phone once per spell when Main sits at Claude's sign-in screen (`Supervisor.tellSignedOut`).
  public static let mainSignedOutLine =
    "Main is signed out of Claude and waiting at its sign-in screen, so it can't read your messages. Open Talos on the Mac and choose Sign in to Claude. Talos typed nothing into it."
  public static let restarted = "Your agent restarted after a stop. Check the chat to see where it left off."
  private static let earlierRestarted = "Your agent stopped and was restarted. It carried on."
  public static let stoppedRestarting = "Your agent keeps stopping, so Talos paused it. Open Talos to look."
  public static let resumeFailed = "The last conversation can't be resumed"
  public static let confirmFailed = "The restart wasn't confirmed in time; your agent is stopped"
  public static let blocked = MacWords.anotherAgentRunning
  public static let couldNotStart = "Talos couldn't start"
  /// The reason a start is refused when another copy of Talos holds the session lock: told in the menu, never to the phone (a second copy opening is not news).
  public static let anotherInstanceDetail = "another Talos instance supervises this session"
  /// desktop.json's saved conversation id is not a valid id (a UUID): nothing is started with it. The owner's way on is the menu's
  /// Start a new conversation (or fixing the file). The value is never shown or logged: it is from a file an agent may write.
  public static let sessionIdInvalid = "Your saved conversation can’t be opened. Start a new conversation."
  public static let earlierSessionIdInvalid =
    "The saved conversation id in desktop.json is not a valid id, so Talos did not start your agent with it. Start a new conversation, or fix the id in that file."
  public static let crashedNoRestart = "Talos crashed and auto-restart is off"
  public static let restartedOnRequest = "Restarted the agent: asked from your phone"
  public static let autoRestoredCrashLoop = "Talos kept crashing, so it put back the last good setup"
  public static let autoRestoredBridgeDown = "Talos on your Mac stayed down, so Talos put back the last good setup"
  public static let restoreNothingToChange = "Tried restoring the last good setup: nothing to change"
  public static let restoreFailed = "Talos couldn't finish putting back the last good setup. Some files may have changed. Your agent is stopped. Ask the person who helps you with Talos to check the setup."
  /// The restore command was never run: Talos could not find its own `talos-app`. Says what was not done, not that anything stopped.
  public static let restoreSkipped =
    "Talos couldn’t find its repair tool. Check the command in \(MacSettingsText.setupPath)."
  private static let earlierSkipped = "Talos couldn't put back the last good setup because it couldn't find its own talos-app command; nothing was changed or restarted"
  public static let cleanExitLoop = "Your agent kept closing, so Talos stopped restarting it."
  private static let earlierCleanExit = "Talos stopped restarting: the agent keeps exiting cleanly"
  /// `desktop.json` is there and cannot be read. The line names what was not done and what to do; it starts with `couldNotStart`
  /// so it raises that banner and is told apart from every other notice by `isConfigUnreadable`.
  public static let configUnreadable =
    couldNotStart + " because it can’t read its settings file. Settings won’t be saved. Ask the person who helps you with Talos to check the file."
  private static let earlierConfigUnreadable =
    couldNotStart + ": its settings file (desktop.json) can't be read. Nothing was started and no setting will be saved. "
    + "Fix the file or move it out of its folder, then quit and reopen Talos."
  public static func isConfigUnreadable(_ text: String) -> Bool {
    text == configUnreadable || text == earlierConfigUnreadable
  }
  public static let configUnreadableStatus = "Settings file can't be read: nothing started, nothing saved"
  public static let configUnreadableShort = "desktop.json can't be read, so nothing was started or saved"
  public static let sdkRestartNothing = "Your agent isn’t running. Choose Start Talos in the Talos menu."
  public static let sdkStartNotSent = "Talos couldn’t send the start request. Try again in a minute."
  /// The helper refuses a start from the app while the owner's own Stop stands (a start needs him on the phone, or his words in a thread).
  public static let sdkStartOwnerStopped = "Your agent is off. Send it a message in a thread to start it again."
  public static func isOwnerStopNotice(_ text: String) -> Bool {
    text == sdkStartOwnerStopped || text == "You stopped your agent. Start it from the Talos menu or your phone, or send it a message in a thread."
  }
  /// The sentence for a start the helper did not take: `note` is what `talos-app supervise start` said, `marker` the stop marker's bytes.
  public static func sdkStartFailure(note: String, marker: Data?) -> String {
    SdkMainStop.ownerStopMarker(marker) && SuperviseAgent.hasLine(note, startingWith: SuperviseAgent.ownerStoppedRefusal) ? sdkStartOwnerStopped : sdkStartNotSent
  }
  public static let sdkRestartNotBack = "Your agent did not come back after the restart. Wait a minute and check the Talos menu, or restart your Mac."
  public static let sdkRestartFailed = "Talos could not restart your agent's background helper. Restart your Mac, or try again in a minute."
  public static let ignoredOwnerStopped = "Ignored a restart request: you stopped the agent at the Mac."
  public static let ignoredTooSoon =
    "Ignored a restart request: one was acted on less than \(Int(AgentRecovery.requestMinGap / 60)) minutes ago."

  /// Row 12: the lines Main's start puts in the default thread when it stalls, cannot resume or cannot be made. Main's own bridge is the
  /// thing that is not up in all three, so no button can ride on them (the phone's restart, `restart_main` and a card tap all go through
  /// that bridge): each says what happened and names the Mac's menu item that does the one safe thing. Nothing here holds screen text,
  /// a path or the reason from `desktop.json`; those stay in the Mac's menu. `who` is the agent's name (nil: "Your agent").
  public static func startStalledLine(agentName: String?, waited: Double) -> String {
    let min = max(1, Int((waited / 60).rounded()))
    return "\(agentName ?? "Your agent") hasn't finished starting after \(min) minute\(min == 1 ? "" : "s"). Talos left it as it is. "
      + "To try again, choose \(MacWords.restartMyAgent) in the Talos menu bar item on your Mac."
  }

  public static func resumeFailedLine(agentName: String?) -> String {
    "\(agentName ?? "Your agent")'s last conversation can't be resumed, so Talos stopped it and changed nothing. "
      + "To begin a new conversation, choose Start a new conversation in \(MacSettingsText.setupPath) on your Mac."
  }

  public static func couldNotStartLine(agentName: String?) -> String {
    "\(couldNotStart) \(agentName ?? "your agent"). The reason is in \(MacSettingsText.agentPath) on your Mac."
  }

  /// The line for Main running without its bridge.
  public static func bridgeNotLive(_ reason: String?) -> String {
    let base = "Your agent is running but Talos on your Mac didn't start"
    guard let reason = reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty else { return base }
    return base + ": " + reason
  }

  /// Main's bridge is live but has not reached the relay for `MainRestartContract.relayDownS`: the phone gets nothing. With the
  /// bridge's own reason the line says why and what to do; without one (an older bridge, or not known yet) it says what it can.
  /// `takenOver`: another copy of Talos took this one's place. That copy may be serving the phone, whatever keeps this one off the server
  /// now, so the line speaks only of this Mac.
  /// `thisMacOnly`: the server is the one inside this app, which launchd starts again by itself: no phone, network or other person is part of it.
  public static func relayUnreachable(trouble: RelayTrouble? = nil, takenOver: Bool = false, thisMacOnly: Bool = false) -> String {
    if takenOver {
      let base = "This Mac's Talos is not getting your messages."
      return base + " " + (trouble.map { "\($0.reason) \($0.fix)" } ?? "Another copy of Talos took over. Quit the other copy before restarting your agent here.")
    }
    if thisMacOnly { return "Your agent isn't connected to the Talos window. Talos keeps trying by itself. If it lasts longer than a few minutes, quit and open Talos." }
    // "connect", not "reach": some of the reasons are a server that was reached and said no
    let base = "Talos on your Mac can't connect to the Talos server, so your phone gets nothing right now."
    if let trouble { return "\(base) \(trouble.reason) \(trouble.fix)" }
    return base + " Talos keeps trying by itself. If this lasts more than a few minutes, try another network or tell whoever runs your Talos server."
  }

  /// Main was told about an owner message, has done nothing about it for `MainRestartContract.unseenS`, and its pane has printed
  /// nothing since. Nothing is restarted: the owner looks.
  public static let mainNotReading =
    "Main isn't picking up messages: one has waited over \(Int(MainRestartContract.unseenS / 60)) minutes and its screen "
    + "hasn't changed. On your Mac, open \(MacWords.agentScreenPath)."

  /// Main got an owner message (at `since`) and has shown no progress for `MainRestartContract.stallS`. With nothing done
  /// (`did == .none`: the unstick is off, or was not allowed to act) nothing is pressed or re-sent, a long think can look the same,
  /// so the owner decides; otherwise the line says what Talos did, in the minutes the request had been stuck.
  public static func mainStalled(since: Date, did: MainWatch.Unstick = .none, timeZone: TimeZone = .current) -> String {
    let lead = { (min: Int) in "Main looked stuck for \(min) min on your message; Talos pressed Esc" }
    switch did {
    case .awaiting(let min): return lead(min) + " and is sending it again"
    case .resent(let min): return lead(min) + " and sent it again"
    case .failed(let min): return lead(min) + " but couldn't send your message again; please resend it"
    case .none: break
    }
    let f = DateFormatter()
    f.timeStyle = .short
    f.dateStyle = .none
    f.timeZone = timeZone
    return "Main got your message at \(f.string(from: since)) and has shown no progress for \(Int(MainRestartContract.stallS / 60)) min: its model "
      + "request may be stuck (a long think can look the same). To cancel it, choose Restart agent in Settings, under Agent, on your phone, or choose \(MacWords.restartMyAgent) in the Talos menu bar item; then send again"
  }

  /// Main's turn ended on an empty thinking block with no answer (nothing pressed): the owner's message was delivered again, or could not be.
  public static let missedTurnResent = "Your agent missed your message; sent it again"
  /// The re-delivered message was missed too: nothing more is sent by itself.
  public static let missedTurnAgain = "Your agent missed your message again; please send it again or restart it"
  public static let missedTurnFailed = "Your agent missed your message and Talos couldn't send it again; please send it again"

  public static func recovery(_ o: AgentRecovery.Outcome) -> String {
    switch o {
    case .restartedOnRequest: return restartedOnRequest
    case .restoreFailed: return restoreFailed
    case .restoreSkipped: return restoreSkipped
    case .ignoredOwnerStopped: return ignoredOwnerStopped
    case .ignoredTooSoon: return ignoredTooSoon
    case .restored(let why, let result, let restarted):
      let ending = restarted ? " and restarted" : ", but it was not restarted"
      let lead = why == .crashLoop ? autoRestoredCrashLoop : autoRestoredBridgeDown
      switch result {
      case .nothingToChange:
        return restoreNothingToChange + (restarted ? ". Restarted the agent." : ". It was not restarted.")
      case .unknown: return lead + ending
      case .changed(let files, let saved): return "\(lead) (wrote \(files) from the version saved \(saved))\(ending)"
      }
    }
  }

  /// What the owner's phone is told about an automatic restore: the menu's own line, nil when there is nothing to say. Nothing is said
  /// when the restore changed nothing, and nothing for the outcomes that only answer a request from the phone.
  public static func phoneLine(_ o: AgentRecovery.Outcome) -> String? {
    switch o {
    case .restoreFailed: return recovery(o)
    case .restored(_, .nothingToChange, _): return nil
    case .restored: return recovery(o)
    case .restartedOnRequest, .ignoredOwnerStopped, .ignoredTooSoon, .restoreSkipped: return nil
    }
  }

  /// Open Log with no log file yet. It describes a moment: it goes stale once the file exists.
  public static let noLogYet = "No problem report yet."
  public static func noLogNotice(path: String) -> String { "\(noLogYet) Talos writes it (\(path)) once it has run." }

  /// Whether a notice makes the menu say "Something needs a look". News of something already done does not, and the question at
  /// this Mac is said by its own line.
  public static func needsALook(_ text: String) -> Bool {
    if text.isEmpty || text.hasPrefix(needsYou) || text.hasPrefix(restoreNothingToChange) { return false }
    return ![restarted, earlierRestarted, restartedOnRequest, ignoredTooSoon].contains(text)
  }

  /// A process is up that is not the one from before the restart. With either unknown, nothing is claimed.
  public static func isNewProcess(_ pid: Int32?, before: Int32?) -> Bool {
    guard let pid, let before else { return false }
    return pid != before
  }

  /// The host's file shows a new process that has passed its start-up questions. A launch claim alone (no `epoch`) is not it.
  public static func newProcessUp(_ data: Data?, before: Int32?, nowMs: Double, alive: (Int32) -> Bool = { kill($0, 0) == 0 }) -> Bool {
    MainSdkLive.look(data, nowMs: nowMs, staleSince: nil, monoNow: 0, alive: alive).up && isNewProcess(MainSdkLive.pid(data), before: before)
  }

  /// Which banner a notice raises. Every stopped or blocked state has one (D42).
  public static func event(for text: String) -> NotificationPolicy.Supervisor? {
    let table: [(String, NotificationPolicy.Supervisor)] = [
      (needsYou, .needsYou), (restarted, .restartedAfterCrash), (earlierRestarted, .restartedAfterCrash), (stoppedRestarting, .stoppedRestarting),
      (resumeFailed, .resumeFailed), (confirmFailed, .confirmFailed), (blocked, .blocked),
      (couldNotStart, .couldNotStart), (crashedNoRestart, .crashedNoRestart), (autoRestoredCrashLoop, .autoRestored),
      (autoRestoredBridgeDown, .autoRestored), ("Talos couldn't finish putting back the last good setup", .restoreFailed), (restoreSkipped, .restoreSkipped), (earlierSkipped, .restoreSkipped), (cleanExitLoop, .stoppedRestarting), (earlierCleanExit, .stoppedRestarting),
    ]
    return table.first { text.hasPrefix($0.0) }?.1
  }

  public enum PhaseKind: Sendable { case running, starting, stopped, other }

  /// A notice describes a moment. "Press Enter" is wrong once the session is gone or no longer waiting; a failure line is wrong
  /// once a new start is under way (D41). `onSdk`: Main runs on the SDK, where the app's own phase stays idle (`.stopped`) while Main is up.
  public static func isStale(
    _ text: String, phase: PhaseKind, needsYou waiting: Bool, logExists: Bool = false, agentBack: Bool = false, onSdk: Bool = false,
    newProcessUp: Bool = false
  ) -> Bool {
    // said about an agent that did not come. "Not back after the restart" is over only with a new process: the old one still running
    // is not it. A restart that could not be asked for (`sdkRestartFailed`) leaves that old one running, so it stays until dismissed.
    if text == sdkRestartNotBack { return newProcessUp }
    if [sdkRestartNothing, sdkStartNotSent,
        "Your agent is not running, so there is nothing to restart.",
        "Talos could not ask your agent's background helper to start. Try again in a minute, or restart your Mac."].contains(text) { return agentBack }
    if isOwnerStopNotice(text) { return agentBack || phase == .running || phase == .starting }
    if text.hasPrefix(noLogYet) { return logExists }
    if text.hasPrefix(needsYou) { return !(waiting && (phase == .running || phase == .starting || onSdk)) }
    if isConfigUnreadable(text) { return false }  // it stands for the whole run: no start can follow it
    let failures = [stoppedRestarting, resumeFailed, confirmFailed, blocked, couldNotStart, crashedNoRestart, cleanExitLoop, earlierCleanExit]
    if failures.contains(where: { text.hasPrefix($0) }) { return phase == .running || phase == .starting || agentBack }
    return false
  }

  /// Menu line when there is no `desktop.json`. Names only controls that exist.
  public static let notSetUp = "Not set up yet: choose Set up Talos… in this menu, or take over a running agent in \(MacSettingsText.setupPath)"

  /// What a prompt nobody named is, in the owner's words: `a 'Bash command' prompt`. Only the kind, which is ours (`Prompt.title`, a
  /// fixed table). The question on the pane is never quoted: it is screen text an agent or a file in a repository can write, and the
  /// line is a system row in the thread, which Main reads as Talos speaking. The owner reads the question in Terminals.
  static func promptWhat(_ p: PromptDetector.Prompt) -> String {
    var what = p.title.map { "a '\($0)' prompt" } ?? "a prompt"
    // Claude Code's own countdown (its dangerous-rm prompt, even in bypass mode): it blocks the call itself when it runs out
    if let s = p.autoBlockSeconds {
      what += " (Claude Code blocks it automatically in \(s < 60 ? "under a minute" : "about \((s + 30) / 60) min"))"
    }
    return what
  }

  /// What the menu's needs-you line says about a dialog on Main's pane, by its label (`DialogMatcher.Screen.label`). A dialog that is never
  /// to be answered (`answerless`) gets the one key that is safe there, never "answer". `popup`: a Talos popup stands for it; without one the
  /// line names the agent's screen, the only place left to answer.
  public static func mainDialog(_ label: String, popup: Bool = false) -> String {
    if label == "sign in" || label == DialogMatcher.Screen.loginExpired.label {
      return "Claude is signed out. Choose Sign in to Claude in the menu bar item"
    }
    let answer = popup ? "Answer in the Talos popup" : "Answer in \(MacWords.agentScreenPath)"
    if label == "api key" { return "Claude found an API key in your environment and is asking whether to use it. \(answer)" }
    if label == DialogMatcher.Screen.mcpConsent.label { return "Claude is asking whether to trust this project's connected tools. \(answer)" }
    if label == DialogMatcher.Screen.trust.label { return "Claude is asking whether to trust this folder. \(answer)" }
    if label == DialogMatcher.Screen.bypassDisclaimer.label { return "Claude is asking whether to run with permission checks off. \(answer)" }
    guard DialogMatcher.Screen.answerless(label: label) else { return "Claude is asking a question. \(answer)" }
    if label == UsageLimitScreen.kind { return UsageLimitScreen.menuLine }
    return "the \(label) dialog is on Main's pane; press Esc there to close it (Esc only: Enter opens System Settings)"
  }

  /// What is said of a prompt that is NOT on a card (the screen could not be read whole, or no bridge made one): Talos pressed nothing and the
  /// session still waits. Several questions at once (tabs) are not carded: they are answered at the Mac.
  static func noCard(_ p: PromptDetector.Prompt) -> String {
    PaneSelect.isMultiQuestion(p.region)
      ? "asking several questions at once, which Talos cannot put on a card. Answer them at the Mac."
      : "Talos could not put it on a card, so nothing was pressed and it still waits for your answer."
  }

  /// Main's session waits on a prompt of the CLI's that has no card: the line for the default thread. (A prompt the Mac could read whole is on a
  /// card and in the Talos popup; the card is its notice, and this line is not posted.)
  public static func mainPromptLine(agentName: String?, prompt: PromptDetector.Prompt) -> String {
    let who = agentName ?? "The agent"
    return PaneSelect.isMultiQuestion(prompt.region)
      ? "\(who) is \(noCard(prompt))"
      : "\(who) is waiting on \(promptWhat(prompt)); \(noCard(prompt))"
  }

  /// A thread session waits on a prompt of the CLI's that has no card (or whose card never came): the line for its own thread (the wording of
  /// `lines.prompt` in worker-notices.ts, without the thread's name and without the question, which is screen text).
  public static func workerPromptLine(prompt: PromptDetector.Prompt) -> String {
    if PaneSelect.isMultiQuestion(prompt.region) { return "This thread's session is \(noCard(prompt))" }
    var line = "This thread is waiting for your answer to a question from Claude."
    // Claude Code's own countdown: it refuses the call itself when it runs out
    if let s = prompt.autoBlockSeconds {
      line += " If you don't answer, Claude says no by itself \(s < 60 ? "in under a minute" : "in about \((s + 30) / 60) min")."
    }
    return "\(line) \(noCard(prompt))"
  }
}

/// What the menu says about thread sessions, kept apart from Main's own notice. Main's line goes stale by Main's phase and
/// Main's question; a thread session's line has nothing to do with either, so it is judged by what the worker manager says
/// about that thread now: a waiting line shows while the thread still waits, a failure line while its record still says failed.
public struct ThreadNotices: Equatable, Sendable {
  public enum Kind: Equatable, Sendable {
    /// Its pane shows a prompt. The words shown are the prompt as it is now, not as it was when this was set.
    case waiting
    /// The line telling the thread about the prompt could not be posted.
    case untold
    /// The session ended as failed, with the manager's code (`crash_loop`, `start_failed`, `needs_mac` …).
    case failed(code: String)
  }

  private struct Item: Equatable, Sendable {
    var thread: String
    var kind: Kind
  }
  /// One line per thread, the newest last.
  private var items: [Item] = []

  public init() {}

  /// The thread's line is now this one. An older line for the same thread is replaced.
  public mutating func set(_ kind: Kind, thread: String) {
    items.removeAll { $0.thread == thread }
    items.append(Item(thread: thread, kind: kind))
  }

  /// The thread's session started again: whatever was said about it is over.
  public mutating func clear(thread: String) { items.removeAll { $0.thread == thread } }

  /// The Mac window's Dismiss. Not offered while any thread waits on a question.
  public func canDismiss(waiting: [String: String], failed: Set<String>) -> Bool {
    let live = live(waiting: waiting, failed: failed)
    return !live.isEmpty && waiting.isEmpty
  }

  /// Puts away the failed thread whose line is shown, and only that one: the others are shown in their turn.
  public mutating func dismissShown(waiting: [String: String], failed: Set<String>) {
    guard canDismiss(waiting: waiting, failed: failed), let shown = live(waiting: waiting, failed: failed).last else { return }
    clear(thread: shown.thread)
  }

  private func live(waiting: [String: String], failed: Set<String>) -> [Item] {
    items.filter { item in
      switch item.kind {
      case .waiting, .untold: return waiting[item.thread] != nil
      case .failed: return failed.contains(item.thread)
      }
    }
  }

  /// The menu line: the newest line that is still true, and how many more there are. Empty when none is.
  /// `waiting` is thread id to prompt (the manager's `needsYou()`), `failed` the threads whose record says failed, `names` thread
  /// id to display name. A thread with no name is shown by its id.
  public func line(waiting: [String: String], failed: Set<String>, names: [String: String]) -> String {
    let live = live(waiting: waiting, failed: failed)
    guard let newest = live.last else { return "" }
    let name = Self.name(newest.thread, names: names)
    let text: String
    switch newest.kind {
    case .waiting: text = Self.waitingLine(name: name, prompt: waiting[newest.thread] ?? "")
    case .untold: text = Self.untoldLine(name: name)
    case .failed(let code): text = Self.failedLine(name: name, code: code)
    }
    return live.count > 1 ? "\(text) (+\(live.count - 1) more in \(MacWords.agentScreenName))" : text
  }

  /// The thread's name as config.json has it, cleaned to one short line; its id when it has none.
  public static func name(_ thread: String, names: [String: String]) -> String {
    names[thread].flatMap { SessionSwitcher.cleanTitle($0) } ?? SessionSwitcher.cleanTitle(thread) ?? "A thread"
  }

  /// The prompt names (`WorkerNotice.promptName`) whose questions come as a card and a Talos popup with buttons: no terminal in their line.
  static let answeredOnCard: Set<String> = ["approve a project MCP server", "bypass permissions", "development channels"]
  /// The prompts nobody named (`PromptDetector.Prompt.title`) that a card answers when the Mac can read them whole (a tool permission, the agent's question).
  static let answeredOnPaneCard: Set<String> = ["Bash command", "file create", "file edit", "question"]

  public static func waitingLine(name: String, prompt: String) -> String {
    if answeredOnCard.contains(prompt) {
      return "\(SupervisorNotice.needsYou): the \(name) agent is waiting on a '\(prompt)' prompt. Answer it on its card or in the Talos popup."
    }
    // the deaf-thread alarm (WorkerDeaf.swift): not a prompt, a screen Talos cannot type into
    if prompt == WorkerNotice.refusedKind {
      return "\(name) is stuck and can't read your messages. Restarting it keeps the conversation: open the thread and choose Restart."
    }
    let what = prompt.isEmpty ? "a prompt" : "a '\(prompt)' prompt"
    if answeredOnPaneCard.contains(prompt) { return "\(SupervisorNotice.needsYou): the \(name) agent is waiting on \(what). Answer it on its card, or at the Mac." }
    return "\(SupervisorNotice.needsYou): the \(name) agent is waiting on \(what). Choose \(MacWords.agentScreenPath)."
  }

  public static func untoldLine(name: String) -> String {
    "Couldn't tell the \(name) thread that its agent is waiting on a prompt. Choose \(MacWords.agentScreenPath) to answer it."
  }

  /// One plain sentence per code, without the pointer to Terminals: the banner's words.
  public static func failedSentence(name: String, code: String) -> String {
    switch code {
    case "crash_loop": return "The \(name) agent kept stopping, so Talos stopped it"
    case "start_failed": return "The \(name) agent didn't start"
    case "needs_mac": return "The \(name) agent stopped at a question only this Mac can answer"
    case "resume_missing": return "The \(name) agent's conversation can't be resumed"
    case "folder_claimed": return "The \(name) agent didn't start: another thread's agent works in that folder"
    case "mode_escalation_denied": return "The \(name) agent wasn't started: it would have more access than your main agent"
    default: return "The \(name) agent stopped and needs attention"
    }
  }

  public static func failedLine(name: String, code: String) -> String {
    failedSentence(name: name, code: code) + ". Choose \(MacWords.agentScreenPath) for the reason."
  }

  /// The banner for a thread session that failed. One tag per thread, so a second failure of the same thread replaces the first.
  public static func failedBanner(agent: String, thread: String, name: String, code: String) -> NativeNotice {
    NativeNotice(
      title: NotificationPolicy.cleanAgentName(agent), body: failedSentence(name: name, code: code), navigate: nil,
      tag: "worker:failed:\(thread)", quiet: false, opensTerminal: true)
  }
}

/// The Talos home the thread sessions run from is chosen when their manager is built. `desktop.json` can name another one later
/// (an imported command with `TALOS_APP_HOME=`), and Main and its bridge follow it at their next start. What the manager does then:
public enum TalosHomeChange {
  public enum Plan: Equatable, Sendable {
    case same
    /// Nothing of ours runs from the old home: stop watching it and start again from the new one.
    case move
    /// A thread session may be running from the old home. Moving would orphan it, so the owner is told to restart Talos.
    case restartNeeded
  }

  /// `pythonBundled`: the app carries its own python, which sits in the home it was copied to at launch. A manager moved to another home
  /// would find that python inside the old one, outside the new home's own tree, and refuse it; so the move waits for a restart (the
  /// copy is made again for the new home at the next launch).
  public static func plan(built: String, wanted: String, workersMayRun: Bool, pythonBundled: Bool = false) -> Plan {
    if same(built, wanted) { return .same }
    return workersMayRun || pythonBundled ? .restartNeeded : .move
  }

  /// Two spellings of one folder (a trailing slash, `/./`) are the same home.
  public static func same(_ a: String, _ b: String) -> Bool {
    (a as NSString).standardizingPath == (b as NSString).standardizingPath
  }

  /// `TALOS_APP_HOME` from desktop.json's `env`, else the app's own environment, else the default. An empty value is no value.
  public static func home(configEnv: [String: String], processEnv: [String: String], userHome: String) -> String {
    func set(_ v: String?) -> String? { v.flatMap { $0.isEmpty ? nil : $0 } }
    return set(configEnv["TALOS_APP_HOME"]) ?? set(processEnv["TALOS_APP_HOME"]) ?? userHome + "/.config/talos/app"
  }

  public static let restartPrefix = "The Talos home changed"
  public static func restartNotice(to home: String) -> String {
    "\(restartPrefix) to \(home), but thread agents are still running from the old one. Quit and reopen Talos to move them."
  }
}
