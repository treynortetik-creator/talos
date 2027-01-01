import AVFoundation
import Capacitor
import MediaPlayer
import TalosAudioCore

/// Real AVAudioSession behind the policy's seam.
final class SystemAudioSession: AudioSessionDriving {
    private let session = AVAudioSession.sharedInstance()

    func apply(_ config: SessionConfig) throws {
        var options: AVAudioSession.CategoryOptions = []
        if config.mixWithOthers { options.insert(.mixWithOthers) }
        try session.setCategory(
            .playback,
            mode: config.spokenAudio ? .spokenAudio : .default,
            options: options)
    }

    func setActive(_ active: Bool, notifyOthers: Bool) throws {
        try session.setActive(active, options: notifyOthers ? [.notifyOthersOnDeactivation] : [])
    }
}

/// Real MPNowPlayingInfoCenter / MPRemoteCommandCenter behind the Now Playing seam (audit D37). All system calls run on the
/// main queue; the controller above it is lock-protected, so a late call from the page's queue cannot interleave.
final class SystemNowPlaying: NowPlayingDriving {
    private var tokens: [RemoteAction: Any] = [:]
    /// Set once by the plugin: routes a system command to `NowPlayingController.handle`.
    var onCommand: ((RemoteAction, Double?) -> Bool)?

    func publish(_ info: NowPlayingInfo) {
        var dict: [String: Any] = [
            MPMediaItemPropertyTitle: info.title,
            MPMediaItemPropertyArtist: info.artist,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: info.position,
            MPNowPlayingInfoPropertyPlaybackRate: info.rate,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
        ]
        if let d = info.duration { dict[MPMediaItemPropertyPlaybackDuration] = d }
        DispatchQueue.main.async {
            let center = MPNowPlayingInfoCenter.default()
            center.nowPlayingInfo = dict
            center.playbackState = info.rate > 0 ? .playing : .paused
        }
    }

    func withdraw() {
        DispatchQueue.main.async {
            let center = MPNowPlayingInfoCenter.default()
            center.nowPlayingInfo = nil
            center.playbackState = .stopped
        }
    }

    func enable(_ actions: Set<RemoteAction>) {
        DispatchQueue.main.async { [self] in
            let center = MPRemoteCommandCenter.shared()
            for action in RemoteAction.allCases {
                let command = self.command(for: action, in: center)
                if actions.contains(action) {
                    if tokens[action] == nil {
                        if action == .seekbackward || action == .seekforward {
                            (command as? MPSkipIntervalCommand)?.preferredIntervals = [10]
                        }
                        tokens[action] = command.addTarget { [weak self] event in
                            let position = (event as? MPChangePlaybackPositionCommandEvent)?.positionTime
                            return (self?.onCommand?(action, position) ?? false) ? .success : .noActionableNowPlayingItem
                        }
                    }
                    command.isEnabled = true
                } else {
                    if let token = tokens.removeValue(forKey: action) { command.removeTarget(token) }
                    command.isEnabled = false
                }
            }
        }
    }

    private func command(for action: RemoteAction, in center: MPRemoteCommandCenter) -> MPRemoteCommand {
        switch action {
        case .play: return center.playCommand
        case .pause: return center.pauseCommand
        case .seekbackward: return center.skipBackwardCommand
        case .seekforward: return center.skipForwardCommand
        case .nexttrack: return center.nextTrackCommand
        case .previoustrack: return center.previousTrackCommand
        case .seekto: return center.changePlaybackPositionCommand
        }
    }
}

