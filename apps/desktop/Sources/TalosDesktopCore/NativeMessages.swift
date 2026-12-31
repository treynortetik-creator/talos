import Foundation

/// Swift mirror of `packages/protocol/src/native.ts` (shell API v1, DESKTOP-SPEC 5.3). The TypeScript schemas are strict:
/// an unknown type or an unknown field is refused, never ignored. These decoders do the same, and the AppPath and URL
/// rules are at least as strict as the TypeScript ones, because the page is the less trusted side.
/// `Tests/.../NativeFixtureTests` decodes every sample in `packages/protocol/fixtures/native/messages.json`.
public enum WebToNative: Equatable, Sendable {
  public struct Thread: Equatable, Sendable {
    public var id: String
    public var name: String
  }
  public enum PairState: String, Sendable { case waitingPin = "waiting_pin", pinned, failed }

  case ready(signedIn: Bool, features: [String])
  case notify(title: String, body: String, navigate: String, tag: String?)
  case badge(Int)
  case openExternal(URL)
  case haptic(String)
  case threads([Thread])
  case pairStatus(PairState)
  /// The desktop companion's feed (feature `companion/1`, DESKTOP-COMPANION-SPEC 7).
  case companionState(CompanionFeed)
  /// A `companion_state` that failed decoding. The receiver clears the feed: an old frame must not keep standing.
  case companionInvalid
  case companionReply(CompanionReply)
  /// Where the page left room for the terminal, or nil when the terminal screen is not showing, and which session it shows:
  /// "main" or a thread id (`terminal_view`). The id is checked here; whether that thread exists is the receiver's to check.
  case terminalView(TerminalViewRect?, session: String)
  /// The owner pressed Resume (or Start) on a parked thread's panel (`terminal_resume`).
  case terminalResume(threadId: String)
  /// The Terminal screen was left (`terminal_leave`). A `terminal_view` with no rect is only "no terminal to show right now".
  case terminalLeave
  /// Where the page's open modal sheet is (`modal_view`), or nil when none is: the companion keeps off it.
  /// `composer`: the rectangle is the message composer's box, not a sheet (issue 1416): he stays off it but may walk clear of it.
  case modalView(TerminalViewRect?, composer: Bool)
  /// Where the page's buttons, switches, links and fields on screen are (`controls_view`, issue 1581): the companion stands clear of them.
  case controlsView([TerminalViewRect])
  /// The most rectangles `controls_view` carries (`CONTROLS_VIEW_MAX`).
  public static let controlsMax = 400
  /// Choose… next to a thread's folder (`pick_folder`): show the open panel, beginning at `start` when it is given.
  case pickFolder(req: String, start: String?)
  /// A folder was just dropped on the page (`dropped_folder`), which asks which one. It names nothing itself.
  case droppedFolder(req: String)
  /// Where the page left room for a thread's Terminal pane, or nil while the slot is not showing (`shell_pane`). Geometry and a
  /// thread id, nothing else: the message has no field for a folder the shell must use, a command, or text to type.
  case shellPane(threadId: String, rect: TerminalViewRect?)
  /// The owner closed that thread's Terminal pane (`shell_pane_close`): its shells end.
  case shellPaneClose(threadId: String)
  /// The page is about to send a Run for the terminal pane (`run_witness`): this message, in this thread, with this script's hash.
  /// The app keeps it only when the owner's own click in its window was just made (PaneRun.swift); it carries no script, no time and no
  /// way to type: a witness is a claim to be checked, and writes nothing.
  case runWitness(threadId: String, clientMsgId: String, scriptSha256: String)
  /// The page's answer to `capture_drop` (the screenshot hotkey): ok = the image is in a composer as a pending attachment, not
  /// sent; not ok = why (`not_signed_in`, `bad_image`, `no_thread`), and the shell discards the image.
  case captureAck(req: String, ok: Bool, reason: String?)
  /// The page's pairing screen ended without a connection and the owner pressed Start again (`new_pair_code`): this window gets a fresh
  /// code. It carries nothing: no code, no device, no name.
  case newPairCode
  /// The person's answer to the chat's question about the phone (`phone_question`).
  case phoneQuestion(connect: Bool)
  /// The page asks for every page row of the This Mac group (`mac_settings_get`).
  case macSettingsGet
  /// Open the empty Join sheet from the server notice.
  case macJoinSheet
  /// Change one page row (`mac_settings_set`). A native row has no key, so the message does not decode.
  case macSettingsSet(req: String, key: MacSettingKey, value: MacSettingValue)
  /// Where the page left room for a native tab (`mac_settings_open`), nil while the native part must be hidden.
  /// `row`: the native row of that section to scroll to and highlight (search), only with a rect; nil for an id this app does
  /// not know. The page chooses `rect` and `row`, so what shows them must (native.ts, `NativeMacSettingsOpen`): show only at or
  /// above a minimum size with its own tab heading visible, ignore clicks for a short time after it appears, moves or scrolls
  /// to a row, and act only in the signed-in key window. `enter`: the person's Tab reached the place, so the keyboard goes into the part.
  case macSettingsOpen(MacSettingsSection, rect: TerminalViewRect?, look: MacSettingsLook, row: MacSettingsNativeRow? = nil, enter: Bool = false)

