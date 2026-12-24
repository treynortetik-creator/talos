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
    private var switchTaps = 0

    private func banner() -> TrustBannerView {
        retried = 0
        removeTaps = 0
        switchTaps = 0
        let b = TrustBannerView(onRetry: { [unowned self] in retried += 1 }, onSwitch: { [unowned self] in switchTaps += 1 }, onRemove: { [unowned self] in removeTaps += 1 })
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

    func testDetailsShowsTheReasonTheAddressAndWhenTheMacWasLastConfirmedAndTogglesBack() {
        let b = banner()
        b.details.sendActions(for: .primaryActionTriggered)
        XCTAssertTrue(b.detailsShown)
        XCTAssertFalse(b.detailsLabel.isHidden)
        let text = b.detailsLabel.text ?? ""
        XCTAssertTrue(text.contains(TrustWords.why(.network, host: "mine.example.com")), text)
        XCTAssertTrue(text.contains("mine.example.com"), "the server address")
        XCTAssertTrue(text.hasSuffix("Last confirmed 3 hours ago."), text)
        XCTAssertEqual(visibleButtons(b), ["trust.details", "trust.remove", "trust.retry", "trust.switch"])
        b.switchMac.sendActions(for: .primaryActionTriggered)
        XCTAssertEqual(switchTaps, 1)
        b.details.sendActions(for: .primaryActionTriggered)
        XCTAssertFalse(b.detailsShown)
        XCTAssertTrue(b.detailsLabel.isHidden)
        XCTAssertTrue(b.remove.isHidden)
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
        XCTAssertEqual(alert.message, "You'll need to pair this phone again. That Mac may still send this phone notifications until you remove the phone on that Mac.")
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
