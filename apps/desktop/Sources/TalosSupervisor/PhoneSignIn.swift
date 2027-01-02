import Foundation
import TalosDesktopCore

/// What the thread line may say about the sign-in card: it is in the app, it may still come, or no phone can take a code.
public enum SignInCardState: Equatable, Sendable { case posted, coming, none }

/// A signed-out thread session, signed in from the phone (docs/OPTION-C.md "Signing in from the phone"): the Mac's twin of
/// apps/bridge/src/supervisor/signin.ts and signin-desk.ts. While the bridge's `signin-app.json` is fresh, a `claude auth login`
/// of its own runs in a pty (`ClaudeLoginSession`), its link goes into `signin.json`, and the bridge makes a card. The owner's
/// signed Send comes back in `signin-answer.json`; it is checked here (`SignInRules.verify`, against devices.json and this
/// object's own record of the link) and only then does the code go into the login. The code is never written, logged or audited.
/// When `claude auth status` says signed in, the sessions that waited restart.
/// The helper's desk (signin-desk.ts) works on the same files: each takes only the answer for its own link, and leaves a fresh
/// signin.json about the other's login alone.
///
/// Everything happens on its own queue, one `step` at a time. It never waits for the workers' queue (it reads what they last
/// published, and asks for restarts without waiting), so the workers may stop it from theirs.
public final class PhoneSignIn: @unchecked Sendable {
  public struct Timings: Sendable {
    public var tick: Double = 0.5
    /// The whole sign-in gets this long.
    public var limit: Double = 15 * 60
    /// The wait before the first restart of a login that died with no code typed; each next one is twice as long.
    public var respawn: Double = 5
    /// A login that took a code and neither ended nor signed in within this is hung: shorter than the bridge's wait for a result.
    public var codeWait: Double = 90
    /// How often Claude is asked after a code went in.
    public var codeCheck: Double = 2
    /// The wait before the next sign-in after one that failed.
    public var again: Double = 10 * 60
    /// How long the restarts after a success get to clear what was signed out.
    public var settle: Double = 120
    /// An unchanged signin.json is rewritten this often while a login waits (the bridge takes 15 s as stale).
    public var beat: Double = 5
    /// One `claude auth status`: signin.json is not rewritten while it runs, so well under the 15 s.
    public var status: Double = 8
    public init() {}
  }

  /// A login that dies with no code typed is started this many times in all.
  static let idleLogins = 3
  /// After this many sign-ins in a row that ended with no code typed, the next waits until the owner has been heard from.
  static let unattendedTries = 3

  public struct Deps: Sendable {
    /// The Talos home: the three sign-in files and devices.json.
    public var home: String
    /// A new login, not yet started; nil when there is no claude to run.
    public var login: @Sendable () -> ClaudeLoginSession?
    public var status: @Sendable () -> ClaudeSignInPlan.Check
    /// The thread sessions whose pane waits on the sign-in prompt.
    public var signedOutThreads: @Sendable () -> [String]
    public var restartThread: @Sendable (String) -> Void
    public var mainSignedOut: @Sendable () -> Bool = { false }
    public var restartMain: @Sendable () -> Void = {}
    /// This copy of the app runs the workers. A passive one starts nothing and writes nothing.
    public var active: @Sendable () -> Bool = { true }
    /// The Mac's own sign-in window is running a login: the owner is at the Mac, and two logins never run at once.
    public var ownerSigningIn: @Sendable () -> Bool = { false }
    /// Types the code into the login; false when not all of it was written.
    public var type: @Sendable (ClaudeLoginSession, String) -> Bool = { $0.submit(code: $1) }
    public var audit: @Sendable (String) -> Void = { _ in }
    /// Wall clock, seconds: what the files and the owner's tap are dated by.
    public var now: @Sendable () -> Double = { Date().timeIntervalSince1970 }
    /// Seconds that stop while the Mac sleeps and never jump: every wait here.
    public var awake: @Sendable () -> Double = { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }
    public init(
      home: String, login: @escaping @Sendable () -> ClaudeLoginSession?, status: @escaping @Sendable () -> ClaudeSignInPlan.Check,
      signedOutThreads: @escaping @Sendable () -> [String], restartThread: @escaping @Sendable (String) -> Void
    ) {
      self.home = home
      self.login = login
      self.status = status
      self.signedOutThreads = signedOutThreads
      self.restartThread = restartThread
    }
  }