  /// Decodes what `WKScriptMessage.body` carries (a JSON object). nil = refuse.
  public static func decode(_ body: Any) -> WebToNative? {
    guard let o = body as? [String: Any], let type = o["type"] as? String else { return nil }
    func only(_ keys: Set<String>) -> Bool { Set(o.keys) == keys.union(["type"]) }
    func allowed(required: Set<String>, optional: Set<String> = []) -> Bool {
      let k = Set(o.keys).subtracting(["type"])
      return required.isSubset(of: k) && k.isSubset(of: required.union(optional))
    }
    switch type {
    case "mac_settings_get":
      return only([]) ? .macSettingsGet : nil
    case "mac_settings_set":
      guard only(["req", "key", "value"]), let req = o["req"] as? String, CompanionReq.isValid(req),
        let key = (o["key"] as? String).flatMap(MacSettingKey.init(rawValue:)), let value = MacSettingValue.decode(o["value"], for: key)
      else { return nil }
      return .macSettingsSet(req: req, key: key, value: value)
    case "mac_settings_open":
      if only(["section", "row", "sheet"]), o["section"] as? String == "setup", o["row"] as? String == "join_server",
        JSONValue.bool(o["sheet"]) == true { return .macJoinSheet }
      guard allowed(required: ["section", "rect", "theme", "text_size"], optional: ["row", "enter"]),
        let section = (o["section"] as? String).flatMap(MacSettingsSection.init(rawValue:)),
        let theme = o["theme"] as? [String: Any], Set(theme.keys) == ["mode", "name"],
        let mode = (theme["mode"] as? String).flatMap(MacSettingsLook.Mode.init(rawValue:)),
        let name = (theme["name"] as? String).flatMap(MacSettingsLook.theme),
        let size = (o["text_size"] as? String).flatMap(MacSettingsLook.TextSize.init(rawValue:))
      else { return nil }
      let look = MacSettingsLook(mode: mode, name: name, textSize: size)
      // A row id this app does not know (a newer page) opens the section with no highlight. A page row is never one to open.
      var row: MacSettingsNativeRow?
      if let raw = o["row"] {
        guard let s = raw as? String, MacSettingsNativeRow.isRowId(s), MacSettingKey(rawValue: s) == nil else { return nil }
        row = MacSettingsNativeRow(rawValue: s)
        if let row, row.section != section { return nil }
      }
      if let e = o["enter"], JSONValue.bool(e) != true { return nil }
      if o["rect"] is NSNull { return o["row"] == nil && o["enter"] == nil ? .macSettingsOpen(section, rect: nil, look: look) : nil }
      guard let r = rect(o["rect"]) else { return nil }
      return .macSettingsOpen(section, rect: r, look: look, row: row, enter: o["enter"] != nil)
    case "ready":
      guard only(["shell_api", "features", "signed_in"]), JSONValue.int(o["shell_api"]) == 1,
        let features = o["features"] as? [Any], features.count <= 32,
        let signedIn = JSONValue.bool(o["signed_in"])
      else { return nil }
      var out: [String] = []
      for f in features {
        guard let s = f as? String, (1...64).contains(s.utf16.count) else { return nil }
        out.append(s)
      }
      return .ready(signedIn: signedIn, features: out)
    case "notify":
      guard allowed(required: ["title", "body", "navigate"], optional: ["tag"]),
        let title = o["title"] as? String, title.utf16.count <= 200,
        let body = o["body"] as? String, body.utf16.count <= 2000,
        let nav = o["navigate"] as? String, AppPath.isValid(nav)
      else { return nil }
      var tag: String?
      if let t = o["tag"] {
        guard let s = t as? String, (1...100).contains(s.utf16.count) else { return nil }
        tag = s
      }
      return .notify(title: title, body: body, navigate: nav, tag: tag)
    case "badge":
      guard only(["count"]), let n = JSONValue.int(o["count"]), (0...99_999).contains(n) else { return nil }
      return .badge(n)
    case "open_external":
      guard only(["url"]), let s = o["url"] as? String, let u = ExternalURL.parse(s) else { return nil }
      return .openExternal(u)
    case "haptic":
      guard only(["kind"]), let k = o["kind"] as? String,
        ["light", "medium", "heavy", "selection", "success", "warning", "error"].contains(k)
      else { return nil }
      return .haptic(k)
    case "threads":
      guard only(["items"]), let items = o["items"] as? [Any], items.count <= 100 else { return nil }
      var out: [Thread] = []
      for i in items {
        guard let d = i as? [String: Any], Set(d.keys) == ["id", "name"], let id = d["id"] as? String,
          ThreadIdRule.isValid(id), let name = d["name"] as? String, (1...80).contains(name.utf16.count)
        else { return nil }
        out.append(Thread(id: id, name: name))
      }
      return .threads(out)
    case "pair_status":
      guard only(["state"]), let s = o["state"] as? String, let st = PairState(rawValue: s) else { return nil }
      return .pairStatus(st)
    case "companion_state":
      // Never nil: a bad frame is not "an unknown message" (the bridge would count it dropped and keep the old feed).
      guard let feed = CompanionFeed.decode(o) else { return .companionInvalid }
      return .companionState(feed)
    case "companion_reply":
      return CompanionReply.decode(o).map(WebToNative.companionReply)
    case "terminal_leave":
      return only([]) ? .terminalLeave : nil
    case "new_pair_code":
      return only([]) ? .newPairCode : nil
    case "phone_question":
      guard only(["connect"]), let connect = JSONValue.bool(o["connect"]) else { return nil }
      return .phoneQuestion(connect: connect)
    case "pick_folder":
      guard allowed(required: ["req"], optional: ["start"]), let req = o["req"] as? String, CompanionReq.isValid(req) else { return nil }
      var start: String?
      if let raw = o["start"] {
        guard let s = raw as? String, FolderPath.isValid(s) else { return nil }
        start = s
      }
      return .pickFolder(req: req, start: start)
    case "dropped_folder":
      guard only(["req"]), let req = o["req"] as? String, CompanionReq.isValid(req) else { return nil }
      return .droppedFolder(req: req)
    case "terminal_resume":
      guard only(["thread_id"]), let t = o["thread_id"] as? String, ThreadIdRule.isValid(t) else { return nil }
      return .terminalResume(threadId: t)
    case "shell_pane":
      guard allowed(required: ["thread_id", "rect"], optional: ["cwd"]), let t = o["thread_id"] as? String, ThreadIdRule.isValid(t)
      else { return nil }
      // `cwd` is the page's idea of the thread's folder. It is checked for shape and then dropped: the shell starts in the
      // folder this Mac's own config names (`ShellPane.folder`), never where the page says.
      if let raw = o["cwd"] { guard let s = raw as? String, FolderPath.isValid(s) else { return nil } }
      if o["rect"] is NSNull { return .shellPane(threadId: t, rect: nil) }
      guard let r = rect(o["rect"]) else { return nil }
      return .shellPane(threadId: t, rect: r)
    case "shell_pane_close":
      guard only(["thread_id"]), let t = o["thread_id"] as? String, ThreadIdRule.isValid(t) else { return nil }
      return .shellPaneClose(threadId: t)
    case "run_witness":
      guard only(["thread_id", "client_msg_id", "script_sha256"]), let t = o["thread_id"] as? String, ThreadIdRule.isValid(t),
        let id = o["client_msg_id"] as? String, PaneRun.isMsgId(id), let sha = o["script_sha256"] as? String, PaneRun.isSha256Hex(sha)
      else { return nil }
      return .runWitness(threadId: t, clientMsgId: id, scriptSha256: sha)
    case "capture_ack":
      guard allowed(required: ["req", "ok"], optional: ["reason"]), let req = o["req"] as? String, CompanionReq.isValid(req),
        let ok = JSONValue.bool(o["ok"])
      else { return nil }
      var reason: String?
      if let raw = o["reason"] {
        guard let s = raw as? String, ["not_signed_in", "bad_image", "no_thread"].contains(s) else { return nil }
        reason = s
      }
      return .captureAck(req: req, ok: ok, reason: reason)
    case "modal_view":
      guard allowed(required: ["rect"], optional: ["composer"]) else { return nil }
      var composer = false
      if let raw = o["composer"] {
        guard let b = raw as? Bool, b else { return nil }  // only ever true
        composer = true
      }
      if o["rect"] is NSNull { return .modalView(nil, composer: false) }
      guard let r = rect(o["rect"]) else { return nil }
      return .modalView(r, composer: composer)
    case "controls_view":
      guard only(["rects"]), let raw = o["rects"] as? [Any], raw.count <= controlsMax else { return nil }
      var out: [TerminalViewRect] = []
      for i in raw {
        guard let r = rect(i) else { return nil }
        out.append(r)
      }
      return .controlsView(out)
    case "terminal_view":
      guard allowed(required: ["rect"], optional: ["session"]) else { return nil }
      // Absent = Main (a page that predates the tabs). Present and not "main" or a thread id = refused, the whole message.
      var session = TerminalSessions.mainId
      if let raw = o["session"] {
        guard let sid = raw as? String, TerminalSessions.isValidSession(sid) else { return nil }
        session = sid
      }
      if o["rect"] is NSNull { return .terminalView(nil, session: session) }
      guard let r = rect(o["rect"]) else { return nil }
      return .terminalView(r, session: session)
    default:
      return nil
    }
  }

