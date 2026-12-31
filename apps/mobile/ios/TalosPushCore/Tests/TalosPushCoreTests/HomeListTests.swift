import XCTest
@testable import TalosPushCore
final class HomeListTests: XCTestCase {
    func testTheOldAnswerStillReadsAndTheWordsGoWithTheKey() throws {
        let answer = #"{"widgets":[{"id":"wd_1"}],"glance":{"state":"needs","text":"Book it?","offline_since":null,"runs":[{"at":"1","name":"Plan"}]}}"#
        let kept = HomeList.Kept(day: try XCTUnwrap(HomeList.day(from: Data(answer.utf8))), heardAt: Date(timeIntervalSince1970: 1))
        XCTAssertEqual(kept.day?.face(at: Date(timeIntervalSince1970: 2), heardAt: Date(timeIntervalSince1970: 1)), .needs("Book it?"))
        let key = try XCTUnwrap(HomeList.Key(id: "wk_" + String(repeating: "A", count: 26), secret: "talos_widget_" + String(repeating: "a", count: 43)))
        let sealed = try XCTUnwrap(key.seal(kept))
        XCTAssertEqual(key.open(sealed), kept)
        XCTAssertNil(HomeList.Key(id: key.id, secret: key.secret.replacingOccurrences(of: "aaa", with: "bbb"))?.open(sealed))
    }
}
