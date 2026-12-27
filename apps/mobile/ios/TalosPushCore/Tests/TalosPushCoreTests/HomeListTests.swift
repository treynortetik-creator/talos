import XCTest
@testable import TalosPushCore
final class HomeListTests: XCTestCase {
    func testATapStaysOnItsItemAndTheWordsGoWithTheKey() throws {
        func fresh(_ first: String) throws -> [HomeList.List] {
            let list = #"{"id":"wd_1","title":"T","updated_at":"1","elements":[{"type":"gauge"},{"type":"list","items":[{"text":"\#(first)","done":false}]}]}"#
            return try XCTUnwrap(HomeList.lists(from: Data(#"{"widgets":[7,\#(list)]}"#.utf8)))
        }
        var kept = HomeList.Kept()
        kept.replace(try fresh("Passport"))
        let on = HomeList.Tick(element: 1, item: 0, text: "Passport", done: true)
        kept.tap(on, list: "wd_1")
        kept.tap(.init(element: 1, item: 0, text: "Passport", done: false), list: "wd_1")
        kept.sent([on], list: "wd_1") // tapped again while the first was on its way
        XCTAssertEqual(kept.unsent["wd_1"]?.map(\.done), [false])
        kept.tap(on, list: "wd_1")
        kept.sent([on], list: "wd_1") // no answer with the lists yet: the tick still shows
        XCTAssertEqual(kept.shown[0].elements[1], .list([.init(text: "Passport", done: true)]))
        let key = try XCTUnwrap(HomeList.Key(id: "wk_" + String(repeating: "A", count: 26), secret: "talos_widget_" + String(repeating: "a", count: 43)))
        let sealed = try XCTUnwrap(key.seal(kept))
        XCTAssertEqual(key.open(sealed), kept)
        XCTAssertNil(HomeList.Key(id: key.id, secret: key.secret.replacingOccurrences(of: "aaa", with: "bbb"))?.open(sealed))
        kept.replace(try fresh("Hat")) // renamed: the tap does not move to other words
        XCTAssertEqual(kept.shown[0].elements[1], .list([.init(text: "Hat", done: false)]))
    }
}