  /// A rectangle in page pixels: exactly x, y, width and height, whole numbers from 0 to `TerminalViewRect.max`.
  static func rect(_ raw: Any?) -> TerminalViewRect? {
    guard let r = raw as? [String: Any], Set(r.keys) == ["x", "y", "width", "height"],
      let x = JSONValue.int(r["x"]), let y = JSONValue.int(r["y"]), let w = JSONValue.int(r["width"]),
      let h = JSONValue.int(r["height"]), [x, y, w, h].allSatisfy({ (0...TerminalViewRect.max).contains($0) })
    else { return nil }
    return TerminalViewRect(x: x, y: y, width: w, height: h)
  }
}

/// What the shell sends to the page. `javascript` is the one line the web view evaluates; the payload is a JSON string
/// literal, so no value can break out of it.
public enum NativeToWeb: Equatable, Sendable {
  /// `id`: the message's own id, for one that was written before; the page and the server never take it twice. `draft`: only into the
  /// thread's box, not sent.
  case compose(threadId: String, text: String, id: String? = nil, draft: Bool = false)
  case navigate(path: String)
  case enrollCode(String)
  /// Asks the page for the newest agent reply in one thread, as plain text: after a click on his reply card, and for the first
  /// line of a reply bubble he is about to show.
  case companionReplyRequest(req: String, threadId: String)
  /// Whether he delivers new replies himself (the page holds its jump banner back while true, and toasts what is left when it
  /// goes false), and the held replies he has just shown or posted, which the page forgets.
  case companionReplies(on: Bool, shown: [HeldReply], epoch: Int? = nil)
  /// What macOS says about this app's notification permission (Settings > Notifications shows it).
  case notifyPermission(NotifyPermission)
  /// The Terminal screen's tabs (`terminal_sessions`), pushed when the list changes.
  case terminalSessions([TerminalSessions.Item])
  /// What the shell said to the last Resume/Start press (`terminal_resume_result`).
  case terminalResumeResult(threadId: String, outcome: TerminalSessions.ResumeOutcome)
  /// The shell switched the Terminal screen's tab itself (Ctrl+digit with its terminal holding the keyboard): "main" or a thread id.
  case terminalSelect(session: String)
  /// What the owner chose in the open panel for `pick_folder`: an absolute path, or nil when they cancelled. `why` says it was not the
  /// owner cancelling: the app cannot show the panel now, or the chosen folder's name has a character Talos cannot use.
  case folderPicked(req: String, path: String?, why: FolderPickWhy? = nil)
  /// The name of the folder of the last drop on this window (`folder_dropped`) and the id it was written down under, or nil when there is
  /// none to tell.
  case folderDropped(req: String, name: String?, drop: String?, why: FolderPickWhy? = nil)
  /// What became of a Run for the terminal pane that the app accepted or refused (`run_result`): the page shows it by the message it
  /// sent. `reason` is present exactly when `ok` is false. Carries no text the shell printed.
  case runResult(clientMsgId: String, ok: Bool, reason: RunResultReason?)
  /// The screenshot hotkey's picture (`capture_drop`): the page puts it in a thread's composer as a pending attachment, never
  /// sent, and answers `capture_ack`. nil thread = the one last on screen. Only a page that lists `capture-drop` gets it.
  case captureDrop(req: String, threadId: String?, dataB64: String, width: Int, height: Int)
  /// Every page row of the This Mac group (`mac_settings`). `rev` only grows while the app runs.
  case macSettings(rev: Int, rows: [MacSettingRow])
  /// The answer to one `mac_settings_set` (`mac_settings_result`): no reason = it was done.
  case macSettingsResult(req: String, reason: MacSettingReason?)
  /// Whether the person's own Stop keeps the agent of this Mac off (`mac_agent_now`), and how high "My agent now" wants to be in the page;
  /// nil: not drawn yet. `network`: only for a page that lists `MacSettingsGate.networkFeature`.
  case macAgentNow(stopped: Bool, height: Int?, network: NetworkAsk? = nil, offersAnotherServer: Bool = false, asksAboutPhone: Bool = false)

