import Foundation

/// What the page asks for. These are the strings the web adapter sends (`apps/web/src/lib/capacitorPlatform.ts`).
public enum AudioMode: String, Sendable, CaseIterable {
    /// A voice reply is playing (driving mode listening). Takes the audio route: other audio stops.
    case playback
    /// A clip is loaded and stopped (a pause, from the page or the lock screen). The session stays active and not mixing, so iOS
    /// keeps Talos as the Now Playing app: a mixing session is not eligible, and Play on the lock screen would reach Music instead.
    case paused
    /// Nothing is playing: give the route back and let other apps resume.
    case idle
}

/// How the session is set up (always the playback category). Mirrors AVAudioSession's, minus the framework.
public struct SessionConfig: Equatable, Sendable {
    /// Spoken-word mode: lets other apps' audio pause and resume around a reply.
    public var spokenAudio: Bool
    public var mixWithOthers: Bool

    public init(spokenAudio: Bool, mixWithOthers: Bool) {
        self.spokenAudio = spokenAudio
        self.mixWithOthers = mixWithOthers
    }

    /// Parked: set at launch and after every reply. Mixing, and never activated, so opening Talos does not stop his music.
    public static let parked = SessionConfig(spokenAudio: true, mixWithOthers: true)
    /// A reply is playing: not mixing, so it takes the route (and his podcast pauses for it).
    public static let playing = SessionConfig(spokenAudio: true, mixWithOthers: false)
}

/// An AVAudioSession interruption (a call, Siri, an alarm), without the framework. The plugin passes each one to the page as
/// the `interruption` event, so the page can restart a clip the system paused (item 6b); the page decides whether to.
public enum AudioInterruption: Equatable, Sendable {
    case began
    /// `shouldResume`: iOS's own hint that playback may start again now.
    case ended(shouldResume: Bool)

    /// The event name the web adapter listens for (`apps/web/src/lib/capacitorPlatform.ts`).
    public static let eventName = "interruption"

    /// What the page receives: `{phase: "began"}` or `{phase: "ended", shouldResume: Bool}`.
    public var payload: [String: Any] { payload(reason: nil) }

    /// The same, plus `reason` (a name from `AudioInterruptionReason`) on a "began" when iOS gave one. A page that does not
    /// know the field ignores it.
    public func payload(reason: AudioInterruptionReason?) -> [String: Any] {
        switch self {
        case .began:
            var d: [String: Any] = ["phase": "began"]
            if let reason { d["reason"] = reason.name }
            return d
        case .ended(let shouldResume): return ["phase": "ended", "shouldResume": shouldResume]
        }
    }
}

/// Why iOS interrupted (AVAudioSession.InterruptionReason, iOS 17.2+), without the framework. Raw codes are the SDK's.
public enum AudioInterruptionReason: Equatable, Sendable {
    case `default`, appWasSuspended, builtInMicMuted, routeDisconnected

    /// Nil for a code this build does not know.
    public init?(code: UInt) {
        switch code {
        case 0: self = .default
        case 1: self = .appWasSuspended
        case 2: self = .builtInMicMuted
        case 4: self = .routeDisconnected
        default: return nil
        }
    }

    public var name: String {
        switch self {
        case .default: return "default"
        case .appWasSuspended: return "appWasSuspended"
        case .builtInMicMuted: return "builtInMicMuted"
        case .routeDisconnected: return "routeDisconnected"
        }
    }
}

/// The slice of AVAudioSession the policy needs. Every call can throw; the policy never lets that reach the page as a
/// crash, only as a rejected call.
public protocol AudioSessionDriving: AnyObject {
    func apply(_ config: SessionConfig) throws
    func setActive(_ active: Bool, notifyOthers: Bool) throws
}

/// Owns the rules: parked at launch and never active until a reply plays (E17).
///
/// Every entry point takes one lock, so the plugin's queue, the interruption observer and a page reload can call in from
/// different threads without racing on `mode`. The driver's calls (which can block) run under the lock too.
public final class AudioSessionPolicy: @unchecked Sendable {
    private let lock = NSLock()
    private let driver: AudioSessionDriving
    private var _mode: AudioMode = .idle
    private var interrupted = false
    /// True until the current mode's session setup has succeeded; set again by a media-services reset. While false, `set` must
    /// apply. While true-applied (false here) and nothing is pending, a repeat `set` is a no-op: re-applying the category on
    /// every call is what produced nine interruptions in one listen.
    private var needsApply = true
    /// A deactivate that iOS refused ("busy" while something was still playing). Retried by the next call.
    private var releasePending = false
    /// Set while a conversation is open: the mode to come back to.
    private var afterConversation: AudioMode?
    /// Called with a short, secret-free description when a deactivate fails. The app logs it.
    public var onWarning: (@Sendable (String) -> Void)?
    /// Called after each interruption's route step, outside the lock. The plugin forwards it to the page.
    public var onInterruption: (@Sendable (AudioInterruption) -> Void)?
    /// Same moment as `onInterruption`, with iOS's reason when it gave one. The plugin forwards this one.
    public var onInterruptionWithReason: (@Sendable (AudioInterruption, AudioInterruptionReason?) -> Void)?

