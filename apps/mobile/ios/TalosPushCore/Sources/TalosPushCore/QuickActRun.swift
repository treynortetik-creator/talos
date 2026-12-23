import Foundation

/// How one Reply or Approve press from a notification ends, with iOS and the network behind closures so a test can drive it.
///
/// Four rules live here and nowhere else:
/// 1. A press ends exactly once: the relay's answer, a local failure, or iOS running out of background time, whichever comes
///    first. The system's completion handler is called once, and a late answer posts nothing.
/// 2. Nothing is shown as sent that was not accepted. Only a 2xx answer ends with no failure notice; a refusal, an answer the
///    phone cannot read, or no answer after one retry ends with a notice that says what to do.
/// 3. A press that may have gone through but was cut off by iOS says so, instead of vanishing.
/// 4. The owner is told to send again only when no try can have reached the relay. After a lost answer the relay may hold the
///    reply, and sending it again from the app (a new id) would post it twice, so the notice says to check instead.
public final class QuickActRun: @unchecked Sendable {
    /// Posts a failure notice (its text never holds the message), then calls the closure.
    public typealias NotifyFailure = (_ message: String, _ then: @escaping () -> Void) -> Void
    /// What one try came to: the HTTP status (nil when no answer came), the relay's `error` field, and whether the request
    /// provably never left the phone (`RichPush.neverLeft`; false when unsure).
    public typealias Reply = (_ status: Int?, _ code: String?, _ neverLeft: Bool) -> Void
    /// Sends the body once and reports what it came to.
    public typealias Transport = (_ body: Data, _ reply: @escaping Reply) -> Void
    /// Runs the closure after a short wait.
    public typealias RetryLater = (_ run: @escaping () -> Void) -> Void

    public static let unconfirmedMessage = "Talos couldn't confirm that went through. Open Talos to check."
    public static let noSignalMessage = "No signal, so Talos couldn't send that. Open Talos and try again."

    private let notifyFailure: NotifyFailure
    private let complete: () -> Void
    private let endBackgroundTask: () -> Void
    private let lock = NSLock()
    private var settled = false

    public init(notifyFailure: @escaping NotifyFailure, complete: @escaping () -> Void, endBackgroundTask: @escaping () -> Void) {
        self.notifyFailure = notifyFailure
        self.complete = complete
        self.endBackgroundTask = endBackgroundTask
    }

    private func claim() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if settled { return false }
        settled = true
        return true
    }

    /// Ends the press. `message` nil = accepted. Only the first call counts.
    public func conclude(_ message: String?) {
        guard claim() else { return }
        if let message {
            notifyFailure(message) { [self] in complete(); endBackgroundTask() }
        } else {
            complete(); endBackgroundTask()
        }
    }

    /// iOS is about to suspend the app with the send unconfirmed.
    public func timeExpired() {
        if claim() {
            notifyFailure(Self.unconfirmedMessage) {}
            complete()
        }
        endBackgroundTask()
    }

    /// One try, and one retry with the same body if the outcome says a retry is worth it.
    public func send(body: Data, transport: @escaping Transport, retryLater: @escaping RetryLater) {
        attempt(0, false, body, transport, retryLater)
    }

    /// `mayHaveArrived`: an earlier try of this press may have reached the relay.
    private func attempt(_ n: Int, _ mayHaveArrived: Bool, _ body: Data, _ transport: @escaping Transport, _ retryLater: @escaping RetryLater) {
        transport(body) { [self] status, code, neverLeft in
            let unsure = mayHaveArrived || !neverLeft
            switch RichPush.outcome(status: status, code: code) {
            case .done: conclude(nil)
            case .retry where n < 1: retryLater { self.attempt(n + 1, unsure, body, transport, retryLater) }
            case .retry: conclude(unsure ? Self.unconfirmedMessage : Self.noSignalMessage)
            case let .failed(message) where mayHaveArrived && RichPush.saysSendAgain(message): conclude(Self.unconfirmedMessage)
            case let .failed(message): conclude(message)
            }
        }
    }
}
