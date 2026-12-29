import XCTest
@testable import BridgeGuard

/// Package E (audit D3, D6, D49): retry, launch fallback and file viewer decisions.
final class ShellPolicyTests: XCTestCase {
    let offline = URL(string: "capacitor://localhost/offline.html")!
    let retry = URL(string: "talos-retry://now")!

    func testAServerErrorFromTheRelayIsAFailedLoadSoItIsRetried() {
        for status in [500, 502, 503, 504, 408, 429] { XCTAssertTrue(BridgeGuard.isFailedPageLoad(statusCode: status), "\(status)") }
        for status in [200, 204, 304, 401, 403, 404] { XCTAssertFalse(BridgeGuard.isFailedPageLoad(statusCode: status), "\(status)") }
        XCTAssertFalse(BridgeGuard.isFailedPageLoad(statusCode: nil), "not an HTTP answer")
    }

    func testFailureStatusNeverShowsBody() {
        for code in [401, 410, 503] {
            guard case .failed(let m) = MediaPolicy.classify(statusCode: code, contentDisposition: "attachment", canShowMIMEType: true)
            else { return XCTFail("\(code) must fail, not show or download") }
            XCTAssertFalse(m.isEmpty)
        }
        XCTAssertEqual(MediaPolicy.classify(statusCode: 399, contentDisposition: nil, canShowMIMEType: true), .show)
    }

    func testFileNameCannotEscapeTempFolder() {
        XCTAssertEqual(MediaPolicy.safeFileName("../../etc/passwd"), "passwd")
        XCTAssertEqual(MediaPolicy.safeFileName("a\\b\\c.csv"), "c.csv")
        XCTAssertEqual(MediaPolicy.safeFileName(".hidden"), "hidden")
        XCTAssertEqual(MediaPolicy.safeFileName(nil), "file")
        XCTAssertEqual(MediaPolicy.safeFileName("   "), "file")
        XCTAssertEqual(MediaPolicy.safeFileName("report.pdf"), "report.pdf")
        XCTAssertLessThanOrEqual(MediaPolicy.safeFileName(String(repeating: "x", count: 500) + ".pdf").count, 120)
        XCTAssertTrue(MediaPolicy.safeFileName(String(repeating: "x", count: 500) + ".pdf").hasSuffix(".pdf"))
    }

    func testFileNameIsBoundedInBytesNotCharacters() {
        for name in [String(repeating: "\u{6F22}", count: 110) + ".pdf", String(repeating: "\u{1F600}", count: 100)] {
            let safe = MediaPolicy.safeFileName(name)
            XCTAssertLessThanOrEqual(safe.utf8.count, 255, safe)
            XCTAssertLessThanOrEqual(safe.utf8.count, MediaPolicy.maxFileNameBytes)
            XCTAssertFalse(safe.isEmpty)
        }
        let pdf = MediaPolicy.safeFileName(String(repeating: "\u{6F22}", count: 110) + ".pdf")
        XCTAssertTrue(pdf.hasSuffix(".pdf"))
        XCTAssertEqual(MediaPolicy.safeFileName("budget \u{6F22}\u{5B57}.csv"), "budget \u{6F22}\u{5B57}.csv")
    }
}