  // MARK: the one login (SignInFlow)

  enum Failure: Equatable { case couldNotStart, timedOut, loginEnded }
  enum Phase: Equatable {
    case idle
    case waiting(url: String?, wantsCode: Bool, wrongCode: Bool, attempt: Int)
    case signedIn
    case failed(Failure)
    var isWaiting: Bool { if case .waiting = self { return true } else { return false } }
  }

  private struct Flow {
    var phase = Phase.idle
    var runs = 0
    var attempt = 1
    var wrongCode = false
    var submitted = false
    var submittedAt: Double = 0
    /// A code was typed into one of this run's logins: somebody is there.
    var codeTyped = false
    var idleDeaths = 0
    var checkedAfterEnd = false
    var lastStatusAt = -Double.infinity
    /// The next start of a login that died with no code typed (awake).
    var respawnAt: Double?
    /// When this run gives up (wall clock), as its card says.
    var endsAt: Double = 0
  }

  private struct Current {
    var key: String
    var run: Int
    var attempt: Int
    var prompt: SignInPrompt
    var answered = false
  }

  private let d: Deps
  private let timings: Timings
  private let queue = DispatchQueue(label: "talos.signin")
  private var timer: DispatchSourceTimer?
  private var flow = Flow()

  // the driver's memory (SignInDriver)
  private var failedAt: (wall: Double, awake: Double)?
  private var unattended = 0
  private var toldUsedUp = false
  private var signedInAt: Double = 0
  private var needsClean = false
  private var toldStuck = false
  private var needed: [String] = []

  // the desk's memory (SignInDesk)
  private var opened = false
  private var cur: Current?
  private var last: SignInStateFile.Last?
  private var wrote: SignInStateFile?
  /// A signin.json was there at the first look and has not been replaced yet.
  private var left = false
  private var wroteAt: Double = 0

  /// Read from other threads: the running login (so a stop can end it at once), whether a stop is asked, the published link's id, and
  /// whether a login is on its way for whoever is signed out (nil: nobody was at the last look, so the next look decides).
  private let lock = NSLock()
  private var session: ClaudeLoginSession?
  private var halted = false
  private var promptId: String?
  private var loginComing: Bool?

  public init(_ deps: Deps, timings: Timings = Timings()) {
    d = deps
    self.timings = timings
  }

  deinit { lock.withLock { session }?.stop() }

  public func startTicking() {
    lock.withLock { halted = false }
    queue.async { [self] in
      guard self.timer == nil else { return }
      let t = DispatchSource.makeTimerSource(queue: self.queue)
      t.schedule(deadline: .now(), repeating: self.timings.tick)
      t.setEventHandler { [weak self] in self?.step() }
      self.timer = t
      t.resume()
    }
  }

  /// One look, synchronously (tests).
  public func tickOnce() { queue.sync { step() } }

  /// The app is going, or its workers are: the login ends (about 2 s at most), and signin.json says nothing waits for a code. The
  /// close goes on the queue and is not waited for: a step may sit in `claude auth status` for seconds, and neither a quit's stop of
  /// the thread sessions nor the main thread waits for that. A halted step does nothing more.
  public func stop() {
    let s: ClaudeLoginSession? = lock.withLock {
      halted = true
      return session
    }
    s?.stop()
    queue.async { [self] in
      timer?.cancel()
      timer = nil
      close()
    }
  }

  /// The app is quitting: `stop`, waiting up to `seconds` for the login to end and the close to be written.
  public func stopForQuit(within seconds: Double) {
    let done = DispatchSemaphore(value: 0)
    DispatchQueue.global(qos: .userInitiated).async { [self] in
      stop()
      queue.async { done.signal() }
    }
    _ = done.wait(timeout: .now() + seconds)
  }

  /// The sign-in card stands in for the Mac's "Open on the Mac" login card: a phone can take a code, and a login for who is signed
  /// out waits, is being retried or has just succeeded. False once none is coming (the tries are used up, it failed, the restarts
  /// did not clear it, the Mac's own window is signing in), so the owner keeps a card.
  public func replacesMacCard() -> Bool { cardState() != .none && lock.withLock { !halted && loginComing != false } }


