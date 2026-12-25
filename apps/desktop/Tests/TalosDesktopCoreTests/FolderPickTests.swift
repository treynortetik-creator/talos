import Foundation
import Testing
@testable import TalosDesktopCore

/// `pick_folder` / `folder_picked`: the Talos window's own open panel for a thread's folder. The page is the less trusted side;
/// the panel is always the same (folders only, nothing created) and what it returns is only an absolute path for the page to
/// save through the usual checked patch.
@Suite("Folder pick messages")
struct FolderPickTests {

  @Test func anythingElseIsRefusedNotIgnored() {
    #expect(WebToNative.decode(["type": "pick_folder"]) == nil)
    #expect(WebToNative.decode(["type": "pick_folder", "req": ""]) == nil)
    #expect(WebToNative.decode(["type": "pick_folder", "req": "has space"]) == nil)
    #expect(WebToNative.decode(["type": "pick_folder", "req": "r12", "start": "Projects"]) == nil)
    #expect(WebToNative.decode(["type": "pick_folder", "req": "r12", "start": "/a\u{0}b"]) == nil)
    #expect(WebToNative.decode(["type": "pick_folder", "req": "r12", "files": true]) == nil)
    #expect(WebToNative.decode(["type": "pick_folder", "req": "r12", "canChooseFiles": true]) == nil)
  }

  @Test func theAnswerCarriesTheRequestAndAnAbsolutePathOrNull() {
    let ok = NativeToWeb.folderPicked(req: "r12", path: "/Users/alex/Projects")
    #expect(ok.object["type"] as? String == "folder_picked")
    #expect(ok.object["req"] as? String == "r12")
    #expect(ok.object["path"] as? String == "/Users/alex/Projects")
    #expect(ok.javascript() != nil)
    let cancelled = NativeToWeb.folderPicked(req: "r12", path: nil)
    #expect(cancelled.object["path"] is NSNull)
    #expect(cancelled.javascript() != nil)
  }

  @Test func theBridgesQuestionGetsAPathOnlyForADropThisAppMade() {
    let known = ["d1": (path: "/home/alex/Recipes", fileId: "7")]
    let id = "01JBZZZZZZZZZZZZZZZZZZZZZZ"
    let ask = { (drop: String, id: String) in
      DroppedFolder.question(Data(#"{"id":"\#(id)","drop":"\#(drop)","until_ms":1,"path":"/etc"}"#.utf8), known: known)
    }
    #expect(ask("d1", "../config") == nil, "the id names the answer's file")
    #expect(ask("d2", id) != nil)
    #expect(ask("d2", id)?.input == nil)
    let got = ask("d1", id)?.input.flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }
    #expect(got?["path"] as? String == "/home/alex/Recipes")
  }
}
