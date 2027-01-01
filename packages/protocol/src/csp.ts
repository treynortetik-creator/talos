// The Content-Security-Policy every app page is served with: the relay sets it on responses and the web service worker sets it on the
// shell it answers from the precache. Pure, so both (and the web specs) build the identical string.

import { utf8 } from './encoding.ts'
import { isHandsfreePath } from './frames-handsfree.ts'
import { sha256 } from './hash.ts'

// Only Vite's map of local assets. Its inline bytes can differ from importmap.json after CSS-only chunks are removed.
const IMPORT_MAP =
  /<script type="importmap">(\{"imports":\{(?:"\/assets\/[\w.-]+":"\/assets\/[\w.-]+",?)+\}\})<\/script>/

/** Where the hands-free page opens its call. No other page may reach it. */
const TALK_ORIGIN = 'https://api.openai.com'

/** `path`: the page's address. Only the hands-free page may use the microphone. */
export const appPermissions = (path: string): string =>
  `microphone=(${isHandsfreePath(path) ? 'self' : ''}), camera=(), geolocation=(), payment=()`

/** `path`: the page's address; only the hands-free page may also reach OpenAI. */
export function appCsp(origin: string, shell?: string, path = '/'): string {
  const u = new URL(origin)
  const ws = `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}`
  const map = shell?.match(IMPORT_MAP)?.[1]
  const hash = map ? ` 'sha256-${btoa(String.fromCharCode(...sha256(utf8(map))))}'` : ''
  return [
    "default-src 'none'",
    `script-src 'self'${hash}`,
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob:",
    "font-src 'self'",
    `connect-src 'self' ${ws}${isHandsfreePath(path) ? ` ${TALK_ORIGIN}` : ''}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    "frame-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ')
}

/**
 * The policy agent-made HTML is served with (an attachment page, /media/:id/page, and an org page's frame, /p/:id/frame): a
 * sandboxed, opaque origin that runs only its own inline script and style, shows only `data:`/`blob:` images, media and fonts,
 * and has no `connect-src`, so no fetch, XHR or WebSocket; no forms, popups, downloads or top navigation (the sandbox allows
 * none of them). The page can read nothing but its own bytes.
 */
export const PAGE_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:"

/**
 * The strictest page policy: sandboxed, nothing loads and no script runs. /media/:id/page serves an MCP app page whose stored
 * policy no longer opens or parses under it, never under PAGE_CSP (R1-4).
 */
export const LOCKED_PAGE_CSP = "sandbox; default-src 'none'"

/** The `sandbox` attribute of the frame that shows such a page: script only, never `allow-same-origin` (the web lint refuses it). */
export const PAGE_SANDBOX_ATTR = 'allow-scripts'

/** The message a framed agent page posts to its parent when the owner follows a link out of it. */
export const OPEN_LINK_MESSAGE = 'talos.open-link'

/**
 * The one small script the relay puts at the start of agent HTML it serves under PAGE_CSP (an attachment page, an org page's
 * frame; never under LOCKED_PAGE_CSP, never an MCP app page). Inside a frame, a click on a link to http(s) or mailto, whatever
 * its `target` (_blank, _self, _top or a name), is turned into a message to the parent, which opens it outside the frame; a
 * `#fragment` link stays on the page. `window.open` is replaced the same way (it returns null: the sandbox allows no popups).
 * The parent decides, and only acts inside the owner's own gesture, so a page cannot open tabs by itself. At the top level
 * (a tab of its own) it does nothing and links work as usual. Plain ES5, no quotes that would end an HTML script element.
 */
export const FRAME_LINK_SCRIPT = `(function(){
var T='${OPEN_LINK_MESSAGE}';
function framed(){try{return window.parent!==window}catch(e){return false}}
function resolve(raw){try{var u=new URL(String(raw),document.baseURI);return /^(https?|mailto):$/.test(u.protocol)?u.href:null}catch(e){return null}}
function send(href){try{window.parent.postMessage({type:T,href:href},'*')}catch(e){}}
document.addEventListener('click',function(e){
var t=e.target,a=t&&t.closest?t.closest('a[href]'):null;
if(!a||!framed())return;
var raw=a.getAttribute('href');
if(location.href.indexOf('about:srcdoc')===0){
if(raw.trim().toLowerCase().indexOf('javascript:')===0)return;
e.preventDefault();
if(!e.isTrusted)return;
if(raw.charAt(0)==='#'){
var id=raw.slice(1);
try{id=decodeURIComponent(id)}catch(x){}
var target=document.getElementById(id)||document.getElementsByName(id)[0];
if(target)target.scrollIntoView();
else if(!id||id.toLowerCase()==='top')window.scrollTo(0,0);
return;
}
}else if(raw.charAt(0)==='#')return;
var href=resolve(raw);
if(href===null)return;
e.preventDefault();
send(href);
},true);
document.addEventListener('mouseover',function(e){
var t=e.target,a=t&&t.closest?t.closest('a[href]'):null;
if(!a||!framed()||a.hasAttribute('title'))return;
var raw=a.getAttribute('href');
if(raw.charAt(0)==='#')return;
var href=resolve(raw);
if(href!==null)a.setAttribute('title',href);
},true);
try{window.open=function(u){if(u!=null&&framed()){var href=resolve(u);if(href!==null)send(href)}return null}}catch(e){}
})();`

/** `FRAME_LINK_SCRIPT` as the element the relay inserts. */
export const FRAME_LINK_TAG = `<script>${FRAME_LINK_SCRIPT}</script>`

/**
 * Where a leading doctype ends, or (no doctype there) just after a UTF-8 byte-order mark. One pass with `indexOf`, so the
 * cost is linear in the page: only blanks, `<!--` comments and `<?` prologs may come first, and a comment that never ends
 * (or a doctype that does) means none. Only the first 64 KB is looked at.
 */
function afterDoctype(bytes: Uint8Array): number {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 65_536))
  const bom = head.startsWith('\xef\xbb\xbf') ? 3 : 0
  let i = bom
  for (;;) {
    while (i < head.length && ' \t\n\f\r'.includes(head.charAt(i))) i++
    if (head.startsWith('<!--', i)) {
      const end = head.indexOf('-->', i + 4)
      if (end < 0) return bom
      i = end + 3
    } else if (head.startsWith('<?', i)) {
      const end = head.indexOf('>', i + 2)
      if (end < 0) return bom
      i = end + 1
    } else break
  }
  if (head.slice(i, i + 9).toLowerCase() !== '<!doctype') return bom
  const end = head.indexOf('>', i + 9)
  return end < 0 ? bom : end + 1
}

