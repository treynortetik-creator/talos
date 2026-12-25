/// The Paste button beside the invite field: whether it is on the page, and which build of it. macOS's button works out its gray state
/// when it is made and can keep it after the clipboard has changed in another app, so every look calls for a new one.
public struct JoinPasteOffer: Equatable, Sendable {
  public private(set) var shown = false
  /// Counts the looks; the view uses it as the button's identity.
  public private(set) var build = 0

  public init() {}

  /// Only when the page appears or the app comes to the front, so the button never comes or goes under the person's hands.
  /// `offersText` says whether the clipboard has text, without reading it.
  public mutating func look(_ offersText: () -> Bool) {
    shown = offersText()
    build += 1
  }
}