    public init(driver: AudioSessionDriving) { self.driver = driver }

    public var mode: AudioMode { lock.withLock { _mode } }

    /// Launch: the category only. Never activates (that is what would stop his music).
    public func configureAtLaunch() throws {
        try lock.withLock {
            try driver.apply(.parked)
            _mode = .idle
            interrupted = false
            needsApply = false
        }
    }

    public func set(_ new: AudioMode) throws {
        try lock.withLock {
            if afterConversation != nil {
                afterConversation = new
                return
            }
            // Nothing changed and nothing is pending: leave the session alone.
            if !needsApply, _mode == new, !interrupted, !releasePending { return }
            try setLocked(new)
        }
    }

    /// A spoken conversation is on screen (the Hands-free page). WebKit runs its microphone and sound in a session of its own
    /// (play and record with echo cancelling), so this app's session is given up for as long, and no reply takes it: an active
    /// session here would interrupt that one. Afterwards it is as it was, or as the page last asked in the meantime.
    public func setConversation(_ open: Bool) throws {
        try lock.withLock {
            if open, afterConversation == nil {
                let before = _mode
                try setLocked(.idle)
                afterConversation = before
            } else if !open, let after = afterConversation {
                afterConversation = nil
                if after != .idle { try setLocked(after) }
            }
        }
    }

    /// AVAudioSession.mediaServicesWereResetNotification: iOS dropped the session's setup, so forget what was applied and let
    /// the next `set` apply it again.
    public func mediaServicesWereReset() {
        lock.withLock { needsApply = true }
    }

    /// The page went away (reload, navigation, web process death): give the route back whatever it asked for last.
    public func reset() {
        lock.withLock {
            afterConversation = nil
            _ = try? setLocked(.idle)
        }
    }

    private func setLocked(_ new: AudioMode) throws {
        needsApply = true
        switch new {
        case .playback, .paused:
            // Paused is the same category as playing; active stays on. Nothing is made to pause here: the page already stopped its audio.
            try driver.apply(.playing)
            try driver.setActive(true, notifyOthers: false)
            releasePending = false
        case .idle:
            // Idle always ends parked with mode idle, even when iOS refuses to deactivate right now: the page asked to let
            // go, so nothing here may re-take the route later. A refused deactivate is remembered and retried.
            if _mode != .idle || releasePending {
                do {
                    try driver.setActive(false, notifyOthers: true)
                    releasePending = false
                } catch {
                    releasePending = true
                    onWarning?("audio session release was refused; will retry")
                }
            }
            _mode = .idle
            interrupted = false
            try driver.apply(.parked)
            needsApply = false
            return
        }
        _mode = new
        interrupted = false
        needsApply = false
    }

    /// One interruption from iOS: the route rule first, then the page is told. On `ended` the route is back before the page
    /// hears it, so its play() finds it taken. A route that cannot be taken back is logged, and the page is still told: its
    /// play() then fails where the owner sees it.
    public func handle(_ interruption: AudioInterruption, reason: AudioInterruptionReason? = nil) {
        switch interruption {
        case .began:
            interruptionBegan()
        case .ended(let shouldResume):
            do {
                try interruptionEnded(shouldResume: shouldResume)
            } catch {
                onWarning?("audio session could not be taken back after an interruption")
            }
        }
        onInterruption?(interruption)
        onInterruptionWithReason?(interruption, reason)
    }

    /// A phone call or Siri took the route. Web audio is paused by the system; remember that a reply was in progress.
    public func interruptionBegan() {
        lock.withLock { if _mode != .idle { interrupted = true } }
    }

    /// The interruption ended. Take the route back only when the system says to (`shouldResume`) and a reply
    /// was in progress; otherwise leave the session alone so the user's music can resume.
    public func interruptionEnded(shouldResume: Bool) throws {
        try lock.withLock {
            defer { interrupted = false }
            // A paused clip does not take the route back on its own; Play does, through `set(.playback)`. iOS deactivated
            // the session for the interruption, so that next `set` must apply even for the same mode.
            guard interrupted, shouldResume, _mode == .playback else {
                if interrupted { needsApply = true }
                return
            }
            try setLocked(_mode)
        }
    }
}
