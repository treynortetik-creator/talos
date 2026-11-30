import BridgeGuard
import UIKit
import XCTest

@testable import App

/// The banner over the read-only page: plain words with no host, Retry and Details only, the host and the Remove button inside Details,
/// and a question before anything is removed. View only: no controller, no network.
@MainActor
final class TrustBannerViewTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 3_000_000)
    private var retried = 0
    private var removeTaps = 0

    private func banner() -> TrustBannerView {
        retried = 0
        removeTaps = 0
        let b = TrustBannerView(onRetry: { [unowned self] in retried += 1 }, onRemove: { [unowned self] in removeTaps += 1 })
        b.message.text = TrustWords.banner
        b.setDetails(TrustWords.details(lastVerified: now.addingTimeInterval(-3 * 3600), reason: .network, host: "mine.example.com", now: now))
        b.frame = CGRect(x: 0, y: 0, width: 390, height: 300)
        b.layoutIfNeeded()
        return b
    }

    /// The buttons a person can see and tap: hidden ones are not in the list.
    private func visibleButtons(_ root: UIView) -> [String] {
        var out: [String] = []
        func walk(_ v: UIView) {
            guard !v.isHidden else { return }
            if v is UIButton, let id = v.accessibilityIdentifier { out.append(id) }
            v.subviews.forEach(walk)
        }
        walk(root)
        return out.sorted()
    }

    func testTheFirstLineIsPlainWordsWithNoHostAndNoNameOfAFailure() {
        XCTAssertEqual(TrustWords.banner, "Can't reach your Mac right now. Sharing is paused until it answers.")
        let b = banner()
        XCTAssertEqual(b.message.text, TrustWords.banner)
        XCTAssertFalse(b.message.text?.contains("mine.example.com") ?? true, "the host is not in the first line")
        XCTAssertFalse(TrustWords.banner.contains("confirm"), "it says what is true: it cannot reach the Mac")
    }

    func testTheBannerShowsOnlyRetryAndDetailsAndRetryIsThePrimaryButton() {
        let b = banner()
        XCTAssertEqual(visibleButtons(b), ["trust.details", "trust.retry"])
        XCTAssertTrue(b.remove.isHidden, "Remove is inside Details")
        XCTAssertTrue(b.detailsLabel.isHidden)
        XCTAssertNotNil(b.retry.configuration?.baseBackgroundColor, "Retry is the filled button")
        XCTAssertNil(b.details.configuration?.baseBackgroundColor, "Details is the quiet one")
        b.retry.sendActions(for: .primaryActionTriggered)
        XCTAssertEqual(retried, 1)
    }

    func testDetailsShowsTheReasonTheAddressAndWhenTheMacWasLastConfirmedAndTogglesBack() {
        let b = banner()
        b.details.sendActions(for: .primaryActionTriggered)
        XCTAssertTrue(b.detailsShown)
        XCTAssertFalse(b.detailsLabel.isHidden)
        let text = b.detailsLabel.text ?? ""
        XCTAssertTrue(text.contains(TrustWords.why(.network, host: "mine.example.com")), text)
        XCTAssertTrue(text.contains("mine.example.com"), "the server address")
        XCTAssertTrue(text.hasSuffix("Last confirmed 3 hours ago."), text)
        XCTAssertEqual(visibleButtons(b), ["trust.details", "trust.remove", "trust.retry"])
        b.details.sendActions(for: .primaryActionTriggered)
        XCTAssertFalse(b.detailsShown)
        XCTAssertTrue(b.detailsLabel.isHidden)
        XCTAssertTrue(b.remove.isHidden)
    }

    func testTheDetailsNameTheServerExactlyOnceForEveryReason() {
        let reasons: [UnverifiedReason] = [.checking, .network, .macOffline, .unsupported, .macTimeout, .rateLimited, .badAnswer, .keyChanged, .saveFailed]
        for r in reasons {
            let text = TrustWords.details(lastVerified: nil, reason: r, host: "mine.example.com", now: now)
            XCTAssertEqual(text.components(separatedBy: "mine.example.com").count - 1, 1, "\(r): the address once, however the reason is worded: \(text)")
            XCTAssertTrue(text.hasSuffix("Last confirmed never."), "\(r)")
        }
        let off = TrustWords.details(lastVerified: nil, reason: .macOffline, host: "mine.example.com", now: now)
        XCTAssertTrue(off.hasPrefix("Your Mac is not connected to the Talos server.\nmine.example.com\n"), off)
        let net = TrustWords.details(lastVerified: nil, reason: .network, host: "mine.example.com", now: now)
        XCTAssertTrue(net.hasPrefix("mine.example.com did not answer.\n"), "the reason already names it: \(net)")
    }

    func testOnlyAMacThatDoesNotAnswerIsToldItCannotBeReached() {
        for r in [UnverifiedReason.network, .macOffline, .macTimeout, .rateLimited, .badAnswer] {
            XCTAssertEqual(TrustWords.bannerLine(for: r), TrustWords.banner, "\(r)")
        }
        let others: [UnverifiedReason] = [.keyChanged, .saveFailed, .unsupported, .checking]
        for r in others {
            let line = TrustWords.bannerLine(for: r)
            XCTAssertNotEqual(line, TrustWords.banner, "\(r) is not a Mac that does not answer")
            XCTAssertEqual(line, TrustWords.why(r, host: ""), "\(r): the existing words for it")
        }
        XCTAssertEqual(TrustWords.bannerLine(for: .keyChanged), "Your Mac's key changed and you have not accepted the new one.")
        XCTAssertFalse(TrustWords.bannerLine(for: .keyChanged).contains("reach"))
    }

    func testRemoveIsDestructiveAndTappingItOnlyAsksTheOwnerOfTheBanner() {
        let b = banner()
        b.details.sendActions(for: .primaryActionTriggered)
        XCTAssertEqual(b.remove.role, .destructive)
        XCTAssertEqual(b.remove.configuration?.title, "Remove this Talos server")
        b.remove.sendActions(for: .primaryActionTriggered)
        XCTAssertEqual(removeTaps, 1, "the banner reports the tap; the question comes before anything is removed")
    }

    func testVoiceOverNamesEachButtonAndSaysWhatItDoes() {
        let b = banner()
        XCTAssertEqual(b.retry.accessibilityLabel, "Retry")
        XCTAssertEqual(b.retry.accessibilityHint, "Checks again whether your Mac answers.")
        XCTAssertEqual(b.details.accessibilityLabel, "Details")
        XCTAssertEqual(b.details.accessibilityHint, "Shows why and when your Mac last answered.")
        XCTAssertEqual(b.details.accessibilityValue, "Hidden")
        XCTAssertEqual(b.remove.accessibilityLabel, "Remove this Talos server")
        XCTAssertEqual(b.remove.accessibilityHint, "Asks first. You will need to pair this phone again.")
        b.details.sendActions(for: .primaryActionTriggered)
        XCTAssertEqual(b.details.accessibilityValue, "Shown")
        XCTAssertTrue(b.detailsLabel.isAccessibilityElement)
    }

    // MARK: the question before Remove

    private func tap(_ action: UIAlertAction) {
        typealias Handler = @convention(block) (UIAlertAction) -> Void
        guard let block = action.value(forKey: "handler") else { return }   // Cancel has no handler: it only closes the alert
        unsafeBitCast(block as AnyObject, to: Handler.self)(action)
    }

    func testRemoveAsksFirstAndSaysWhatItCosts() {
        var removed = 0
        let alert = RemoveConfirm.alert { removed += 1 }
        XCTAssertEqual(alert.title, "Remove this Talos server?")
        XCTAssertEqual(alert.message, "You'll need to pair this phone again.")
        XCTAssertEqual(alert.preferredStyle, .alert)
        XCTAssertEqual(alert.actions.map(\.title), ["Remove", "Cancel"])
        XCTAssertEqual(alert.actions.map(\.style), [.destructive, .cancel])
        XCTAssertEqual(removed, 0, "showing the question removes nothing")
    }

    func testCancelRemovesNothingAndRemoveRemovesOnce() {
        var removed = 0
        let alert = RemoveConfirm.alert { removed += 1 }
        tap(alert.actions[1])
        XCTAssertEqual(removed, 0, "Cancel removes nothing")
        tap(alert.actions[0])
        XCTAssertEqual(removed, 1)
    }
}