  public var object: [String: Any] {
    switch self {
    case .macSettings(let rev, let rows): return ["type": "mac_settings", "rev": rev, "rows": rows.map(\.object)]
    case .macSettingsResult(let r, let reason):
      var o: [String: Any] = ["type": "mac_settings_result", "req": r, "ok": reason == nil]
      if let reason { o["reason"] = reason.rawValue }
      return o
    case .macAgentNow(let stopped, let height, let network, let offersAnotherServer, let asksAboutPhone):
      var o: [String: Any] = ["type": "mac_agent_now", "stopped": stopped]
      if let height { o["height"] = height }
      if let network { o["network"] = ["reason": network.reason, "ask": network.ask] }
      if offersAnotherServer { o["offers_another_server"] = true }
      if asksAboutPhone { o["asks_about_phone"] = true }
      return o
    case .compose(let t, let x, let id, let draft):
      var o: [String: Any] = ["type": "compose", "thread_id": t, "text": x]
      if let id { o["client_msg_id"] = id }
      if draft { o["draft"] = true }
      return o
    case .navigate(let p): return ["type": "navigate", "path": p]
    case .enrollCode(let c): return ["type": "enroll_code", "code": c]
    case .companionReplyRequest(let r, let t): return ["type": "companion_reply_request", "req": r, "thread_id": t]
    case .companionReplies(let on, let shown, let epoch):
      var o: [String: Any] = ["type": "companion_replies", "on": on]
      if let epoch { o["epoch"] = epoch }
      if !shown.isEmpty { o["shown"] = shown.map { ["thread_id": $0.thread, "seq": $0.seq] as [String: Any] } }
      return o
    case .notifyPermission(let p): return ["type": "notify_permission", "state": p.rawValue]
    case .terminalSessions(let items): return ["type": "terminal_sessions", "items": items.map(\.object)]
    case .terminalResumeResult(let t, let o): return ["type": "terminal_resume_result", "thread_id": t, "outcome": o.rawValue]
    case .terminalSelect(let s): return ["type": "terminal_select", "session": s]
    case .folderPicked(let r, let p, let why):
      var o: [String: Any] = ["type": "folder_picked", "req": r, "path": p.map { $0 as Any } ?? NSNull()]
      if let why { o["why"] = why.rawValue }
      return o
    case .folderDropped(let r, let name, let drop, let why):
      var o: [String: Any] = ["type": "folder_dropped", "req": r, "name": name.map { $0 as Any } ?? NSNull()]
      if let drop { o["drop"] = drop }
      if let why { o["why"] = why.rawValue }
      return o
    case .runResult(let id, let ok, let reason):
      var o: [String: Any] = ["type": "run_result", "client_msg_id": id, "ok": ok]
      if let reason { o["reason"] = reason.rawValue }
      return o
    case .captureDrop(let r, let t, let d, let w, let h):
      return [
        "type": "capture_drop", "req": r, "thread_id": t.map { $0 as Any } ?? NSNull(), "mime": "image/png", "data_b64": d,
        "width": w, "height": h, "mode": "region",
      ]
    }
  }

