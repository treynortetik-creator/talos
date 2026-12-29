import WebKit
import XCTest

@testable import App

@MainActor
final class WebViewLivenessTests: XCTestCase {
    func testADeadProcessIsNotALivePage() {
        let error = NSError(domain: WKError.errorDomain, code: WKError.Code.javaScriptResultTypeIsUnsupported.rawValue)
        XCTAssertEqual(WebViewRevival.pulse(result: nil, error: error), .failed)
    }

    func testATimeoutEndsTheCheckEvenIfThePageAnswersLater() throws {
        var reply: ((Any?, Error?) -> Void)?
        var expire: (() -> Void)?
        var results: [PagePulse] = []
        WebViewRevival.ping(timeout: 1, evaluate: { reply = $0 }, after: { _, run in expire = run }) {
            results.append($0)
        }
        XCTAssertTrue(results.isEmpty)
        try XCTUnwrap(expire)()
        try XCTUnwrap(reply)("page", nil)
        XCTAssertEqual(results, [.silent])
    }
}
