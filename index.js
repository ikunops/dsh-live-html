/**
 * dsh-live-html · Host half
 *
 * One HTML file is "attached", then served on loopback so the sidebar browser
 * can open it:
 *
 *   GET  /dsh-live-html/page       the file + an injected auto-reload script
 *   GET  /dsh-live-html/version    "<mtimeMs>-<size>" — polled by that script
 *   GET  /dsh-live-html/state      { attached, file, attachSeq, version, ... }
 *   POST /dsh-live-html/attach     { file: "abs/path.html" } → attach + bump attachSeq
 *   POST /dsh-live-html/detach     stop serving (bump attachSeq)
 *   GET  /dsh-live-html/<asset>    sibling files of the attached HTML (same folder)
 *
 * The client half watches `attachSeq` and opens the sidebar browser tab at /page.
 * The page script polls /version every 300 ms and calls location.reload() when
 * it changes — no manual refresh. Scroll position is kept in sessionStorage.
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const PREFIX = '/dsh-live-html'
const ROOT = 'http://localhost'
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const SWARM_TAG = '<script data-dsh-live-swarm src="/dsh-live-html/swarm.js"></script>'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
}

const RELOAD_SCRIPT = [
  '<script data-dsh-live-html>',
  '(function () {',
  '  try {',
  '    var KEY = "__dsh_live_html_scroll__" + location.pathname;',
  '    var TOP = "__dsh_live_html_top__" + location.pathname;',
  '    try { if ("scrollRestoration" in history) history.scrollRestoration = "manual"; } catch (e) {}',
  '    window.addEventListener("beforeunload", function () { try { sessionStorage.setItem(KEY, String(window.scrollY)) } catch (e) {} });',
  '    window.addEventListener("load", function () {',
  '      try {',
  '        if (sessionStorage.getItem(TOP) !== null) { sessionStorage.removeItem(TOP); window.scrollTo(0, 0); window.setTimeout(function () { window.scrollTo(0, 0); }, 0); return; }',
  '        var v = sessionStorage.getItem(KEY); if (v !== null) window.scrollTo(0, Number(v) || 0);',
  '      } catch (e) {}',
  '    });',
  '    var last = null;',
  '    function tick() {',
  '      fetch("/dsh-live-html/version", { cache: "no-store" })',
  '        .then(function (r) { return r.text() })',
  '        .then(function (t) {',
  '          if (last === null) { last = t; }',
  '          else if (window.__dshLiveGenActive) { window.setTimeout(tick, 300); return; }',
  '          else if (t !== last) { last = t; window.location.reload(); return; }',
  '          window.setTimeout(tick, 300);',
  '        })',
  '        .catch(function () { window.setTimeout(tick, 1000); });',
  '    }',
  '    tick();',
  '  } catch (e) {}',
  '})();',
  '</script>',
].join('\n')

/**
 * Focus camera. Any element marked with `data-live-focus` (the block the page is
 * currently writing) is kept in view with a smooth, continuous scroll: the view
 * only moves when the focus block drifts out of the comfort band, and it eases
 * toward the new position instead of jumping. A manual scroll pauses the camera
 * for 1.5 s, then it picks the focus block up again.
 */
