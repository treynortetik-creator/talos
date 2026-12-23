import XCTest

/// Drives the real iPhone shell on a simulator, against the composer fixture page (apps/mobile/ui-test, started by
/// apps/mobile/scripts/ui-test.sh). The system pickers are the real ones: PHPicker and the document picker, both reached through the
/// shell's TalosPicker plugin. The library is seeded with two PNGs (talos-ui-red, talos-ui-blue) and "On My iPhone" with
/// talos-ui-note.txt by the script; the test fails with a clear message if the seed is missing.
final class PickerUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = false
        app = XCUIApplication()
        // The unsigned build cannot read the Keychain group; an empty in-memory relay list lets the fixture's build-time URL load.
        app.launchArguments += ["-TalosDebugMemoryRelays", "1"]
        app.launch()
        XCTAssertTrue(plus.waitForExistence(timeout: 30), "the fixture composer did not load: is ui-test.sh's server up?\n\(app.debugDescription)")
    }

    // MARK: lookups (the page's elements surface as "Other" in the web view, so match on the accessibility label)

    private func any(_ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: label).firstMatch
    }

    private var plus: XCUIElement { any("Attach") }
    private var box: XCUIElement { app.textViews["Message"].firstMatch }
    private var attachmentCount: XCUIElement { app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Attachments: '")).firstMatch }

    private func waitForAttachments(_ n: Int) {
        let done = NSPredicate(format: "label == %@", "Attachments: \(n)")
        let result = XCTWaiter().wait(for: [expectation(for: done, evaluatedWith: attachmentCount)], timeout: 20)
        XCTAssertEqual(result, .completed, "expected \(n) attachment(s), the page says '\(attachmentCount.label)'\n\(app.debugDescription)")
    }

    private func openMenu() {
        plus.tap()
        XCTAssertTrue(any("Photo library").waitForExistence(timeout: 5), "the + menu did not open")
    }

    private func tapWhenReady(_ element: XCUIElement, _ what: String, timeout: TimeInterval = 20) {
        XCTAssertTrue(element.waitForExistence(timeout: timeout), "\(what) did not appear\n\(app.debugDescription)")
        element.tap()
    }

    // MARK: 1. the + menu

    // MARK: 2. photos

    func testPhotosPicksTwoImagesAndBothReachTheComposer() {
        openMenu()
        any("Photo library").tap()
        let cells = app.images.matching(identifier: "PXGGridLayout-Info")
        XCTAssertTrue(cells.firstMatch.waitForExistence(timeout: 20), "the photo picker showed no photos (is the simulator library seeded?)\n\(app.debugDescription)")
        // Newest first: the two PNGs the script added last.
        cells.element(boundBy: 0).tap()
        cells.element(boundBy: 1).tap()
        tapWhenReady(app.buttons.matching(NSPredicate(format: "label IN {'Add','Done'}")).firstMatch, "the picker's Add button")
        waitForAttachments(2)
        let items = app.staticTexts.matching(NSPredicate(format: "label CONTAINS ' | image/'"))
        XCTAssertEqual(items.count, 2, "each attachment should be listed with an image mime type")
        XCTAssertNotEqual(items.element(boundBy: 0).label, items.element(boundBy: 1).label, "the two attachments should be different files")
        // Done: the system picker is gone and the composer is usable.
        XCTAssertFalse(app.images["PXGGridLayout-Info"].exists)
    }

    // MARK: 3. files

    func testFilesOpensTheDocumentPickerWithoutPhotosAndReturnsTheSeededFile() {
        openMenu()
        any("Files").tap()
        tapWhenReady(app.buttons["Browse"], "the document picker's Browse tab")
        // The document picker is not the photo picker: no Photos source and no photo grid.
        XCTAssertFalse(app.images["PXGGridLayout-Info"].exists, "the photo picker opened instead of the document picker")
        XCTAssertFalse(app.staticTexts["Photos"].exists, "the document picker offers Photos")
        tapWhenReady(app.staticTexts["On My iPhone"].firstMatch, "'On My iPhone'")
        tapWhenReady(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'talos-ui-note'")).firstMatch,
                     "the seeded file talos-ui-note.txt (is 'On My iPhone' seeded?)")
        if app.buttons["Open"].waitForExistence(timeout: 3) { app.buttons["Open"].tap() }
        waitForAttachments(1)
        let item = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'talos-ui-note.txt | text/plain | 19 bytes'")).firstMatch
        XCTAssertTrue(item.exists, "the file should arrive with its name, type and size\n\(app.debugDescription)")
    }

    // MARK: 4. dismissing leaves the composer usable

    // MARK: 5. camera

}
