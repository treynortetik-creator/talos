import AppKit
import Combine
import TalosDesktopCore
import TalosSupervisor

/// The page "Use Talos on your phone": the person sets up a server at a host, this Mac moves to it, and then the phone gets its code. The
/// host and the address are kept, and the code is the command's (`talos-app own-server code`), so the page goes on where it was after a quit.
@MainActor
final class PhoneServerModel: ObservableObject {
  enum Stage: Equatable { case choose, steps(PhoneHost), agent(PhoneHost), moving, connecting, code, done }

  enum AgentRun: Equatable { case address(String), failed(String) }

  struct Deps {
    /// The code the new server lets this Mac in with: the same one until a join used it up or the person wants another (`fresh`).
    var code: @MainActor (_ fresh: Bool) async -> String? = { _ in nil }
    var join: @MainActor (JoinInvite.Plan) async -> JoinRun = { JoinRun(outcome: .cannotRun, details: $0.host) }
    var draftWindow: WebController?
    /// The server is set up by the command: each sentence it says, the process to stop, and at the end the address or what went wrong.
    var agent: @MainActor (_ says: @escaping @MainActor (String) -> Void, _ started: @escaping @MainActor (Int32) -> Void) async -> AgentRun = {
      _, _ in .failed(PhoneServerCopy.agentFailed)
    }
    /// The window loads from the new server and signs in there; returns once it has, or after a few minutes.
    var follow: @MainActor () async -> Void = {}
    /// This Mac works with a server a phone can reach.
    var onServer: @MainActor () -> Bool = { false }
    var pairing: (any PhonePairing)?
    var copy: @MainActor (String) -> Void = { _ in }
    var open: @MainActor (URL) -> Void = { _ in }
  }

  static let shared = PhoneServerModel()

  @Published private(set) var stage: Stage = .choose
  @Published var address = "" { didSet { defaults.set(address, forKey: Self.addressKey) } }
  @Published private(set) var code: String?
  @Published private(set) var copied = false
  /// The person asked for another code: a server they already made still has the old one.
  @Published private(set) var renewed = false
  /// Their server is one they made with Railway's button, so it has no automatic updates yet.
  @Published private(set) var updatesByHand = false
  /// What the agent does right now, in the command's words.
  @Published private(set) var agentLine = ""
  private var agentPid: Int32?
  private var agentStopped = false
  /// What is wrong, in words, under the steps.
  @Published private(set) var problem: String?
  /// The join waits for an earlier change that only the invite page can clear.
  @Published private(set) var needsClearing = false
  @Published private(set) var pair: OnboardingFlow.Pair = .starting
  @Published private(set) var pairExpires: Date?
  /// This Mac moved to a server while the app ran: setup keeps it.
  private(set) var moved = false

  @Published private(set) var mac = MacPhone(state: .checking)
  @Published private(set) var sharing = false
  private var checking: Task<Void, Never>?
  private var pairingHere = false

  private var deps = Deps()
  private let defaults: UserDefaults
  private static let hostKey = "phoneServerHost"
  private static let addressKey = "phoneServerAddress"

  init(defaults: UserDefaults = .standard) { self.defaults = defaults }

  /// The page comes on screen: where the person was. Nothing that runs is disturbed.
  func opened(_ deps: Deps) {
    if case .agent = stage { return }
    guard ![.moving, .connecting, .code, .done].contains(stage) else { return }
    self.deps = deps
    sharing = MacPhone.enabled(home: OwnServerPin.home)
    self.deps.pairing?.onEvent = { [weak self] in self?.paired($0) }
    address = defaults.string(forKey: Self.addressKey) ?? ""
    problem = nil
    guard let host = defaults.string(forKey: Self.hostKey).flatMap(PhoneHost.init) else { return stage = .choose }
    // quit after the move and before the phone had its code
    if deps.onServer() { Task { await showCode() } } else { choose(host) }
  }

  func choose(_ host: PhoneHost) {
    defaults.set(host.rawValue, forKey: Self.hostKey)
    problem = nil
    (copied, renewed) = (false, false)
    stage = .steps(host)
    pairingHere = false
    if host == .mac { checkMac() } else { Task { await loadCode() } }
  }