/**
 * The page bytes with `FRAME_LINK_TAG` at the start: right after a leading doctype when there is one (anything before it
 * would put the page in quirks mode; only blanks, comments and an XML prolog may come before that doctype), else at the very
 * first byte (after a byte-order mark, which must stay first).
 */
export function injectFrameLinkScript(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  // UTF-16 (a byte-order mark FF FE or FE FF): an ASCII tag in the middle would break it, and a page like that is not one the
  // relay's script can be added to, so it goes out as it is (links in it open inside the frame, as before).
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))
    return Uint8Array.from(bytes)
  const at = afterDoctype(bytes)
  const tag = new TextEncoder().encode(FRAME_LINK_TAG)
  const out = new Uint8Array(bytes.length + tag.length)
  out.set(bytes.subarray(0, at), 0)
  out.set(tag, at)
  out.set(bytes.subarray(at), at + tag.length)
  return out
}

/**
 * The relay's own wrapper page (/p/:id, a top-level tab that frames the page) listens for the same message. A small inline
 * script, so its sha256 hash goes in that response's `script-src`; the policy is otherwise not loosened.
 */
export const PAGE_WRAPPER_SCRIPT = `(function(){
var f=document.querySelector('iframe');
addEventListener('message',function(e){
if(!f||e.source!==f.contentWindow||document.activeElement!==f)return;
if(navigator.userActivation&&!navigator.userActivation.isActive)return;
var d=e.data;
if(!d||d.type!=='${OPEN_LINK_MESSAGE}'||typeof d.href!=='string')return;
var u;try{u=new URL(d.href)}catch(x){return}
if(u.origin===location.origin)return;
if(u.protocol==='mailto:')location.href=d.href;
else if(u.protocol==='http:'||u.protocol==='https:')window.open(d.href,'_blank','noopener,noreferrer');
});
})();`
