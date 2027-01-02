import Foundation

/// The script that keeps an agent's click or key off the buttons that answer a card or a prompt, inside Talos's own web page. The
/// Talos window injects it at document start into the top frame, in a content world of its own (page scripts cannot see or call it).
///
/// What it does: the window tells it, before it delivers a mouse or key event to the page, who sent the event (`__talosGuardStamp(origin,
/// type, token, keyCode)`, see `SyntheticInput`). A click, an Enter or Space, a pointer or mouse press or a form submit that lands
/// on anything inside `[data-talos-protected]` (the one attribute, the one selector `PROTECTED` below: mark more elements and they
/// are covered) is cancelled, in the capture phase on `window` ahead of every handler of the page, unless the newest stamp is a
/// fresh human one that goes with THIS event:
/// - a pointer click (`detail` above 0) needs a human mouse release, a press needs a press, a release a release;
/// - a click made by the keyboard (`detail` 0) needs a human key press or release whose Enter or Space the page has just seen as a
///   key event of its own; a click with no such key event before it (an Accessibility press) is refused, whatever stamps are fresh;
/// - an Enter or Space key event needs a human key stamp of its own phase and key code. A Space whose target is a text box
///   (`TEXT_BOX`: a textarea or an `<input type="text">`) always passes: there it only types a space and never presses a button.
/// A human stamp is spent by the click it allowed, and a key stamp ends with the key event's own turn of the event loop, so an
/// event that comes later never rides it. After each event of a request the window asks the script to answer its token
/// (`__talosGuardAck`): the app is told "handled" after every drop of that token was reported, never before.
///
/// It also says which row of one Settings a person pressed (`[data-talos-setting="<key>"]`, the rows with `press` in
/// packages/protocol/src/mac-settings-rows.ts). The mark proves nothing: the page may put it anywhere. What counts is a trusted click that
/// ends a person's own press that BEGAN on the same marked element: a mouse press and its release, or an Enter or Space key press. A click
/// the page makes (`click()`, a tied or wrapping label, an Enter or Space it sends itself) has no such beginning, also when it comes in the
/// middle of a person's press somewhere else. Nor has a click with no event behind it (VoiceOver, another Accessibility press), or one from
/// another program: those are no press. A trusted click of that kind on a marked row is told as `asked`, and the Mac may then ask in a box of
/// its own (`MacAskPanel`). Nothing is cancelled here. The window hears "aimed" as soon as a person's
/// release or key reaches a marked row or Copy file button, before any handler of the page, so that press never vouches for a Run (`SettingsPress`).
///
/// The text between the `begin` and `end` markers is what the window injects, and what apps/web/test/protected-input.test.tsx runs.
public enum ProtectedInputScript {
  /// Name of the content world and of the script message handler.
  public static let worldName = "talos-input-guard"
  public static let handlerName = "talosGuard"