  /// Builds the message only when it passes the page's own rules (thread id, 1..32000 chars, AppPath, a setup code).
  public static func validated(_ m: NativeToWeb) -> NativeToWeb? {
    switch m {
    case .macSettings(let rev, let rows): return rev >= 0 && MacSettingRow.areValid(rows) ? m : nil
    case .macSettingsResult(let r, _): return CompanionReq.isValid(r) ? m : nil
    case .macAgentNow(_, let height, let network, _, _):
      let fits = network.map { (1...200).contains($0.reason.utf16.count) && (1...500).contains($0.ask.utf16.count) } ?? true
      return fits && height.map(MacSettingsPlace.agentNowHeights.contains) ?? true ? m : nil
    case .compose(let t, let x, let id, _):
      return ThreadIdRule.isValid(t) && (id.map(PaneRun.isMsgId) ?? true) && (1...32_000).contains(x.utf16.count) ? m : nil
    case .navigate(let p): return AppPath.isValid(p) ? m : nil
    case .enrollCode(let c): return EnrollCode.normalize(c) != nil ? m : nil
    case .companionReplyRequest(let r, let t): return CompanionReq.isValid(r) && ThreadIdRule.isValid(t) ? m : nil
    case .companionReplies(_, let shown, let epoch):
      return (epoch ?? 0) >= 0 && shown.count <= CompanionFeed.maxRows && shown.allSatisfy { ThreadIdRule.isValid($0.thread) && $0.seq >= 0 } ? m : nil
    case .notifyPermission: return m
    case .terminalSessions(let items):
      return items.count <= TerminalSessions.itemsMax && items.allSatisfy(\.isValid) ? m : nil
    case .terminalResumeResult(let t, _): return ThreadIdRule.isValid(t) ? m : nil
    case .terminalSelect(let s): return TerminalSessions.isValidSession(s) ? m : nil
    case .folderPicked(let r, let p, let why):
      return CompanionReq.isValid(r) && (p.map(FolderPath.isValid) ?? true) && !(p != nil && why != nil) ? m : nil
    case .folderDropped(let r, let name, let drop, let why):
      return CompanionReq.isValid(r) && name != "" && (name == nil) == (drop == nil) && !(name != nil && why != nil) ? m : nil
    case .runResult(let id, let ok, let reason): return PaneRun.isMsgId(id) && ok == (reason == nil) ? m : nil
    case .captureDrop(let r, let t, let d, let w, let h):
      let edge = 1...CaptureImage.maxEdge
      return CompanionReq.isValid(r) && (t.map(ThreadIdRule.isValid) ?? true) && !d.isEmpty
        && d.utf8.count <= (CaptureImage.maxBytes + 2) / 3 * 4 && edge.contains(w) && edge.contains(h) ? m : nil
    }
  }