  func checkMac(_ action: MacPhone.Action = .check) {
    guard stage == .steps(.mac) else { return }
    checking?.cancel()
    let home = OwnServerPin.home
    mac = MacPhone(state: .checking)
    checking = Task {
      let reply = await MacPhone.ask(action, home: home)
      guard !Task.isCancelled, stage == .steps(.mac) else { return }
      sharing = MacPhone.enabled(home: home)
      mac = reply
      if case .enable(let name) = action, reply.state == .on, reply.name == name,
        sharing, WebController.shared.onOwnServer {
        pairingHere = true
        stage = .code
        newCode()
      }
    }
  }

  func allowPhone() {
    guard let name = mac.name, [.ready, .changed, .on].contains(mac.state), WebController.shared.onOwnServer else {
      mac = MacPhone(state: .failed)
      return
    }
    checkMac(.enable(name))
  }

  func back() {
    checking?.cancel()
    defaults.removeObject(forKey: Self.hostKey)
    problem = nil
    stage = .choose
  }

  private func loadCode(fresh: Bool = false) async {
    guard case .steps(let choice) = stage, choice != .mac else { return }
    let host = stage
    let value = await deps.code(fresh)
    guard stage == host else { return }
    code = value
    if code == nil { problem = PhoneServerCopy.noCode }
  }

  func makeNewCode() {
    (copied, problem, code, renewed) = (false, nil, nil, true)
    Task { await loadCode(fresh: true) }
  }

  func copyCode() {
    guard let code else { return }
    deps.copy(code)
    copied = true
  }

  func openHost(_ host: PhoneHost) { host.page(code: code).map(deps.open) }

  func connect(byAgent: Bool = false) {
    guard case .steps(let choice) = stage, !address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
    problem = nil
    needsClearing = false
    stage = .moving
    let plan = JoinInvite.Plan.ownServer(address)
    let target = InviteInput.normalize(address).flatMap { RelayOrigin($0) }
    Task {
      if let window = deps.draftWindow, await !window.confirmServerMove(to: target, checkDrafts: true) {
        stage = .steps(choice)
        return
      }
      let run = await deps.join(plan)
      guard case .joined(let host, _) = run.outcome else {
        (problem, needsClearing) = Self.words(run.outcome)
        stage = .steps(choice)
        return
      }
      moved = true
      updatesByHand = choice == .railway && !byAgent
      if let window = deps.draftWindow, await !window.moveDrafts(to: RelayOrigin("https://" + host), expecting: host) {
        problem = JoinServerModel.draftsNotMoved
      }
      await showCode()
    }
  }

  /// The person's press starts it: it makes a server that costs money.
  func letAgent() {
    guard case .steps(let host) = stage else { return }
    (problem, needsClearing, agentStopped, agentLine) = (nil, false, false, PhoneServerCopy.agentStarts)
    stage = .agent(host)
    Task {
      let run = await deps.agent({ [weak self] in self?.agentLine = $0 }, { [weak self] in self?.agentStarted($0) })
      agentPid = nil
      stage = .steps(host)
      switch run {
      case .address(let a):
        address = a
        connect(byAgent: true)
      case .failed(let why): problem = agentStopped ? nil : why
      }
    }
  }

  /// Ends the command and what it started. What it made at Railway stays, and the next press goes on with it.
  func stopAgent() {
    guard case .agent = stage else { return }
    agentStopped = true
    if let pid = agentPid { killpg(pid, SIGTERM) }
  }

  /// The command's process number arrives only once it starts; a Stop pressed before that ends it at once.
  private func agentStarted(_ pid: Int32) {
    agentPid = pid
    if agentStopped { killpg(pid, SIGTERM) }
  }

  private static func words(_ o: JoinOutcome) -> (String?, clearing: Bool) {
    switch o {
    case .joined: return (nil, false)
    case .refused(let why), .unknownNeed(let why), .needsReplace(_, let why): return (why, false)
    case .needsDiscard, .needsUndo, .needsRejoin, .unfinished: return (PhoneServerCopy.unfinished, true)
    case .timedOut: return (JoinCopy.timedOut, false)
    case .unreadable: return (JoinCopy.unreadable, false)
    case .cannotRun: return (JoinCopy.cannotRun, false)
    }
  }

  private func showCode() async {
    pairingHere = false
    stage = .connecting
    await deps.follow()
    stage = .code
    newCode()
  }

  func newCode() {
    pair = .starting
    pairExpires = nil
    deps.pairing?.start()
  }