  // begin-script
  public static let source = #"""
    (() => {
      if (window.__talosGuardStamp) return;
      const REQUIRE_TRUSTED = true;
      const FRESH_MS = 700;
      const PROTECTED = '[data-talos-protected]';
      const SETTING = '[data-talos-setting]';
      const COPY = 'button[data-talos-copy][data-talos-protected]';
      // Only this isolated world has the handler. Snapshot the requested file when the press begins.
      const copyRequest = (row) => row && row.matches(COPY) ? JSON.stringify({
        id: row.getAttribute('data-talos-copy'), name: row.getAttribute('data-name'), text: row.getAttribute('data-text')
      }) : null;
      const copyFile = async (row, snapshot) => {
        let ok = false;
        try {
          const file = JSON.parse(snapshot);
          const handlers = window.webkit.messageHandlers;
          // The Mac returns the request id only after recording the press in this window.
          const request = await handlers.talosGuard.postMessage({ copy: file.id });
          if (typeof request === 'string') ok = await handlers.talosCopy.postMessage({ ...file, request });
        } catch (_) {}
        row.dispatchEvent(new Event(ok ? 'talos-copied' : 'talos-copy-failed'));
      };
      // The Mac answers true once the job was started, paused or resumed.
      const pressJob = async (row, setting) => {
        row.dispatchEvent(new Event('talos-job-taken'));
        let ok = false;
        try { ok = (await window.webkit.messageHandlers.talosGuard.postMessage({ setting })) === true; } catch (_) {}
        row.dispatchEvent(new Event(ok ? 'talos-job-done' : 'talos-job-failed'));
      };
      const TEXT_BOX = 'textarea, input[type="text"], input:not([type])';
      const DOWN = ['leftMouseDown', 'rightMouseDown', 'otherMouseDown'];
      const UP = ['leftMouseUp', 'rightMouseUp', 'otherMouseUp'];
      const KEY_NAME = { 36: 'Enter', 76: 'Enter', 49: ' ' };
      let stamp = null;
      const tell = (m) => {
        try { window.webkit.messageHandlers.talosGuard.postMessage(m); } catch (_) {}
      };
      const keyName = (e) => (e.key === 'Spacebar' ? ' ' : e.key);
      const fresh = () => stamp !== null && performance.now() - stamp.at <= FRESH_MS;
      const human = () => (fresh() && stamp.origin === 'human' ? stamp : null);
      // Let WebKit recognize the drag, then offer the file to Finder instead of the link or selected text.
      let drag = null;
      window.addEventListener('mousedown', (e) => {
        drag = null;
        const row = e.target.closest?.('[data-talos-drag]');
        if (row && (!REQUIRE_TRUSTED || e.isTrusted) && human()?.type === 'leftMouseDown') {
          drag = { row, id: row.dataset.talosDrag, name: row.dataset.name };
        }
      }, true);
      window.addEventListener('mouseup', () => { drag = null; }, true);
      window.addEventListener('dragstart', (e) => {
        const file = drag;
        drag = null;
        if (!e.target.matches?.('[data-talos-drag]')) return;
        e.preventDefault();
        if ((REQUIRE_TRUSTED && !e.isTrusted) || file?.row !== e.target ||
            file.id !== e.target.dataset.talosDrag || file.name !== e.target.dataset.name) return;
        window.webkit.messageHandlers.talosCopy.postMessage({ drag: true, id: file.id, name: file.name });
      }, true);
      const isKeyStamp = (s) => s.type === 'keyDown' || s.type === 'keyUp';
      const allowed = (e) => {
        if (REQUIRE_TRUSTED && !e.isTrusted) return false;
        const s = human();
        if (!s) return false;
        switch (e.type) {
          case 'mousedown': case 'pointerdown': return DOWN.includes(s.type);
          case 'mouseup': case 'pointerup': return UP.includes(s.type);
          case 'click': case 'auxclick': case 'dblclick':
            return e.detail > 0 ? UP.includes(s.type) : isKeyStamp(s) && s.keySeen;
          case 'submit': return UP.includes(s.type) || (isKeyStamp(s) && s.keySeen);
          case 'keydown': case 'keypress': return s.type === 'keyDown' && KEY_NAME[s.keyCode] === keyName(e);
          case 'keyup': return s.type === 'keyUp' && KEY_NAME[s.keyCode] === keyName(e);
        }
        return false;
      };
      let began = null, down = null;
      const settingPress = (e) => {
        const row = e.target && e.target.closest ? e.target.closest(SETTING + ',' + COPY) : null;
        const s = REQUIRE_TRUSTED && !e.isTrusted ? null : human();
        const key = e.type === 'keydown' && (keyName(e) === 'Enter' || keyName(e) === ' ');
        if (e.type === 'mousedown' || key) down = !REQUIRE_TRUSTED || e.isTrusted ? row : null;
        if (e.type === 'pointerdown' || e.type === 'mousedown') {
          began = row && s && s.type === 'leftMouseDown' ? { row, by: 'mouse', copy: copyRequest(row) } : null;
        } else if (key && !e.repeat) {
          began = row && s && s.type === 'keyDown' && KEY_NAME[s.keyCode] === keyName(e) ? { row, by: 'key', copy: copyRequest(row) } : null;
        } else if (e.type === 'click') {
          const by = s && s.type === 'leftMouseUp' && e.detail > 0 ? 'mouse' : s && isKeyStamp(s) && s.keySeen && e.detail === 0 ? 'key' : '';
          const b = began;
          if (b && b.row === row && b.by === by) {
            began = null;
            if (b.copy) {
              if (b.copy === copyRequest(row)) void copyFile(row, b.copy);
            } else if (!copyRequest(row)) {
              const setting = String(row.getAttribute('data-talos-setting'));
              if (setting.startsWith('schedule_job:')) void pressJob(row, setting);
              else tell({ setting });
            }
          } else if (row && row === down && (!REQUIRE_TRUSTED || e.isTrusted) && !(fresh() && stamp.token) && !copyRequest(row)) {
            // a trusted click that is no press by the rule above, and none of Talos's own screen tool: the Mac may ask in a box of its own.
            // It began on the row too: WebKit also trusts the click it passes from a label the page clicked to its box, and that one has no begin
            tell({ asked: String(row.getAttribute('data-talos-setting')) });
          }
          down = null;
        }
        if (row && s && (key || e.type === 'pointerup' || e.type === 'mouseup')) tell({ aimed: true });
      };
      const guard = (e) => {
        const inside = e.target && e.target.closest ? e.target.closest(PROTECTED) : null;
        if (!inside) return;
        if (allowed(e)) {
          if (e.type === 'click' || e.type === 'auxclick' || e.type === 'dblclick' || e.type === 'submit') stamp = null;
          return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        tell({ dropped: e.type, token: stamp ? stamp.token : 0 });
      };
      const guardKey = (e) => {
        const name = keyName(e);
        if (name !== 'Enter' && name !== ' ') return;
        const s = human();
        const mine = s && (!REQUIRE_TRUSTED || e.isTrusted) && KEY_NAME[s.keyCode] === name;
        if (mine) {
          s.keySeen = true;
          setTimeout(() => { if (stamp === s) stamp = null; }, 0);
        }
        if (name === ' ' && e.target && e.target.matches && e.target.matches(TEXT_BOX)) return;
        guard(e);
      };
      for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'keydown', 'click'])
        window.addEventListener(t, settingPress, true);
      for (const t of ['click', 'auxclick', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'submit'])
        window.addEventListener(t, guard, true);
      for (const t of ['keydown', 'keyup', 'keypress']) window.addEventListener(t, guardKey, true);
      Object.defineProperty(window, '__talosGuardStamp', {
        value: (origin, type, token, keyCode) => {
          stamp = {
            origin: origin === 'human' ? 'human' : 'synthetic', type: String(type), token: Number(token) || 0,
            keyCode: Number(keyCode) || 0, at: performance.now(), keySeen: false,
          };
        },
        enumerable: false,
      });
      Object.defineProperty(window, '__talosGuardAck', {
        value: (token) => tell({ ack: Number(token) || 0 }),
        enumerable: false,
      });
    })();
    """#
  // end-script
}