  public func jsonString() -> String? {
    guard let d = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return nil }
    return String(data: d, encoding: .utf8)
  }

  /// `window.talosNative && window.talosNative.receive(<json string literal>)`
  public func javascript() -> String? {
    guard let lit = stringLiteral() else { return nil }
    return "window.talosNative && window.talosNative.receive(\(lit))"
  }

  /// The body of a script that asks the page and gives back its answer, for a caller that waits for it. A newer page has
  /// `receiveAck`, which answers with a promise that settles when the work is done; an older page has only `receive`, a plain
  /// boolean. The body ends in `return`, so it runs as an async function body (`callAsyncJavaScript`), which waits for a promise.
  public func acknowledgedJavascript() -> String? {
    guard let lit = stringLiteral() else { return nil }
    return "var raw = \(lit); var t = window.talosNative; return t ? (t.receiveAck ? t.receiveAck(raw) : t.receive(raw)) : undefined"
  }

  /// The validated message as one JavaScript string literal.
  private func stringLiteral() -> String? {
    guard let m = NativeToWeb.validated(self), let json = m.jsonString(),
      let lit = try? JSONSerialization.data(withJSONObject: json, options: [.fragmentsAllowed])
    else { return nil }
    return String(data: lit, encoding: .utf8)
  }
}

