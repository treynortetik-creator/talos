/// Keeps the display on while the microphone is active. It follows what WebKit reports, never a request of the page, so
/// no page can hold the display with its microphone closed. One hold at most, and each is given back.
@MainActor
public final class DisplayHold {
  private let take: () -> () -> Void
  private var giveBack: (() -> Void)?

  /// `take` holds the display and returns the way to let it go.
  public init(take: @escaping () -> () -> Void) { self.take = take }

  /// The capture's state changed; a muted or closed microphone is not active.
  public func microphone(active: Bool) {
    if active {
      giveBack = giveBack ?? take()
    } else {
      giveBack?()
      giveBack = nil
    }
  }

  /// Reads the capture's state now.
  public var isActive: () -> Bool = { false }

  /// The window is on screen again: a page that lived on may still hold the microphone, with no change to report.
  public func look() { microphone(active: isActive()) }

  /// The window closed, its view was replaced or its web process ended.
  public func pageGone() { microphone(active: false) }
}