const FOCUS_SCRIPT = [
  '<script data-dsh-live-focus>',
  '(function () {',
  '  try {',
  '    if (window.__dshLiveFocus) return;',
  '    window.__dshLiveFocus = true;',
  '    var cur = 0;',
  '    var target = 0;',
  '    var inited = false;',
  '    var lastSet = -1;',
  '    var pausedUntil = 0;',
  '',
  '    function maxScroll() { return Math.max(0, document.documentElement.scrollHeight - window.innerHeight); }',
  '    function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }',
  '',
  '    function onUser() {',
  '      pausedUntil = performance.now() + 1500;',
  '      cur = window.scrollY;',
  '      target = cur;',
  '      lastSet = cur;',
  '    }',
  '    window.addEventListener("wheel", onUser, { passive: true });',
  '    window.addEventListener("touchstart", onUser, { passive: true });',
  '    window.addEventListener("keydown", onUser);',
  '',
  '    function frame() {',
  '      requestAnimationFrame(frame);',
  '      var y = window.scrollY;',
  '      if (!inited) { inited = true; cur = target = y; lastSet = y; }',
  '      if (lastSet >= 0 && Math.abs(y - lastSet) > 2) { cur = target = y; }',
  '      var el = document.querySelector("[data-live-focus]");',
  '      if (!el) { cur = target = y; lastSet = y; return; }',
  '      if (performance.now() < pausedUntil) { cur = target = y; lastSet = y; return; }',
  '      var vh = window.innerHeight;',
  '      var r = el.getBoundingClientRect();',
  '      var dy = 0;',
  '      if (r.bottom > vh * 0.80) dy = r.bottom - vh * 0.68;',
  '      else if (r.bottom < vh * 0.12) dy = r.bottom - vh * 0.50;',
  '      if (dy !== 0) target = clamp(y + dy, 0, maxScroll());',
  '      cur = cur + (target - cur) * 0.085;',
  '      if (Math.abs(target - cur) < 0.4) cur = target;',
  '      if (Math.abs(y - cur) > 0.5) {',
  '        try { window.scrollTo({ top: cur, left: 0, behavior: "instant" }); } catch (e) { window.scrollTo(0, cur); }',
  '        lastSet = cur;',
  '      } else { lastSet = y; }',
  '    }',
  '    requestAnimationFrame(frame);',
  '  } catch (e) {}',
  '})();',
  '</script>',
].join('\n')

/**
 * Live generation mirror. Any attached page gets this for free:
 *
 *   state/gen.json  { "active": true }            → live:  mirror the file on disk
 *                   { "replay": 123, "chars": 6, "interval": 40 } → replay the current text
 *
 * While a run is on, the page becomes a mirror of its own file: it fetches the
 * text as it stands, parses it (partial markup is fine), marks the containers
 * with `data-live-block` and the element at the write head with `data-live-focus`
 * (the focus camera in FOCUS_SCRIPT follows that one), then paints it.
 * Nothing is ever written into the page's file — the marks live in the DOM only,
 * and a reload after the run ends drops them.
 */