/// Why a Run for the terminal pane did not run, as `run_result` says it (`RUN_RESULT_REASONS`, packages/protocol/src/native.ts).
public enum RunResultReason: String, Equatable, Sendable {
  case noWitness = "no_witness"
  case expired
  case notStarted = "not_started"
  case paneBusy = "pane_busy"
  case badScript = "bad_script"
  case appClosed = "app_closed"

  /// The reason the page is told for what the app answered: the answer's own code. A refusal with a code the page has no word for is
  /// told as `not_started` (the Run did not go in), never as ok.
  public static func forAnswer(_ a: PaneRunAnswer) -> RunResultReason? {
    if a.ok { return nil }
    return RunResultReason(rawValue: a.code) ?? .notStarted
  }
}

/// The notification permission as the page words it (`notify_permission`, packages/protocol/src/native.ts).
public enum NotifyPermission: String, Equatable, Sendable {
  case granted
  case denied
  case notAsked = "not_asked"

  /// From `UNAuthorizationStatus.rawValue`: 0 notDetermined, 1 denied, 2 authorized, 3 provisional, 4 ephemeral. These are
  /// exactly the statuses `Notifier.show` posts for (2, 3, 4). A status this build does not know posts nothing, so it
  /// reads as denied.
  public init(authorizationStatusRaw raw: Int) {
    switch raw {
    case 0: self = .notAsked
    case 2, 3, 4: self = .granted
    default: self = .denied
    }
  }
}

/// Where the bridge writes its log: `$TALOS_APP_HOME/bridge.log`, with the same home the rest of the app resolves (the
/// desktop.json `env`, then the process environment, then `~/.config/talos/app`).
public enum BridgeLog {
  public static func path(configEnv: [String: String], processEnv: [String: String], home: String) -> String {
    func nonEmpty(_ v: String?) -> String? { v.flatMap { $0.isEmpty ? nil : $0 } }
    let appHome = nonEmpty(configEnv["TALOS_APP_HOME"]) ?? nonEmpty(processEnv["TALOS_APP_HOME"]) ?? home + "/.config/talos/app"
    return PathUtil.expandTilde(appHome, home: home) + "/bridge.log"
  }
}

enum JSONValue {
  /// An integer from JSON (never a boolean, never 2.5).
  static func int(_ v: Any?) -> Int? {
    guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
    let d = n.doubleValue
    guard d == d.rounded(), abs(d) < 9_007_199_254_740_992 else { return nil }
    return n.intValue
  }
  static func bool(_ v: Any?) -> Bool? {
    guard let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
    return n.boolValue
  }
}

public enum ThreadIdRule {
  /// `^[a-z][a-z0-9_]{0,31}$`, and not "all".
  public static func isValid(_ s: String) -> Bool {
    guard s != "all", let f = s.unicodeScalars.first, (1...32).contains(s.unicodeScalars.count) else { return false }
    guard ("a"..."z").contains(Character(f)) else { return false }
    return s.unicodeScalars.allSatisfy { ("a"..."z").contains(Character($0)) || ("0"..."9").contains(Character($0)) || $0 == "_" }
  }
}

/// An in-app path: one leading "/", URL-safe characters only, no dot segments, and never into the media or API spaces
/// (percent-escapes are decoded, repeatedly, before the rule is applied).
public enum AppPath {
  static let safe = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~!$&'()*+,;=:@%/?#-")
  static let blocked = ["media", "api", "bridge", "hook", "ws"]

  public static func isValid(_ p: String) -> Bool {
    guard p.utf16.count <= 512, p.hasPrefix("/"), !p.hasPrefix("//"), p.allSatisfy({ safe.contains($0) }) else {
      return false
    }
    var path = String(p.prefix { $0 != "?" && $0 != "#" })
    for _ in 0..<4 {
      guard let next = path.removingPercentEncoding else { return false }
      if next == path { break }
      path = next
    }
    guard !path.hasPrefix("//"), !path.contains("\\"),
      !path.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f })
    else { return false }
    let segments = path.split(separator: "/", omittingEmptySubsequences: false).dropFirst()
    if segments.contains(where: { $0 == "." || $0 == ".." }) { return false }
    let first = segments.first.map { String($0).lowercased() } ?? ""
    return !blocked.contains(first)
  }
}

/// Why `folder_picked` carries no path although the owner did not cancel (`packages/protocol/src/native.ts`).
public enum FolderPickWhy: String, Equatable, Sendable {
  case notNow = "not_now"
  case badName = "bad_name"
  /// A dropped folder on another computer or a network disk (`folder_dropped` only).
  case notLocal = "not_local"
}

