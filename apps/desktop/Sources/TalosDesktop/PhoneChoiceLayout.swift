import AppKit
import Foundation
import TalosDesktopCore

/// The cards of the phone step: how wide each is, and the height their words need. The height is worked out from the words (the
/// widest of the cards sets it), not typed in, so a longer sentence or a third card makes the card taller instead of spilling out of it.
/// `count`: how many of the cards are shown, from the front (two once a server is joined: no third "Join a server").
@MainActor
enum PhoneChoiceLayout {
  static let cards: [(icon: String, title: String, detail: String)] = [
    ("iphone", OnboardingCopy.phoneYes, OnboardingCopy.phoneYesBody),
    ("desktopcomputer", OnboardingCopy.phoneNo, OnboardingCopy.phoneNoBody),
    ("link", JoinCopy.choiceTitle, JoinCopy.choiceBody),
  ]

  static let sidePadding: CGFloat = 64
  static let gap: CGFloat = 16
  static let inner: CGFloat = 18
  static let iconHeight: CGFloat = 40
  static let stack: CGFloat = 12
  static let titleSize: CGFloat = 17
  static let detailSize: CGFloat = 14
  static let lineSpacing: CGFloat = 3
  /// Inter is wider than the font this measures with when it is not installed: measure as if the line were this much narrower.
  static let safety: CGFloat = 1.1

  static func cardWidth(count: Int) -> CGFloat { (OB.width - 2 * sidePadding - gap * CGFloat(count - 1)) / CGFloat(count) }

  static func textHeight(_ s: String, width: CGFloat, size: CGFloat, weight: NSFont.Weight, spacing: CGFloat) -> CGFloat {
    let style = NSMutableParagraphStyle()
    style.lineSpacing = spacing
    let r = NSAttributedString(string: s, attributes: [.font: OnboardingFonts.nsFont(family: "Inter", size: size, weight: weight), .paragraphStyle: style])
      .boundingRect(with: CGSize(width: width / safety, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading])
    return ceil(r.height)
  }

  /// What one card's content needs, padding included.
  static func needed(title: String, detail: String, count: Int) -> CGFloat {
    let width = cardWidth(count: count) - 2 * inner
    return 2 * inner + iconHeight + 2 * stack + textHeight(title, width: width, size: titleSize, weight: .semibold, spacing: 0)
      + textHeight(detail, width: width, size: detailSize, weight: .regular, spacing: lineSpacing)
  }

  /// Every card is this tall: the one that needs the most.
  static func cardHeight(count: Int) -> CGFloat { cards.prefix(count).map { needed(title: $0.title, detail: $0.detail, count: count) }.max() ?? 0 }
}