const LIVE_GEN_SCRIPT = [
  '<script data-dsh-live-gen>',
  '(function () {',
  '  try {',
  '    if (window.__dshLiveGen) return;',
  '    window.__dshLiveGen = true;',
  '    var origFetch = window.fetch.bind(window);',
  '    var mode = null;',
  '    var hud = null;',
  '    var lastText = null;',
  '    var displayText = "";',
  '    var targetText = "";',
  '    var headPrefix = "";',
  '    var shownBody = 0;',
  '    var revealTimer = 0;',
  '    var revealChars = 12;',
  '    var revealInterval = 16;',
  '    var seenKey = "dshLiveGenReplay";',
  '    var replaySeen = "";',
  '    try { replaySeen = window.sessionStorage.getItem(seenKey) || ""; } catch (e) {}',
  '    var DASH = "section,article,aside,header,footer,nav,form,table,ul,ol,li,figure,blockquote";',
  '',
  '    function styleOnce() {',
  '      if (document.getElementById("dsh-live-style")) return;',
  '      var st = document.createElement("style");',
  '      st.id = "dsh-live-style";',
  '      st.textContent =',
  '        "html[data-dsh-live-writing] [data-live-block]{outline:1.5px dashed rgba(56,189,248,.42);outline-offset:6px;border-radius:14px}" +',
  '        "html[data-dsh-live-writing] [data-live-focus]{outline:1.5px solid rgba(56,189,248,.95);outline-offset:4px;border-radius:6px;box-shadow:0 0 0 6px rgba(56,189,248,.10)}" +',
  '        "html[data-dsh-live-writing] [data-live-focus][data-live-role=copy]{outline-color:rgba(129,140,248,.95);box-shadow:0 0 0 6px rgba(129,140,248,.10)}" +',
  '        "html[data-dsh-live-writing] [data-live-focus][data-live-role=media]{outline-color:rgba(244,114,182,.95);box-shadow:0 0 0 6px rgba(244,114,182,.10)}" +',
  '        "html[data-dsh-live-writing] [data-live-focus][data-live-role=ui]{outline-color:rgba(52,211,153,.95);box-shadow:0 0 0 6px rgba(52,211,153,.10)}" +',
  '        "html[data-dsh-live-writing] [class*=reveal]{opacity:1 !important;transform:none !important;transition:none !important}" +',
  '        ".dsh-live-hud{position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:2147483000;display:flex;align-items:center;gap:8px;padding:8px 16px;border-radius:999px;background:rgba(15,20,35,.93);color:#eaf2ff;font:12px/1.4 system-ui,sans-serif;letter-spacing:.03em;box-shadow:0 14px 34px rgba(0,0,0,.35);max-width:calc(100vw - 24px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +',
  '        ".dsh-live-hud i{width:7px;height:7px;border-radius:50%;background:#38bdf8;flex:none}" +',
  '        ".dsh-live-hud b{font-weight:600}" +',
  '        ".dsh-live-hud span{opacity:.62}";',
  '      (document.head || document.documentElement).appendChild(st);',
  '    }',
  '',
  '    function ensureHud() {',
  '      if (hud && hud.parentNode) return hud;',
  '      hud = document.createElement("div");',
  '      hud.className = "dsh-live-hud";',
  '      hud.innerHTML = "<i></i><b></b><span></span>";',
  '      document.documentElement.appendChild(hud);',
  '      return hud;',
  '    }',
  '',
  '    function labelOf(el) {',
  '      if (!el) return "";',
  '      var t = (el.textContent || "").replace(/\\s+/g, " ").trim();',
  '      if (t) return t.slice(0, 14);',
  '      return (el.tagName || "").toLowerCase();',
  '    }',
  '',
  '    var ROLE_TAGS = { layout: " section article aside header footer nav main form table ul ol li div figure blockquote ", copy: " h1 h2 h3 h4 h5 h6 p span a button label td th pre code strong em b i small ", media: " img svg video canvas picture audio ", ui: " input select textarea " };',
  '    function roleOf(el) {',
  '      if (!el) return "";',
  '      var tag = " " + (el.tagName || "").toLowerCase() + " ";',
  '      for (var r in ROLE_TAGS) { if (ROLE_TAGS[r].indexOf(tag) >= 0) return r; }',
  '      return "";',
  '    }',
  '    var NO_FOCUS = " script style link meta title br wbr hr source track base option ";',
  '    function lastElementOf(body) {',
  '      if (!body) return null;',
  '      var els = body.querySelectorAll("*");',
  '      for (var i = els.length - 1; i >= 0; i--) {',
  '        var e = els[i];',
  '        var t = " " + (e.tagName || "").toLowerCase() + " ";',
  '        if (NO_FOCUS.indexOf(t) >= 0) continue;',
  '        if (e.ownerSVGElement) return e.ownerSVGElement;',
  '        return e;',
  '      }',
  '      return null;',
  '    }',
  '',
  '    function updateHud(chars, focusEl, blockCount) {',
  '      if (!hud) return;',
  '      var name = labelOf(focusEl);',
  '      hud.querySelector("b").textContent = "AI 正在写入" + (name ? " · " + name : "");',
  '      hud.querySelector("span").textContent = (blockCount ? blockCount + " 块 · " : "") + chars.toLocaleString() + " 字符";',
  '    }',
  '',
  '    function stripInjected(text) {',
  '      var i = text.indexOf("<script data-dsh-live");',
  '      return i >= 0 ? text.slice(0, i) : text;',
  '    }',
  '',
  '    var VOID = {area:1,base:1,br:1,col:1,embed:1,hr:1,img:1,input:1,link:1,meta:1,param:1,source:1,track:1,wbr:1};',
  '    function balanceHtml(s) {',
  '      var lastLt = s.lastIndexOf("<");',
  '      if (lastLt > s.lastIndexOf(">")) s = s.slice(0, lastLt);',
  '      var stack = [];',
  '      var i = 0;',
  '      while (i < s.length) {',
  '        var lt = s.indexOf("<", i);',
  '        if (lt < 0) break;',
  '        var gt = s.indexOf(">", lt);',
  '        if (gt < 0) break;',
  '        var raw = s.slice(lt, gt + 1);',
  '        var m = /^<\\s*(\\/)?\\s*([a-zA-Z][\\w-]*)/.exec(raw);',
  '        if (m) {',
  '          var closing = !!m[1];',
  '          var name = m[2].toLowerCase();',
  '          var self = /\\/\\s*>$/.test(raw) || VOID[name] === 1;',
  '          if (closing) {',
  '            for (var k = stack.length - 1; k >= 0; k--) { if (stack[k] === name) { stack.length = k; break; } }',
  '          } else if (!self) stack.push(name);',
  '        }',
  '        i = gt + 1;',
  '      }',
  '      var out = s;',
  '      for (var j = stack.length - 1; j >= 0; j--) out += "</" + stack[j] + ">";',
  '      return out;',
  '    }',
  '',
  '    function render(text) {',
  '      text = balanceHtml(stripInjected(text));',
  '      var doc = new DOMParser().parseFromString(text, "text/html");',
  '      var ss = doc.querySelectorAll("script");',
  '      for (var i = ss.length - 1; i >= 0; i--) ss[i].parentNode.removeChild(ss[i]);',
  '      var blocks = [];',
  '      if (doc.body) blocks = doc.body.querySelectorAll(DASH);',
  '      for (var b = 0; b < blocks.length; b++) blocks[b].setAttribute("data-live-block", "");',
  '      var tail = null;',
  '      if (doc.body) {',
  '        var w = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, null);',
  '        while (w.nextNode()) {',
  '          var pn = w.currentNode.parentElement;',
  '          var pt = pn ? (pn.tagName || "").toLowerCase() : "";',
  '          if (pt === "style" || pt === "script" || pt === "title" || pt === "noscript") continue;',
  '          if (w.currentNode.nodeValue.replace(/\\s+/g, "") !== "") tail = w.currentNode;',
  '        }',
  '      }',
  '      var head = tail ? tail.parentElement : null;',
  '      var opened = lastElementOf(doc.body);',
  '      if (opened) {',
  '        var pos = tail ? tail.compareDocumentPosition(opened) : 0;',
  '        if (!tail || ((pos & 4) !== 0 && (pos & 8) === 0)) head = opened;',
  '      }',
  '      if (head) {',
  '        head.setAttribute("data-live-focus", "");',
  '        var role = roleOf(head);',
  '        if (role) head.setAttribute("data-live-role", role);',
  '      }',
  '      document.body.innerHTML = doc.body ? doc.body.innerHTML : "";',
  '      updateHud(text.length, head, blocks.length);',
  '    }',
  '',
  '    var lastPainted = "";',
  '    function paint(text) {',
  '      if (text === lastPainted) return;',
  '      lastPainted = text;',
  '      render(text);',
  '    }',
  '',
  '    function dropHash() {',
  '      try { if (location.hash) history.replaceState(null, "", location.pathname + location.search); } catch (e) {}',
  '    }',
  '',
  '    /* The <head> (CSS) applies as a whole; only the <body> is revealed',
  '       revealChars at a time so text appears progressively, not in one jump. */',
  '    function revealTick() {',
  '      revealTimer = 0;',
  '      var body = targetText.slice(headPrefix.length);',
  '      if (shownBody >= body.length) return;',
  '      shownBody = Math.min(body.length, shownBody + revealChars);',
  '      displayText = headPrefix + body.slice(0, shownBody);',
  '      paint(balanceHtml(displayText));',
  '      revealTimer = window.setTimeout(revealTick, revealInterval);',
  '    }',
  '    function startReveal() {',
  '      if (revealTimer) return;',
  '      revealTimer = window.setTimeout(revealTick, revealInterval);',
  '    }',
  '',
  '    function reloadAtTop() {',
  '      try { window.sessionStorage.setItem("__dsh_live_html_top__" + location.pathname, "1"); } catch (e) {}',
  '      window.location.reload();',
  '    }',
  '',
  '    function pull() {',
  '      if (mode !== "live") return;',
  '      origFetch(location.pathname + "?ts=" + Date.now(), { cache: "no-store" })',
  '        .then(function (r) { return r.ok ? r.text() : ""; })',
  '        .then(function (t) {',
  '          if (t !== lastText) {',
  '            lastText = t;',
  '            targetText = stripInjected(t);',
  '            var bi = targetText.indexOf("<body>");',
  '            var hp = bi >= 0 ? targetText.slice(0, bi + 6) : "";',
  '            if (hp !== headPrefix) {',
  '              headPrefix = hp;',
  '              shownBody = 0;',
  '              displayText = headPrefix;',
  '              paint(displayText);',
  '            }',
  '            if (targetText.length < displayText.length) shownBody = Math.min(shownBody, targetText.slice(headPrefix.length).length);',
  '            startReveal();',
  '          }',
  '        })',
  '        .catch(function () {})',
  '        .then(function () { if (mode === "live") window.setTimeout(pull, 35); });',
  '    }',
  '',
  '    function begin() {',
  '      if (mode) return;',
  '      mode = "live";',
  '      window.__dshLiveGenActive = true;',
  '      dropHash();',
  '      styleOnce();',
  '      document.documentElement.setAttribute("data-dsh-live-writing", "");',
  '      ensureHud();',
  '      document.body.innerHTML = "";',
  '      updateHud(0, null, 0);',
  '      lastText = "";',
  '      displayText = "";',
  '      targetText = "";',
  '      headPrefix = "";',
  '      shownBody = 0;',
  '      lastPainted = "";',
  '      if (revealTimer) { window.clearTimeout(revealTimer); revealTimer = 0; }',
  '      origFetch("/dsh-live-html/version", { cache: "no-store" })',
  '        .then(function (r) { return r.text(); })',
  '        .then(function (v) {',
  '          window.fetch = function (url, opts) {',
  '            if (String(url).indexOf("/dsh-live-html/version") >= 0) {',
  '              return Promise.resolve(new Response(v, { status: 200, headers: { "content-type": "text/plain" } }));',
  '            }',
  '            return origFetch(url, opts);',
  '          };',
  '          origFetch(location.pathname + "?ts=" + Date.now(), { cache: "no-store" })',
  '            .then(function (r) { return r.ok ? r.text() : ""; })',
  '            .then(function (t) { lastText = t; pull(); })',
  '            .catch(function () { pull(); });',
  '        });',
  '    }',
  '',
  '    function end() {',
  '      mode = null;',
  '      if (typeof window.__dshSwarmFinale === "function") {',
  '        try { window.__dshSwarmFinale(reloadAtTop); return; } catch (e) {}',
  '      }',
  '      reloadAtTop();',
  '    }',
  '',
  '    function localReplay(chars, interval) {',
  '      if (mode) return;',
  '      mode = "replay";',
  '      window.__dshLiveGenActive = true;',
  '      dropHash();',
  '      styleOnce();',
  '      document.documentElement.setAttribute("data-dsh-live-writing", "");',
  '      ensureHud();',
  '      document.body.innerHTML = "";',
  '      updateHud(0, null, 0);',
  '      displayText = "";',
  '      targetText = "";',
  '      headPrefix = "";',
  '      shownBody = 0;',
  '      lastPainted = "";',
  '      if (revealTimer) { window.clearTimeout(revealTimer); revealTimer = 0; }',
  '      origFetch(location.pathname + "?ts=" + Date.now(), { cache: "no-store" })',
  '        .then(function (r) { return r.ok ? r.text() : ""; })',
  '        .then(function (text) {',
  '          text = stripInjected(text);',
  '          if (!text) { mode = null; window.location.reload(); return; }',
  '          var bs = text.indexOf("<body>");',
  '          bs = bs >= 0 ? bs + 6 : 0;',
  '          var prefix = text.slice(0, bs);',
  '          var rest = Array.from(text.slice(bs));',
  '          var i = 0;',
  '          var timer = window.setInterval(function () {',
  '            i = Math.min(rest.length, i + chars);',
  '            render(prefix + rest.slice(0, i).join(""));',
  '            if (i >= rest.length) {',
  '              window.clearInterval(timer);',
  '              window.setTimeout(function () {',
  '                mode = null;',
  '                if (typeof window.__dshSwarmFinale === "function") { try { window.__dshSwarmFinale(reloadAtTop); return; } catch (e) {} }',
  '                reloadAtTop();',
  '              }, 900);',
  '            }',
  '          }, interval);',
  '        })',
  '        .catch(function () { mode = null; });',
  '    }',
  '',
  '    function pollState() {',
  '      origFetch("state/gen.json?ts=" + Date.now(), { cache: "no-store" })',
  '        .then(function (r) { return r.ok ? r.json() : null; })',
  '        .then(function (d) {',
  '          if (!d) return;',
  '          if (d.active && !mode) begin();',
  '          else if (!d.active && mode === "live") end();',
  '          else if (d.replay != null && String(d.replay) !== replaySeen && !mode) {',
  '            replaySeen = String(d.replay);',
  '            try { window.sessionStorage.setItem(seenKey, replaySeen); } catch (e) {}',
  '            localReplay(d.chars || 6, d.interval || 40);',
  '          }',
  '        })',
  '        .catch(function () {})',
  '        .then(function () { window.setTimeout(pollState, 300); });',
  '    }',
  '    pollState();',
  '  } catch (e) {}',
  '})();',
  '</script>',
].join('\n')

