import os
import WebKit

extension WKWebView {
  /// Ends this view for good: stops its load, cuts its delegates and, so the web process cannot outlive the view,
  /// terminates that process. WKWebView has no public call for the last step, so it asks for WebKit's own
  /// `_killWebContentProcess` only when the view answers to it. Where it does not, the leak would come back unseen, so
  /// one `webview_kill_unavailable` line goes to the log (the unified log by default) on every such retire.
  @MainActor
  func retire(log: (String) -> Void = { os_log("%{public}@", log: OSLog(subsystem: "com.talos.desktop", category: "web"), type: .error, $0) }) {
    stopLoading()
    navigationDelegate = nil
    uiDelegate = nil
    removeFromSuperview()
    let kill = NSSelectorFromString("_killWebContentProcess")
    if responds(to: kill) { _ = perform(kill) } else { log("webview_kill_unavailable") }
  }
}