  func connectAnother() {
    stage = .code
    newCode()
  }

  /// The page has a phone's code or its end to show: the menu opens it, and starts no second code beside it.
  var showsPhone: Bool { stage == .code || stage == .done }

  func wordsMatch(_ event: NSEvent?, _ button: NSButton) {
    guard case .confirm(_, let words) = pair, deps.pairing?.approve(event: event, button: button) == true else { return }
    pair = .connecting(words: words)
  }

  func wordsDontMatch() {
    deps.pairing?.decline()
    newCode()
  }

  /// The page goes away: a code nobody confirmed ends with it, and the page makes a new one when it is opened again. A phone that is still
  /// connecting goes on, also after "isn't connected yet", and the page says what came of it when it is opened again.
  func closed() {
    checking?.cancel()
    guard showsPhone, stage == .done || !(pair.isConnecting || pair == .failed(OnboardingCopy.pairNotYet)) else { return }
    if stage == .code { deps.pairing?.cancel() }
    stage = .choose
  }

  /// The same rules as setup's own phone step (`OnboardingFlow`).
  private func paired(_ e: OnboardingFlow.Event) {
    guard stage == .code else { return }
    switch (e, pair) {
    case (.pairLink(let l), .starting), (.pairLink(let l), .scan):
      if !pairingHere {
        pair = .scan(link: l)
      } else if let link = mac.phoneLink(l) {
        pair = .scan(link: link)
      } else {
        deps.pairing?.cancel()
        pair = .failed(OnboardingCopy.pairFailed)
      }
    case (.pairExpires(let at), .scan):
      pairExpires = at
      if at == nil { pair = .starting }
    case (.pairWords(let w), .scan(let l)) where w.count == 4, (.pairWords(let w), .confirm(let l, _)) where w.count == 4:
      pair = .confirm(link: l, words: w)
    case (.pairConnected, .connecting), (.pairConnected, .failed(OnboardingCopy.pairNotYet)), (.pairSignedInAgain, _):
      for k in [Self.hostKey, Self.addressKey] { defaults.removeObject(forKey: k) }
      stage = .done
    case (.pairFailed(let m), _): pair = .failed(m)
    default: break
    }
  }
}

@MainActor
extension PhoneServerModel.Deps {
  static func live(model: SupervisorController) -> Self {
    let web = WebController.shared
    let join = JoinLive.deps(model: model)
    return Self(
      code: { fresh in
        let config = model.configNow
        return await Task.detached {
          guard let r = TalosAppCLI.resolve(config: config) else { return nil }
          let out = ProcessRunner.run(r.command + ["own-server", fresh ? "new-code" : "code"], env: ClaudeEnvScrub.scrub(r.env), timeout: 30, killGroup: true, input: nil)
          let code = out.out.trimmingCharacters(in: .whitespacesAndNewlines)
          return out.status == 0 && InviteInput.isCode(code) ? code : nil
        }.value
      },
      join: { await join.join($0, false) },
      draftWindow: web,
      agent: { says, started in
        let config = model.configNow
        return await Task.detached {
          guard let r = TalosAppCLI.resolve(config: config) else { return .failed(JoinCopy.cannotRun) }
          @Sendable func lines(_ d: Data) -> [String] { String(decoding: d, as: UTF8.self).split(separator: "\n").map(String.init) }
          let out = ProcessRunner.run(
            r.command + ["own-server", "railway", "--agreed"], env: ClaudeEnvScrub.scrub(r.env), timeout: 45 * 60,
            started: { pid in DispatchQueue.main.async { started(pid) } }, killGroup: true,
            onOutput: { d in
              guard d.last == UInt8(ascii: "\n"), let line = lines(d).last, !line.hasPrefix("https://") else { return }
              DispatchQueue.main.async { says(line) }
            })
          if out.status == 0, let address = lines(out.stdout).last, address.hasPrefix("https://") { return .address(address) }
          return .failed(lines(out.stderr).last ?? PhoneServerCopy.agentFailed)
        }.value
      },
      follow: {
        join.addressChanged()
        await OwnServerHost.shared.windowConnected(model: model, within: 180)
      },
      onServer: { !SignInAction.phoneNeedsServer },
      pairing: LivePhonePairing(config: { model.supervisor.currentConfig() }, web: web),
      copy: { SignInAction.copy($0) },
      open: { NSWorkspace.shared.open($0) })
  }
}
