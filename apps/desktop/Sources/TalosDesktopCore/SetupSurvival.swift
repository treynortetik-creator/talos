import Foundation

/// Setup outliving what would cut it short: an update that restarts the app in the middle of it, and the big window opening over it.

/// Whether the app's updater must wait for the setup window: setup is unfinished, the window is open, and somebody was busy in it lately.
/// A window that was closed, or left alone for `idleLimit`, holds nothing: a Mac whose setup was abandoned still updates.
public enum SetupInUse {
  public static let idleLimit: TimeInterval = 30 * 60

  public static func holdsUpdate(unfinished: Bool, windowOpen: Bool, working: Bool, lastActivity: Date?, now: Date) -> Bool {
    guard unfinished, windowOpen else { return false }
    if working { return true }  // a download or an install step is running
    guard let lastActivity else { return false }
    return abs(now.timeIntervalSince(lastActivity)) < idleLimit  // abs: a clock set back must not hold for hours
  }
}

/// What the setup window last said about itself. Written on the main thread, read by the updater on its own queue.
public final class SetupActivity: @unchecked Sendable {
  public static let shared = SetupActivity()
  private let lock = NSLock()
  private var open = false
  private var working = false
  private var last: Date?

  public init() {}

  public func opened(at now: Date = Date()) { lock.withLock { open = true; last = now } }
  public func closed() { lock.withLock { open = false } }
  /// A press, typing, or a change of step.
  public func touched(at now: Date = Date()) { lock.withLock { last = now } }
  /// A step that runs by itself. Its end counts as activity, so the owner gets the full time after it.
  public func setWorking(_ on: Bool, at now: Date = Date()) {
    lock.withLock {
      if working, !on { last = now }
      working = on
    }
  }

  public func holdsUpdate(unfinished: Bool, now: Date = Date()) -> Bool {
    lock.withLock { SetupInUse.holdsUpdate(unfinished: unfinished, windowOpen: open, working: working, lastActivity: last, now: now) }
  }
}

/// Who is asking for the big window.
public enum BigWindowDoor: Sendable {
  /// Nobody pressed for it: a launch, a Join, a Dock click.
  case unasked
  /// Connect this Mac (setup's own step, or the owner's press): the page there waits for a press on Continue, so the window has to open.
  case connectThisMac
}

extension OnboardingLaunch {
  /// Setup is unfinished and was not closed on purpose: the big window stays out of its way (not at launch, after a join or on a Dock click).
  public static func holdsMainWindow(home: String, configured: Bool, door: BigWindowDoor = .unasked) -> Bool {
    door == .unasked && OnboardingMarker.isNeeded(configured: configured, pending: OnboardingMarker.isPending(home: home))
      && !OnboardingDismissal.isSet(home: home)
  }

  /// The setup window went away: was that the owner closing it? Not when the app is quitting (an update's restart is a quit).
  public static func isDeliberateClose(finished: Bool, needed: Bool, appQuitting: Bool) -> Bool { needed && !finished && !appQuitting }
}

/// Where the setup window opens, and the small one with the four words: centred, but low and far enough left that macOS's three notes ("Background Items Added"), which stack up
/// at the top right of the screen until somebody closes them, lie beside or above its headings and buttons.
public enum SetupPlace {
  /// The three notes, from the top and the right edge of the screen's usable part, as measured on macOS 15.
  static let notes = CGSize(width: 362, height: 296)
  /// The window's own title strips and the step bar, which a note may cover.
  public static let aboveHeading: CGFloat = 116

  /// The window's origin in `visible` (the screen without the menu bar and the Dock, y upward). A screen too small for all of it gets the
  /// window as low and as far left as it goes.
  /// `covered`: how much of its top a note may cover.
  public static func origin(window: CGSize, visible: CGRect, covered: CGFloat = aboveHeading) -> CGPoint {
    let centred = CGPoint(x: visible.midX - window.width / 2, y: visible.midY - window.height / 2)
    let x = min(centred.x, visible.maxX - notes.width - window.width)
    let y = min(centred.y, visible.maxY - notes.height + covered - window.height)
    return CGPoint(x: max(visible.minX, x).rounded(), y: max(visible.minY, y).rounded())
  }
}

