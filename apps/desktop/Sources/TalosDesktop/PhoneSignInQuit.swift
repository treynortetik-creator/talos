import AppKit

/// The app's quit, for the phone sign-in's own login: it ends with the app (PhoneSignIn.stopForQuit). Kept in a file of its own:
/// a file that observes the app's quit must not name the rescue relaunch guard (MacMenuReviewCoreTests, noQuitNotificationCancelsTheRescue).
enum PhoneSignInQuit {
  static func observe(_ stop: @escaping @Sendable () -> Void) -> NSObjectProtocol {
    NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: nil) { _ in stop() }
  }
}