  /// `posted` only when the bridge says the card for the link waiting now has gone out.
  public func cardState() -> SignInCardState {
    guard let app = SignInAppFile.read(home: d.home), app.isFresh(nowMs: d.now() * 1000) else { return .none }
    let id = lock.withLock { promptId }
    return id != nil && app.posted == id ? .posted : .coming
  }

  private var isHalted: Bool { lock.withLock { halted } }

  // MARK: one step

  private func step() {
    guard !isHalted else { return }
    guard d.active() else { return close() }
    if !opened { open() }
    if d.ownerSigningIn() {
      if flow.phase.isWaiting {
        d.audit("signin_left_to_the_mac_window")
        cancelRun()
      }
    } else {
      drive()
    }
    guard !isHalted else { return }
    advance()
    guard !isHalted else { return }
    follow()
    publish()
    takeAnswer()
    noteWhetherALoginComes()
  }

  private func noteWhetherALoginComes() {
    let settling = needsClean && d.awake() - signedInAt < timings.settle
    let coming: Bool? = d.signedOutThreads().isEmpty ? nil : flow.phase.isWaiting || settling
    lock.withLock { loginComing = coming }
  }

  /// The first look of a copy that runs the workers. A code somebody had taken and not used is nobody's. An answer not taken may be the
  /// helper's: the bridge takes back what stays.
  private func open() {
    opened = true
    try? FileManager.default.removeItem(atPath: path(SignInRules.answerFile + ".taken"))
    // a state file left behind is replaced by "nothing waits", so its card closes: at once, or when it is no longer fresh
    left = FileManager.default.fileExists(atPath: path(SignInRules.stateFile))
  }

  private func close() {
    guard opened else { return }
    cancelRun()
    over(.ended)
    publish()
    opened = false
  }

  private func path(_ name: String) -> String { d.home + "/" + name }

  // MARK: the driver: whether to start one

  private func drive() {
    // without a phone that can take the code, a login would only wait for one that never comes
    guard let app = SignInAppFile.read(home: d.home), app.isFresh(nowMs: d.now() * 1000) else { return }
    let now = d.awake()
    let threads = d.signedOutThreads().sorted()
    if threads.isEmpty {
      needsClean = false
      toldStuck = false
      unattended = 0
      toldUsedUp = false
      return
    }
    if case .failed = flow.phase, failedAt == nil {
      failedAt = (d.now(), now)
      unattended = flow.codeTyped ? 0 : unattended + 1
    }
    // after a success, the restarts get a while to clear it. Still signed out after that (a refused token, say): no other login
    if needsClean {
      if now - signedInAt < timings.settle { return }
      if !toldStuck {
        toldStuck = true
        d.audit("signin_still_signed_out")
      }
      return
    }
    if flow.phase.isWaiting { return }
    // nobody has typed a code in several tries: no more cards and pushes until the owner has been heard from again
    if unattended >= Self.unattendedTries {
      guard let heard = app.ownerAtMs, heard > (failedAt?.wall ?? 0) * 1000 else {
        if !toldUsedUp {
          toldUsedUp = true
          d.audit("signin_tries_used_up")
        }
        return
      }
      unattended = 0
      toldUsedUp = false
    } else if case .failed = flow.phase, now - (failedAt?.awake ?? 0) < timings.again {
      return
    }
    failedAt = nil
    needed = threads
    d.audit("signin_started threads=\(threads.count)")
    start()
  }

  private func start() {
    let runs = flow.runs + 1
    flow = Flow()
    flow.runs = runs
    flow.endsAt = d.now() + timings.limit
    let s = d.status()
    guard !isHalted else { return }
    if s == .signedIn { return finish() }
    guard begin() else { return fail(.couldNotStart) }
    flow.phase = .waiting(url: nil, wantsCode: false, wrongCode: false, attempt: 1)
  }

  private func begin() -> Bool {
    // asked again here: a status check takes seconds, and two logins never run at once
    guard !d.ownerSigningIn(), let s = d.login() else { return false }
    // held before it starts: a stop from here on ends it, and one that came first starts nothing
    let go: Bool = lock.withLock {
      if halted { return false }
      session = s
      return true
    }
    guard go, (try? s.start()) != nil else {
      endLogin()
      return false
    }
    flow.submitted = false
    flow.checkedAfterEnd = false
    return true
  }

