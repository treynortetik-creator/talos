import BridgeGuard
import UIKit
import XCTest

@testable import App

@MainActor
final class TrustBannerViewTests: XCTestCase {
    private func tap(_ action: UIAlertAction) {
        typealias Handler = @convention(block) (UIAlertAction) -> Void
        guard let block = action.value(forKey: "handler") else { return }   // Cancel has no handler: it only closes the alert
        unsafeBitCast(block as AnyObject, to: Handler.self)(action)
    }

    func testCancelRemovesNothingAndRemoveRemovesOnce() throws {
        var removed = 0
        let alert = RemoveConfirm.alert { removed += 1 }
        tap(try XCTUnwrap(alert.actions.first { $0.style == .cancel }))
        XCTAssertEqual(removed, 0, "Cancel removes nothing")
        tap(try XCTUnwrap(alert.actions.first { $0.style == .destructive }))
        XCTAssertEqual(removed, 1)
    }
}
