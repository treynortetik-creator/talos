import Foundation
import XCTest
@testable import TalosCrashCore

final class CrashCoreTests: XCTestCase {
    private func fixture(_ name: String) throws -> Data {
        let url = try XCTUnwrap(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"))
        return try Data(contentsOf: url)
    }

    func testPayloadBecomesTheExpectedSummaries() throws {
        let got = CrashCore.summaries(fromPayloadJSON: try fixture("diagnostic-payload"))
        let want = try JSONDecoder().decode([CrashSummary].self, from: try fixture("expected-summaries"))
        XCTAssertEqual(got, want)
    }

    func testNotJSONGivesNothingAndDoesNotCrash() {
        XCTAssertEqual(CrashCore.summaries(fromPayloadJSON: Data("not json".utf8)), [])
        XCTAssertEqual(CrashCore.summaries(fromPayloadJSON: Data("[1,2,3]".utf8)), [])
        XCTAssertEqual(CrashCore.summaries(fromPayloadJSON: Data()), [])
    }

}