  private func endLogin() {
    let s: ClaudeLoginSession? = lock.withLock {
      defer { session = nil }
      return session
    }
    s?.stop()
  }

  private func cancelRun() {
    endLogin()
    flow.phase = .idle
    flow.respawnAt = nil
  }

  private func fail(_ why: Failure) {
    // not a failure of the phone's when the owner started the Mac's own window meanwhile
    if d.ownerSigningIn() {
      d.audit("signin_left_to_the_mac_window")
      return cancelRun()
    }
    endLogin()
    flow.respawnAt = nil
    flow.phase = .failed(why)
  }

  private func waitingAgain(wrongCode: Bool) {
    flow.attempt += 1
    flow.wrongCode = wrongCode
    flow.phase = .waiting(url: nil, wantsCode: false, wrongCode: wrongCode, attempt: flow.attempt)
  }

  /// One turn of the running login (`SignInFlow.loop`).
  private func advance() {
    guard flow.phase.isWaiting, !isHalted else { return }
    if d.now() >= flow.endsAt { return fail(.timedOut) }
    if let at = flow.respawnAt {
      guard d.awake() >= at else { return }
      flow.respawnAt = nil
      if !begin() { fail(.loginEnded) }
      return
    }
    guard let login = lock.withLock({ session }) else { return fail(.loginEnded) }
    let alive = login.isRunning
    let screen = alive ? SignInScreen.parse(rows: login.rows()) : SignInScreen()
    if alive {
      if screen.rejected && flow.submitted { flow.wrongCode = true }
      flow.phase = .waiting(url: screen.url, wantsCode: screen.wantsCode, wrongCode: flow.wrongCode, attempt: flow.attempt)
    }
    // a refused code ends the login: a fresh one gives a fresh link, and the error stays until a new code is typed
    if (!alive || (screen.rejected && flow.submitted)) && !flow.checkedAfterEnd {
      flow.checkedAfterEnd = true
      let s = d.status()
      guard !isHalted else { return }
      if s == .signedIn { return finish() }
      if flow.submitted || s == .notSignedIn {
        endLogin()
        let idle = !flow.submitted
        flow.submitted = false
        waitingAgain(wrongCode: flow.wrongCode || !idle)
        if idle {
          flow.idleDeaths += 1
          if flow.idleDeaths >= Self.idleLogins { return fail(.loginEnded) }
          flow.respawnAt = d.awake() + timings.respawn * pow(2, Double(flow.idleDeaths - 1))
        } else if !begin() {
          fail(.loginEnded)
        }
        return
      }
    }
    // after a code, ask Claude every couple of seconds (a login that took it may not have ended yet)
    if flow.submitted && d.awake() - flow.lastStatusAt >= timings.codeCheck {
      flow.lastStatusAt = d.awake()
      let s = d.status()
      guard !isHalted else { return }
      if s == .signedIn { return finish() }
    }
    // hung on the code: a fresh login, so the owner gets a new link and not a card that never ends
    if flow.submitted && login.isRunning && d.awake() - flow.submittedAt >= timings.codeWait {
      let s = d.status()
      guard !isHalted else { return }
      if s == .signedIn { return finish() }
      endLogin()
      flow.submitted = false
      waitingAgain(wrongCode: false)
      if !begin() { fail(.loginEnded) }
    }
  }

  /// Signed in: the sessions that waited restart (those that needed it at the start, and whoever signed out meanwhile).
  private func finish() {
    guard !isHalted else { return }  // a quit restarts nothing
    endLogin()
    flow.phase = .signedIn
    signedInAt = d.awake()
    needsClean = true
    let threads = Set(needed).union(d.signedOutThreads()).sorted()
    let main = d.mainSignedOut()
    d.audit("signin_done main=\(main) threads=\(threads.count)")
    if main { d.restartMain() }
    for id in threads { d.restartThread(id) }
  }

  /// The one place a code goes in: only while a login waits and has asked for one. `ClaudeLoginSession` types it, then Return on its own.
  private func submit(code: String) -> String? {
    guard !d.ownerSigningIn(), case .waiting(_, let wantsCode, _, _) = flow.phase, let login = lock.withLock({ session }), login.isRunning else { return "not_waiting" }
    guard wantsCode else { return "not_asking" }
    guard let clean = SignInRules.cleanCode(code) else { return "bad_code" }
    guard d.type(login, clean) else { return "write_failed" }
    flow.submitted = true
    flow.submittedAt = d.awake()
    flow.codeTyped = true
    flow.wrongCode = false
    flow.checkedAfterEnd = false
    return nil
  }

