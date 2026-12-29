import Foundation
import SwiftUI
import TalosDesktopCore

/// The Join a server screen's model: it owns a `JoinScreen`, turns its effects into the command run, the window's new address and the
/// log, and feeds each answer back in. The same model serves first setup and Mac settings; what the two do after "Joined" differs and is
/// theirs (`JoinServerView`'s buttons).
@MainActor
final class JoinServerModel: ObservableObject {
  struct Deps {
    /// Runs `talos-app join --json` off the main thread, with a time limit. `replace`: the owner said yes to switching.
    var join: @Sendable (JoinInvite.Plan, _ replace: Bool) async -> JoinRun
    /// `talos-app join --undo --json`.
    var undo: @Sendable () async -> JoinRun
    /// `talos-app join --discard-unfinished --json`, after the owner's yes.
    var discard: @Sendable () async -> JoinRun
    /// The command may have changed the server: make the Talos window follow what the command saved (desktop.json says "auto", which reads
    /// bridge.env, and the window loads from it).
    var addressChanged: @MainActor () -> Void
    /// The text of bridge.env, which the undo offer and the new address are read from.
    var bridgeEnv: @MainActor () -> String?
    var copy: @MainActor (String) -> Void
    /// One redacted line for the Mac app's own log. Never the invite code.
    var log: @MainActor (String) -> Void
    /// After a join: take the invite's code off the pasteboard when it is still the pasted text.
    var scrubPasteboard: @MainActor (_ secrets: [String]) -> Void

    /// A running SDK Main has a separately supervised bridge that connects by itself when its first server is added.
    var hostedMainRunning: @MainActor () -> Bool = { false }
    /// Whether the clipboard holds text, asked without reading it (macOS may put a question to the owner for a read).
    var clipboardHasText: @MainActor () -> Bool = { false }

    var draftWindow: WebController?

    /// Nothing wired: the command is not found, nothing is read, copied, logged or changed. The default of a screen that is only drawn.
    static let inert = Deps(
      join: { plan, _ in JoinRun(outcome: .cannotRun, details: "Join \(plan.host)") }, undo: { JoinRun(outcome: .cannotRun, details: "") },
      discard: { JoinRun(outcome: .cannotRun, details: "") },
      addressChanged: {}, bridgeEnv: { nil }, copy: { _ in }, log: { _ in }, scrubPasteboard: { _ in })
  }

  @Published private(set) var screen = JoinScreen()
  /// "Undo join" is on offer (an earlier address is kept) and the host it goes back to.
  @Published private(set) var undoHost: String?
  /// The server this Mac is on now, for the question before going back.
  @Published private(set) var currentHost: String?
  private(set) var bridgeWillConnect = false
  private(set) var moveStarted: Date?
  private(set) var changedServer = false
  @Published private(set) var checkingDrafts = false
  @Published private(set) var draftNote: String?
  private var draftCheck: Task<Void, Never>?
  static let mayLose = "Messages you haven't sent may be lost."
  static let draftsNotMoved = "Messages you haven't sent couldn't be moved."
  @Published private(set) var copied = false
  /// What "Copy details" gives for the last run: redacted when it was made.
  private(set) var details = ""
  #if DEBUG
    /// Every effect the screen asked for, in order (tests read it). Not kept in a release build: an effect holds the invite.
    private(set) var performed: [JoinScreen.Effect] = []
  #endif
  /// The code of the invite being joined, only until the answer is in (the pasteboard is cleaned of it after a join).
  private var secrets: [String] = []

  /// Asked at every press of Join: true when the join has to wait (setup, while Talos's code still loads) and somebody else presses it later.
  var holdJoin: () -> Bool = { false }

  private var deps: Deps

  init(deps: Deps) {
    self.deps = deps
    refreshUndo()
  }

  var undoOffered: Bool { undoHost != nil }

  func clipboardHasText() -> Bool { deps.clipboardHasText() }

  func send(_ e: JoinScreen.Event) {
    if e == .join, screen.canJoin, holdJoin() { return }
    var next = screen
    let effects = next.apply(e)
    if next.phase != screen.phase {
      draftCheck?.cancel()
      draftNote = nil
      checkingDrafts = false
      switch next.phase {
      case .askReplace, .askUndo:
        if let window = deps.draftWindow {
          checkingDrafts = true
          draftCheck = Task { [weak self] in
            let snapshot = await window.readDrafts("")
            guard !Task.isCancelled else { return }
            self?.draftNote = snapshot == nil ? Self.mayLose : snapshot?.note
            self?.checkingDrafts = false
          }
        }
      default: break
      }
    }
    screen = next
    if e == .tryAgain || e == .join || e == .undoYes || e == .discardYes { copied = false }
    perform(effects)
  }

  func edit(_ text: String) { send(.edit(text)) }

  /// A fresh screen: the field empty, the undo offer read again. The model of a window that is opened a second time.
  func reset() {
    guard !screen.busy else { return }
    draftCheck?.cancel()
    draftNote = nil
    checkingDrafts = false
    screen = JoinScreen()
    bridgeWillConnect = false
    moveStarted = nil
    changedServer = false
    copied = false
    details = ""
    refreshUndo()
  }