/// `TalosAudio.setMode({mode})`: the web adapter's `audioSession.set(...)` (IOS-SPEC 6.2). The session is parked at launch
/// (category only, mixing, inactive) and activated only while a voice reply plays.
/// `setNowPlaying` / `updateNowPlaying` / `clearNowPlaying` drive the lock screen and Control Center (audit D37); the system's
/// play, pause, skip and scrub commands come back to the page as `remoteCommand` events, and AVAudioSession interruptions as
/// `interruption` events (`{phase: "began"}`, `{phase: "ended", shouldResume}`).
@objc(TalosAudioPlugin)
public class TalosAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TalosAudioPlugin"
    public let jsName = "TalosAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setMode", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setConversation", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setNowPlaying", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateNowPlaying", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearNowPlaying", returnType: CAPPluginReturnPromise),
    ]

    /// Shared with AppDelegate so launch configuration and later calls go through one policy. The policy has its own lock,
    /// and every call from here runs on `queue`, so ordering follows arrival.
    static let policy: AudioSessionPolicy = {
        let p = AudioSessionPolicy(driver: SystemAudioSession())
        p.onWarning = { NSLog("Talos: \($0)") }
        return p
    }()
    static let queue = DispatchQueue(label: "app.talos.audio-session")
    private static let systemNowPlaying = SystemNowPlaying()
    /// One controller for the process, like `policy`: the page that set the info and the reset that clears it share it.
    static let nowPlaying: NowPlayingController = {
        let c = NowPlayingController(driver: systemNowPlaying)
        systemNowPlaying.onCommand = { action, position in c.handle(action, position: position) }
        return c
    }()
    private var observer: NSObjectProtocol?
    private var resetObserver: NSObjectProtocol?
    private var routeObserver: NSObjectProtocol?

    /// The page went away (reload, navigation, web content process death): give the audio route back.
    static func resetSession() {
        queue.async { policy.reset() }
        // The page that owned the lock-screen controls is gone: its controls must not outlive it.
        nowPlaying.clear()
    }

    override public func load() {
        TalosAudioPlugin.nowPlaying.emit = { [weak self] action, position in
            var data: [String: Any] = ["action": action]
            if let position { data["position"] = position }
            self?.notifyListeners("remoteCommand", data: data)
        }
        // Every interruption reaches the page (item 6b): it restarts the clip iOS paused when the call is over.
        TalosAudioPlugin.policy.onInterruptionWithReason = { [weak self] event, reason in
            self?.notifyListeners(AudioInterruption.eventName, data: event.payload(reason: reason))
        }
        observer = TalosAudioPlugin.observeInterruptions()
        resetObserver = TalosAudioPlugin.observeMediaServicesReset()
        routeObserver = TalosAudioPlugin.observeRouteLoss { [weak self] in
            self?.notifyListeners(AudioInterruption.eventName, data: ["phase": "routeLost"])
        }
    }

    /// iOS's interruption notice as the policy's type. Nil for anything it cannot read: never guessed as a resume.
    static func interruption(from userInfo: [AnyHashable: Any]?) -> AudioInterruption? {
        guard let raw = userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return nil }
        switch type {
        case .began:
            return .began
        case .ended:
            let options = (userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt)
                .map(AVAudioSession.InterruptionOptions.init(rawValue:)) ?? []
            return .ended(shouldResume: options.contains(.shouldResume))
        @unknown default:
            return nil
        }
    }

    /// iOS's reason for a "began" (the key exists since iOS 14.5, below our 17.0 floor; absent on an `ended`). Nil for a code
    /// this build does not know.
    static func interruptionReason(from userInfo: [AnyHashable: Any]?) -> AudioInterruptionReason? {
        guard let raw = userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt else { return nil }
        return AudioInterruptionReason(code: raw)
    }

    /// A media-services reset drops the session's setup: the policy forgets what it applied, so the next set() applies again.
    static func observeMediaServicesReset() -> NSObjectProtocol {
        NotificationCenter.default.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil) { _ in
            TalosAudioPlugin.queue.async { TalosAudioPlugin.policy.mediaServicesWereReset() }
        }
    }

    /// Headphones pulled out, or a Bluetooth speaker gone: the page stops, so nothing goes on through the phone's own speaker.
    /// Told at any time, also while no session is active. A page that does not know this phase drops it.
    static func observeRouteLoss(
        center: NotificationCenter = .default, tell: @escaping @Sendable () -> Void
    ) -> NSObjectProtocol {
        center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { note in
            let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            if raw == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue { tell() }
        }
    }

    /// Watches for interruptions and hands each to the policy on its queue: the route step, then the page is told. On `ended`
    /// the route is taken back only when the system says to; otherwise his music resumes on its own.
    static func observeInterruptions(
        center: NotificationCenter = .default,
        policy: AudioSessionPolicy = TalosAudioPlugin.policy,
        queue: DispatchQueue = TalosAudioPlugin.queue
    ) -> NSObjectProtocol {
        center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { note in
            guard let event = interruption(from: note.userInfo) else { return }
            let reason = interruptionReason(from: note.userInfo)
            queue.async { policy.handle(event, reason: reason) }
        }
    }

    deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        if let resetObserver { NotificationCenter.default.removeObserver(resetObserver) }
        if let routeObserver { NotificationCenter.default.removeObserver(routeObserver) }
    }

    @objc func setMode(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        guard let raw = call.getString("mode"), let mode = AudioMode(rawValue: raw) else {
            return call.reject("mode must be playback, paused or idle")
        }
        TalosAudioPlugin.queue.async {
            do {
                try TalosAudioPlugin.policy.set(mode)
                call.resolve()
            } catch {
                call.reject("audio session: \(error.localizedDescription)")
            }
        }
    }

    /// The page's Hands-free conversation opens or ends. The page also reads that this method exists: an app without it
    /// refuses the microphone, so the page hides the feature there.
    @objc func setConversation(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        guard let open = call.getBool("open") else { return call.reject("open must be true or false") }
        TalosAudioPlugin.queue.async {
            do {
                try TalosAudioPlugin.policy.setConversation(open)
                call.resolve()
            } catch {
                call.reject("audio session: \(error.localizedDescription)")
            }
        }
    }

    @objc func setNowPlaying(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        TalosAudioPlugin.nowPlaying.set(
            title: call.getString("title"), artist: call.getString("artist"),
            duration: call.getDouble("duration"), position: call.getDouble("position"), rate: call.getDouble("rate"),
            actions: (call.getArray("actions") as? [String]) ?? [])
        call.resolve()
    }

    @objc func updateNowPlaying(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        TalosAudioPlugin.nowPlaying.update(
            duration: call.getDouble("duration"), position: call.getDouble("position"), rate: call.getDouble("rate"))
        call.resolve()
    }

    @objc func clearNowPlaying(_ call: CAPPluginCall) {
        guard TalosPluginGate.allows(bridge) else { return call.reject("not allowed from this page") }
        TalosAudioPlugin.nowPlaying.clear()
        call.resolve()
    }
}