  // MARK: the desk: signin.json and the answer

  private func over(_ outcome: SignInOutcome) {
    guard let c = cur else { return }
    last = .init(id: c.prompt.id, outcome: outcome)
    cur = nil
    lock.withLock { promptId = nil }
  }

  /// Keeps the published prompt in step with the login.
  private func follow() {
    if flow.phase == .signedIn { return over(.signedIn) }
    guard case .waiting(let url, let wantsCode, let wrongCode, let attempt) = flow.phase else { return over(.ended) }
    // another login took its place: refused if it says so after a typed code (a hung one is only over)
    if let c = cur, c.run != flow.runs || attempt != c.attempt {
      over(c.run == flow.runs && c.answered && wrongCode ? .wrongCode : .ended)
    }
    guard let url, wantsCode else { return }
    let key = "\(flow.runs):\(attempt):\(url)"
    if cur?.key == key { return }
    over(.ended)
    let thread = needed.first.flatMap { WorkerSpec.isThreadId($0) ? $0 : nil }
    let prompt = SignInPrompt(id: DialogOffer.newId(), url: url, thread: thread, retry: wrongCode, expiresAt: ISOTime.string(flow.endsAt))
    cur = Current(key: key, run: flow.runs, attempt: attempt, prompt: prompt)
    lock.withLock { promptId = prompt.id }
    d.audit("signin_prompt_offered thread=\(thread ?? "")")
  }

  private func publish() {
    if cur == nil && last == nil && !left { return }
    var file = SignInStateFile(at: "", prompt: cur?.prompt, last: last)
    if file == wrote && (cur == nil || d.awake() - wroteAt < timings.beat) { return }
    // a fresh file about another's login: written over, its card would close or never hear the end
    if let id = SignInStateFile.freshId(home: d.home, nowMs: d.now() * 1000), id != wrote?.prompt?.id ?? wrote?.last?.id { return }
    let same = file
    file.at = ISOTime.string(d.now())
    guard write(file) else { return }
    wrote = same
    wroteAt = d.awake()
    left = false
  }

  @discardableResult
  private func write(_ file: SignInStateFile) -> Bool {
    do {
      try AtomicFile.write(try file.encoded(), to: path(SignInRules.stateFile), mode: 0o600)
      return true
    } catch {
      d.audit("signin_state_not_written")
      return false
    }
  }

  private func takeAnswer() {
    let (found, answer) = SignInAnswer.take(home: d.home, id: cur?.prompt.id, nowMs: d.now() * 1000)
    guard found else { return }
    // unreadable, or a second answer for a link that took a code: nothing is typed
    guard let a = answer, var c = cur, !c.answered else {
      return d.audit("signin_answer_ignored")
    }
    let devices = d.home + "/devices.json"
    let verdict = SignInRules.verify(a, prompt: c.prompt, nowMs: d.now() * 1000, pinnedKey: { DeviceKeys.pinnedKey($0, devicesPath: devices) })
    let signedHash = SpecHash.hex(Data(a.proof.signed.utf8))
    guard case .ok(let code, _) = verdict else {
      d.audit("signin_answer_refused why=\"\(verdict.why ?? "")\"")
      last = .init(id: c.prompt.id, outcome: .unverified, answer: signedHash)
      return publish()
    }
    if let why = submit(code: code) {
      // only a code that went in uses the link up: one that did not leaves it for the bridge's replacement card
      d.audit("signin_code_submitted ok=false why=\(why)")
      last = .init(id: c.prompt.id, outcome: .notTaken, answer: signedHash)
      guard why == "write_failed" else { return publish() }
      // part of the code may sit in this login's input: it ends, so a replacement code is never joined onto it
      cur = nil
      lock.withLock { promptId = nil }
      publish()
      endLogin()
      waitingAgain(wrongCode: false)
      if !begin() { fail(.loginEnded) }
      return
    }
    d.audit("signin_code_submitted ok=true")
    c.answered = true
    cur = c
  }
}