  /// "Go back to <host>": asks first. The question names both servers; only its yes runs the command.
  func askUndo() {
    guard let to = undoHost else { return }
    send(.askUndo(to: to, from: currentHost))
  }

  func refreshUndo() {
    let env = deps.bridgeEnv()
    currentHost = JoinUndo.currentHost(bridgeEnv: env)
    undoHost = JoinUndo.isOffered(bridgeEnv: env) ? (JoinUndo.previousHost(bridgeEnv: env) ?? "the earlier server") : nil
  }

  func copyDetails() {
    guard !details.isEmpty else { return }
    deps.copy(details)
    copied = true
  }

  private func serverMove(to target: RelayOrigin?, checkPages: Bool = true, checkDrafts: Bool = false, _ run: @escaping @MainActor () async -> Void) {
    let move = KeepAwake.Work.serverMove(UUID())
    KeepAwake.shared.work(move, running: true)
    Task {
      defer { KeepAwake.shared.work(move, running: false) }
      if checkPages, let window = deps.draftWindow, await !window.confirmServerMove(to: target, checkDrafts: checkDrafts) {
        var entry = JoinScreen()
        entry.apply(.edit(screen.text))
        screen = entry
        secrets = []
        moveStarted = nil
        bridgeWillConnect = false
        return
      }
      await run()
    }
  }

  private func perform(_ effects: [JoinScreen.Effect]) {
    for e in effects {
      #if DEBUG
        performed.append(e)
      #endif
      switch e {
      case .runJoin(let plan, let replace):
        moveStarted = Date()
        bridgeWillConnect = !replace && deps.hostedMainRunning() && JoinUndo.currentHost(bridgeEnv: deps.bridgeEnv()) == nil
        secrets = plan.secrets
        deps.log("join: started \(plan.host)\(replace ? " (switching)" : "")")
        let run = deps.join
        // Leaving this Mac's server does not require a second press to replace it.
        let target = RelayOrigin(plan.input)
        let own = deps.draftWindow?.onOwnServer == true
        let checkDrafts = !replace && own && deps.draftWindow?.signedIn == true
        serverMove(to: target, checkPages: replace || own || currentHost == nil, checkDrafts: checkDrafts) { [weak self] in
          let r = await run(plan, replace)
          await self?.finishSwitch(r, kind: .join, host: plan.host, target: target)
        }
      case .runUndo(let host):
        moveStarted = Date()
        bridgeWillConnect = false  // only a first join connects by itself
        deps.log("join: going back started")
        let run = deps.undo
        let earlier = deps.bridgeEnv().flatMap { RelayConfig.envValue("TALOS_APP_RELAY_URL_PREV", in: $0) }
        let target = earlier.flatMap { RelayOrigin($0) }
        serverMove(to: target) { [weak self] in
          let r = await run()
          await self?.finishSwitch(r, kind: .undo, host: host, target: target)
        }
      case .runDiscard:
        deps.log("join: clearing an unfinished change started")
        let run = deps.discard
        serverMove(to: nil, checkPages: false) { [weak self] in
          let r = await run()
          self?.finished(r, kind: .discard)
        }
      case .relayChanged:
        changedServer = true
        deps.addressChanged()
        refreshUndo()
      }
    }
  }

  private enum Kind { case join, undo, discard }

  /// The command has finished, but the old page is still in the window until relayChanged.
  private func finishSwitch(_ r: JoinRun, kind: Kind, host: String?, target: RelayOrigin?) async {
    var moved = true
    if let host, case .joined(let joined, _) = r.outcome, joined == host, let window = deps.draftWindow {
      moved = await window.moveDrafts(to: target, expecting: host)
    }
    finished(r, kind: kind)
    if !moved { draftNote = Self.draftsNotMoved }
  }

  private func finished(_ r: JoinRun, kind: Kind) {
    details = r.details
    deps.log("join: " + (kind == .undo ? "going back " : kind == .discard ? "clearing " : "") + Self.token(r.outcome))
    switch kind {
    case .join: send(.outcome(r.outcome))
    case .undo: send(.undoOutcome(r.outcome))
    case .discard: send(.discardOutcome(r.outcome))
    }
    if kind == .join, case .joined = r.outcome { deps.scrubPasteboard(secrets) }
    secrets = []
    refreshUndo()
  }

  /// The outcome as a short word for the log: no sentence from the command and nothing typed by the owner.
  static func token(_ o: JoinOutcome) -> String {
    switch o {
    case .joined(let host, _): return "ok \(host)"
    case .refused: return "refused"
    case .needsReplace(let h, _): return "needs the owner's yes to leave \(h)"
    case .unfinished: return "an earlier change was not finished"
    case .needsDiscard: return "needs the owner's yes to clear an unfinished change"
    case .needsUndo: return "needs the last server change undone"
    case .needsRejoin: return "needs a new invite"
    case .unknownNeed: return "refused for a reason this app does not know"
    case .timedOut: return "timed out"
    case .unreadable: return "answer not understood"
    case .cannotRun: return "command not found"
    }
  }
}
