import Foundation

/// Decides whether the web page in the window is hung. A page that is only busy (a long synchronous paste, a loaded host)
/// answers late; a page that is gone never answers. OBSERVED (#1868): a 120-line paste stalls the page's script thread for
/// about 6 s, and an idle page on a loaded host went quiet for 11 s, yet both came back. So the verdict needs two probes,
/// spaced apart, and only a page silent through both is hung. Any answer to any probe, however late, means alive.
public enum PageHangJudge {
  /// The first probe gets 8 s: longer than the 6 s paste stall seen, so a paste alone never reaches the second probe.
  public static let firstWindow: Duration = .seconds(8)
  /// The second probe, sent 8 s after the first, gets 10 s: with the first window this covers the 11 s idle stall with
  /// room, and the first probe's late answer still counts. A truly dead page costs 18 s of checking, plus up to 1.5 s for the next watchdog tick: replaced about 19.5 s after it died.
  public static let secondWindow: Duration = .seconds(10)

  /// `send` asks the page once and calls `answered` when (if) it replies. `sleep` is the clock. True means hung.
  /// Each wait ends the moment an answer arrives, so a healthy page frees the caller in milliseconds, not after the window.
  @MainActor
  public static func isHung(
    send: (@escaping @MainActor () -> Void) -> Void,
    sleep: @escaping @MainActor (Duration) async -> Void
  ) async -> Bool {
    var answered = false
    var wake: (@MainActor () -> Void)?
    let mark: @MainActor () -> Void = {
      answered = true
      wake?()
    }
    func wait(_ window: Duration) async {
      if answered { return }
      await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
        var resumed = false
        let finish: @MainActor () -> Void = { if !resumed { resumed = true; c.resume() } }
        wake = finish
        Task { @MainActor in
          await sleep(window)
          finish()
        }
      }
      wake = nil
    }
    send(mark)
    await wait(firstWindow)
    if answered { return false }
    send(mark)
    await wait(secondWindow)
    return !answered
  }
}
