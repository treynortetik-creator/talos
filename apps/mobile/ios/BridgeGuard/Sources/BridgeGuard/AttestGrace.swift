import Foundation

/// How long a Mac that does not answer is given before the owner is told, and when the next quiet check runs (pure, with the caller's
/// clock). A miss is a check that got no answer at all: a real answer that is wrong (a fail, a key change) never comes here, it acts at once.
///
/// Inside the grace the trust state stays `.pass`; the banner (`.unverified`) needs BOTH `graceSeconds` of silence, counted from the
/// FIRST miss of the run, and `missesNeeded` misses in a row. (A check made long after the last confirm that meets a one-minute restart
/// is the first miss of a short silence, however old the confirm was.) The 24-hour hard block is not touched: it still counts from the
/// last verified attest.
public struct AttestGrace: Sendable {
    /// Seconds of silence, from the first miss of a run, before a miss can show the banner.
    public static let graceSeconds: TimeInterval = 120
    /// Misses in a row before a miss can show the banner.
    public static let missesNeeded = 3
    /// The wait after the 1st, 2nd, ... miss while the grace lasts; the last one repeats.
    public static let backoff: [TimeInterval] = [2, 5, 10, 20, 30, 30]
    /// The wait between checks once the banner shows (while the app is in front).
    public static let slowRetry: TimeInterval = 60

    /// What one miss means: whether to show the banner now, and the wait before the next quiet check.
    public struct Plan: Equatable, Sendable {
        public let showUnverified: Bool
        public let retryIn: TimeInterval
    }

    /// Misses in a row, since the last answer. Going to the background does not reset it: only an answer does.
    public private(set) var misses = 0
    /// When the first miss of this run was made, nil after an answer.
    public private(set) var firstMissAt: Date?

    public init() {}

    /// The relay answered (a pass, or any real verdict): the run of misses is over.
    public mutating func answered() {
        misses = 0
        firstMissAt = nil
    }

    /// One check got no answer. `inGrace` is false when there is no confirm to be quiet about (the first check of a launch, or a relay
    /// that already shows the banner): the miss then shows at once, as it did before the grace existed.
    public mutating func missed(lastVerified: Date?, now: Date, inGrace: Bool) -> Plan {
        misses += 1
        if firstMissAt == nil { firstMissAt = now }
        guard inGrace else { return Plan(showUnverified: true, retryIn: Self.slowRetry) }
        if misses >= Self.missesNeeded, silentLongEnough(lastVerified: lastVerified, now: now) {
            return Plan(showUnverified: true, retryIn: Self.slowRetry)
        }
        return Plan(showUnverified: false, retryIn: Self.backoff[min(misses, Self.backoff.count) - 1])
    }

    /// 120 s have passed since the first miss. With no confirm on record, or one in the future (a clock that stepped back, as the 24-hour
    /// rule reads it), there is nothing to be quiet about: the misses alone count. A first miss in the future counts the same way.
    private func silentLongEnough(lastVerified: Date?, now: Date) -> Bool {
        guard let lastVerified, lastVerified <= now, let firstMissAt else { return true }
        let silence = now.timeIntervalSince(firstMissAt)
        return silence < 0 || silence >= Self.graceSeconds
    }
}