function serviceOf(ctx, name) {
  if (ctx !== null && typeof ctx === 'object' && typeof ctx.get === 'function') return ctx.get(name)
  return ctx === null || ctx === undefined ? undefined : ctx[name]
}

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > 256 * 1024) {
        reject(new Error('request body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('invalid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function putReloadScript(html) {
  const inject = RELOAD_SCRIPT + '\n' + FOCUS_SCRIPT + '\n' + LIVE_GEN_SCRIPT + '\n' + SWARM_TAG
  if (/<\/body\s*>/i.test(html)) return html.replace(/<\/body\s*>/i, inject + '\n</body>')
  return html + '\n' + inject + '\n'
}

export const inject = ['webServer']

export function apply(ctx) {
  const webServer = serviceOf(ctx, 'webServer')
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return

  let filePath = ''
  // Time-based so a newer attach always outranks a sequence the browser
  // remembered from before a plugin reload.
  let attachSeq = Date.now()
  let lastWholeHtml = ''

  // The sidebar browser rejects the DSH app's own origin, so the page gets its
  // own tiny loopback HTTP server on an ephemeral port.
  let pageServer = null
  let pagePort = 0

  const statOf = () => {
    if (filePath === '') return null
    try {
      const st = fs.statSync(filePath)
      return st.isFile() ? st : null
    } catch {
      return null
    }
  }

  // The version covers every file in the attached page's folder, so a
  // multi-page site reloads no matter which page (or shared css/js) changed.
  const versionOf = () => {
    if (filePath === '' || statOf() === null) return '0'
    const dir = path.dirname(filePath)
    const sig = []
    try {
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!d.isFile()) continue
        try {
          const st = fs.statSync(path.join(dir, d.name))
          sig.push(d.name + ':' + st.mtimeMs + ':' + st.size)
        } catch {
          // a file that vanished mid-scan: ignore it
        }
      }
    } catch {
      return '0'
    }
    sig.sort()
    return crypto.createHash('sha1').update(sig.join('|')).digest('hex').slice(0, 16)
  }

  const pageUrl = () => (pagePort === 0 ? null : 'http://127.0.0.1:' + pagePort + PREFIX + '/page')

  const stateOf = () => {
    const st = statOf()
    return {
      attached: filePath !== '' && st !== null,
      file: filePath || null,
      url: pageUrl(),
      attachSeq,
      version: versionOf(),
      exists: st !== null,
      mtimeMs: st === null ? null : st.mtimeMs,
      size: st === null ? null : st.size,
    }
  }

  const sendAsset = (res, p) => {
    try {
      const st = fs.statSync(p)
      if (!st.isFile()) {
        sendJson(res, 404, { error: 'not found' })
        return
      }
      const ext = path.extname(p).toLowerCase()
      res.statusCode = 200
      res.setHeader('content-type', MIME[ext] || 'application/octet-stream')
      res.setHeader('cache-control', 'no-store')
      // Every .html page of the site gets the same auto-reload script, so
      // navigating to dashboard.html / settings.html keeps the live behaviour.
      if (ext === '.html' || ext === '.htm') {
        res.end(putReloadScript(fs.readFileSync(p, 'utf8')))
        return
      }
      res.end(fs.readFileSync(p))
    } catch {
      sendJson(res, 404, { error: 'not found' })
    }
  }

  const handle = async (req, res) => {
    let sub = ''
    try {
      sub = new URL(req.url, ROOT).pathname.slice(PREFIX.length)
    } catch {
      sendJson(res, 400, { error: 'bad url' })
      return
    }
    if (sub === '' || sub === '/') sub = '/state'

    if (sub === '/swarm.js') {
      res.statusCode = 200
      res.setHeader('content-type', 'text/javascript; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      try {
        res.end(fs.readFileSync(path.join(PLUGIN_DIR, 'swarm-overlay.js'), 'utf8'))
      } catch {
        res.end('')
      }
      return
    }

    if (sub === '/state') {
      sendJson(res, 200, stateOf())
      return
    }

    if (sub === '/attach') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method' })
        return
      }
      let body
      try {
        body = await readJson(req)
      } catch (error) {
        sendJson(res, 400, { error: String((error && error.message) || error) })
        return
      }
      if (typeof body.file !== 'string' || body.file.trim() === '') {
        sendJson(res, 400, { error: 'file required' })
        return
      }
      const target = path.resolve(body.file.trim())
      let st
      try {
        st = fs.statSync(target)
      } catch {
        sendJson(res, 404, { error: 'file not found', file: target })
        return
      }
      if (!st.isFile()) {
        sendJson(res, 400, { error: 'not a file', file: target })
        return
      }
      filePath = target
      attachSeq = Date.now()
      sendJson(res, 200, Object.assign({ ok: true }, stateOf()))
      return
    }

    if (sub === '/detach') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method' })
        return
      }
      filePath = ''
      attachSeq = Date.now()
      sendJson(res, 200, { ok: true, attachSeq })
      return
    }

    if (sub === '/version') {
      res.statusCode = 200
      res.setHeader('content-type', 'text/plain; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(versionOf())
      return
    }

    if (sub === '/page') {
      if (filePath === '') {
        res.statusCode = 404
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.end('<!doctype html><meta charset="utf-8"><p>dsh-live-html: no file attached</p>')
        return
      }
      let html
      try {
        const raw = fs.readFileSync(filePath, 'utf8')
        /* A writer truncates then writes: a mid-write read can return an empty
           file or half a file. Serve the last complete copy in that window so the
           live mirror never resets to blank. During active generation a shorter
           read is served as-is only if it still has a <body> and closing tags. */
        const looksWhole = raw.length > 0 && /<\/body>\s*<\/html>/i.test(raw)
        if (looksWhole) lastWholeHtml = raw
        html = looksWhole ? raw : (lastWholeHtml || raw)
      } catch {
        sendJson(res, 404, { error: 'file not readable' })
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(putReloadScript(html))
      return
    }

    // sibling assets of the attached HTML (same directory only)
    if (filePath !== '') {
      const rel = decodeURIComponent(sub.replace(/^\/+/, ''))
      const dir = path.dirname(filePath)
      const target = path.resolve(dir, rel)
      if (target === dir || target.startsWith(dir + path.sep)) {
        sendAsset(res, target)
        return
      }
      sendJson(res, 403, { error: 'forbidden' })
      return
    }

    sendJson(res, 404, { error: 'not found' })
  }

  const dispose = webServer.register({
    kind: 'prefix',
    path: PREFIX,
    auth: 'anonymous',
    handler: handle,
  })

  try {
    pageServer = http.createServer((req, res) => { void handle(req, res) })
    pageServer.on('error', () => {})
    pageServer.listen(0, '127.0.0.1', () => {
      try {
        pagePort = pageServer.address().port
      } catch {
        pagePort = 0
      }
    })
  } catch {
    pageServer = null
  }

  if (typeof ctx.effect === 'function') ctx.effect(() => () => {
    try {
      if (typeof dispose === 'function') dispose()
    } catch {
      // already disposed
    }
    try {
      if (pageServer !== null) pageServer.close()
    } catch {
      // already closed
    }
    pageServer = null
    pagePort = 0
  })
}