/// Where a setup in progress was, so a restart goes back there. The pasted invite link holds a secret code: the file is 0600, in the app's
/// own folder (the agent may read there but not write), never logged, and the link goes after a join, at the end of setup, on a deliberate
/// close, and at the first save or start after `inviteLife`.
public struct SetupResume: Codable, Equatable, Sendable {
  public static let inviteLife: TimeInterval = 24 * 60 * 60
  static let maxBytes = 16_384
  static let maxInvite = 4096

  public var step: OnboardingFlow.Step
  /// The invite question is still unanswered (`OnboardingFlow.needsInviteChoice`).
  public var inviteChoice: Bool
  /// A server was joined in this setup.
  public var joined: Bool
  public var invite: String?
  /// When `invite` was first kept (seconds since 1970). Without `invite`: a link still in the box got too old and is not kept again.
  public var inviteAt: Double?
  /// A phone was connected, kept so a restart at the last question still says so in the hello.
  public var phoneConnected: Bool?
  /// The person stopped a start in this setup: Talos doesn't start by itself after a restart either.
  public var stopped: Bool?

  public init(
    step: OnboardingFlow.Step, inviteChoice: Bool, joined: Bool, invite: String? = nil, inviteAt: Double? = nil, phoneConnected: Bool? = nil,
    stopped: Bool? = nil
  ) {
    self.step = step
    self.inviteChoice = inviteChoice
    self.joined = joined
    self.invite = invite
    self.inviteAt = inviteAt
    self.phoneConnected = phoneConnected
    self.stopped = stopped
  }

  public static func path(home: String) -> String { AutoSetup.appFolder(home: home) + "/setup-resume.json" }

  public static func clear(home: String) { try? FileManager.default.removeItem(atPath: path(home: home)) }

  /// What an earlier run left; nil when no setup is in progress or it was closed on purpose (the file then goes). A link past its life is
  /// taken out of the file.
  public static func load(home: String, now: Date = Date()) -> SetupResume? {
    guard OnboardingMarker.isPending(home: home), !OnboardingDismissal.isSet(home: home),
      let data = FileManager.default.contents(atPath: path(home: home)), data.count <= maxBytes,
      var saved = try? JSONDecoder().decode(SetupResume.self, from: data)
    else {
      clear(home: home)
      return nil
    }
    if saved.expired(now: now) {
      saved.invite = nil
      saved.inviteAt = nil
      saved.write(home: home)
    }
    return saved
  }

  /// Keeps this place. Nothing is kept (and an older file goes) before the folder is being made, on the first and last screens, or once
  /// the owner closed setup. The same link keeps the time it was first kept at; past its life none is kept until the box was empty once.
  public func save(home: String, now: Date = Date()) {
    guard OnboardingMarker.isPending(home: home), !OnboardingDismissal.isSet(home: home), step != .welcome, step != .copy, step != .hello else {
      return Self.clear(home: home)
    }
    var next = self
    if let link = invite, !link.isEmpty, link.utf8.count <= Self.maxInvite {
      let old = (FileManager.default.contents(atPath: Self.path(home: home))).flatMap { try? JSONDecoder().decode(SetupResume.self, from: $0) }
      let sameLife = old?.invite == link || old?.invite == nil
      next.inviteAt = (sameLife ? old?.inviteAt : nil) ?? now.timeIntervalSince1970
      if next.expired(now: now) { next.invite = nil }
    } else {
      next.invite = nil
      next.inviteAt = nil
    }
    next.write(home: home)
  }

  private func expired(now: Date) -> Bool { inviteAt.map { abs(now.timeIntervalSince1970 - $0) >= Self.inviteLife } ?? (invite != nil) }

  /// Whole or not at all, and never readable by anyone else.
  private func write(home: String) {
    guard let data = try? JSONEncoder().encode(self) else { return }
    let fm = FileManager.default
    let dir = AutoSetup.appFolder(home: home)
    try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let tmp = dir + "/.setup-resume-" + UUID().uuidString
    guard fm.createFile(atPath: tmp, contents: data, attributes: [.posixPermissions: 0o600]) else { return }
    if rename(tmp, Self.path(home: home)) != 0 { try? fm.removeItem(atPath: tmp) }
  }
}