/// An absolute folder path the page and the shell exchange for the folder picker: one leading "/", at most 512 characters, no
/// control characters (`packages/protocol/src/native.ts` PickPath). Whether the folder may be used is the Mac bridge's to say.
public enum FolderPath {
  public static func isValid(_ s: String) -> Bool {
    s.hasPrefix("/") && s.utf16.count <= 512 && !s.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f })
  }
}

/// A folder dropped on the Talos window.
public enum DroppedFolder {
  /// Its number on the disk (the inode), or nil when the path is no folder; a link is none.
  public static func fileId(_ path: String) -> String? {
    var st = stat()
    guard lstat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR else { return nil }
    return String(st.st_ino)
  }

  /// On one of this Mac's own disks. A network disk can hang while it is read, so a folder there is not taken; nor is one whose disk is not known.
  public static func isLocal(_ path: String) -> Bool {
    (try? URL(fileURLWithPath: path).resourceValues(forKeys: [.volumeIsLocalKey]))?.volumeIsLocal == true
  }

  /// A random id for one drop.
  public static func newDrop() -> String { UUID().uuidString.replacingOccurrences(of: "-", with: "") }

  /// The bridge's question about a dropped folder, which only this app may read (folder-drop.ts askApp). nil: not a question. `input` is what this
  /// app's child gets, or nil for a drop this app does not remember: the question names a drop, and where it is comes from `known` only.
  public static func question(_ data: Data, known: [String: (path: String, fileId: String)]) -> (id: String, input: Data?, untilMs: Double)? {
    guard var o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let id = o["id"] as? String,
      id.range(of: "^[0-9A-HJKMNP-TV-Z]{26}$", options: .regularExpression) != nil,  // it names the file of the answer
      let drop = o["drop"] as? String, let until = o["until_ms"] as? Double
    else { return nil }
    guard let k = known[drop] else { return (id, nil, until) }
    o["path"] = k.path
    o["file_id"] = k.fileId
    return (id, try? JSONSerialization.data(withJSONObject: o), until)
  }

  /// The answer this app writes itself when its child could not: `why` is `unknown_drop`, `slow` or nil. The bridge says the rest.
  public static func refuse(home: String, id: String, why: String?) {
    var o: [String: Any] = ["v": 1, "id": id, "ok": false]
    if let why { o["why"] = why }
    guard let d = try? JSONSerialization.data(withJSONObject: o) else { return }
    try? AtomicFile.write(d, to: home + "/folder-drops/\(id).json", mode: 0o600)
  }
}

/// The open panel for a thread's folder: folders only, one of them, nothing created. The page cannot change any of this; it
/// only says where to begin (`pick_folder.start`).
public struct FolderPanelSpec: Equatable, Sendable {
  public let canChooseFiles = false
  public let canChooseDirectories = true
  public let canCreateDirectories = false
  public let allowsMultipleSelection = false
  /// Where the panel opens: `start` when the page gave one, else home.
  public let directory: String

  public static func make(start: String?, home: String) -> FolderPanelSpec { FolderPanelSpec(directory: start ?? home) }
}

public enum ExternalURL {
  /// http(s) or mailto only, at most 2048 characters. Anything else is nil.
  public static func parse(_ s: String) -> URL? {
    let lower = s.lowercased()
    guard s.utf16.count <= 2048, lower.hasPrefix("http://") || lower.hasPrefix("https://") || lower.hasPrefix("mailto:"),
      let u = URL(string: s), let scheme = u.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme)
    else { return nil }
    if scheme != "mailto" && (u.host ?? "").isEmpty { return nil }
    return u
  }
}

/// Crockford base32, 26 characters (`packages/protocol/src/enroll.ts normalizeEnrollCode`).
public enum EnrollCode {
  static let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

  public static func normalize(_ input: String) -> String? {
    var c = input.uppercased().filter { !$0.isWhitespace && $0 != "-" }
    c = c.replacingOccurrences(of: "I", with: "1").replacingOccurrences(of: "L", with: "1")
      .replacingOccurrences(of: "O", with: "0")
    guard c.count == 26, c.allSatisfy({ alphabet.contains($0) }), let first = alphabet.firstIndex(of: c.first!),
      first <= 7
    else { return nil }
    return c
  }
}
