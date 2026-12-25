/**
 * dsh-live-html · Host half
 *
 * One HTML file is "attached", then served on loopback so the sidebar browser
 * can open it:
 *
 *   GET  /dsh-live-html/page       the file + an injected auto-reload script
 *   GET  /dsh-live-html/version    folder signature hash — polled by that script
 *   GET  /dsh-live-html/state      { attached, file, attachSeq, version, ... }
 *   POST /dsh-live-html/attach     { file: "abs/path.html" } → attach + bump attachSeq
 *   POST /dsh-live-html/detach     stop serving (bump attachSeq)
 *   GET  /dsh-live-html/<asset>    sibling files of the attached HTML (same folder)
 *
 * The client half watches `attachSeq` and opens the sidebar browser tab at the
 * loopback /page URL. The page script polls /version every 300 ms and calls
 * location.reload() when it changes — no manual refresh. Scroll position is kept
 * in sessionStorage.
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
const INJECT_START = '<!--dsh-live-html:inject:start-->'
const INJECT_END = '<!--dsh-live-html:inject:end-->'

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
  '        "html[data-dsh-live-writing] [data-live-block]{outline:1px dashed rgba(56,189,248,.16);outline-offset:4px}" +',
  '        "html[data-dsh-live-writing] [data-live-focus]{outline:1.5px solid rgba(56,189,248,.85);outline-offset:3px}" +',
  '        "html[data-dsh-live-writing] [data-live-focus][data-live-role=copy]{outline-color:rgba(129,140,248,.9)}" +',
  '        "html[data-dsh-live-writing] [data-live-focus][data-live-role=media]{outline-color:rgba(244,114,182,.9)}" +',
  '        "html[data-dsh-live-writing] [data-live-focus][data-live-role=ui]{outline-color:rgba(52,211,153,.9)}" +',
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
   '      var marker = "' + INJECT_START + '";',
   '      var i = text.indexOf(marker);',
   '      if (i >= 0) return text.slice(0, i);',
   '      var legacy = text.lastIndexOf("<script data-dsh-live-html>");',
   '      return legacy >= 0 ? text.slice(0, legacy) : text;',
   '    }',
   '',
  '    function bodyContentStart(text) {',
  '      var m = /<body\\b[^>]*>/i.exec(text);',
  '      return m ? m.index + m[0].length : -1;',
  '    }',
   '',
   '    function syncHeadAndBody(doc) {',
   '      if (doc.head) {',
   '        var nodes = doc.head.querySelectorAll("style, link[rel=\\"stylesheet\\"], base");',
   '        var wanted = [];',
   '        for (var n = 0; n < nodes.length; n++) wanted.push(nodes[n].outerHTML);',
   '        var sig = wanted.join("\\n");',
   '        if (sig !== lastHeadSig) {',
   '          lastHeadSig = sig;',
   '          var olds = document.head.querySelectorAll("[data-dsh-live-head]");',
   '          for (var o = olds.length - 1; o >= 0; o--) olds[o].parentNode.removeChild(olds[o]);',
   '          for (var a = 0; a < wanted.length; a++) {',
   '            var wrap = document.createElement("div");',
   '            wrap.innerHTML = wanted[a];',
   '            var el = wrap.firstChild;',
   '            if (el && el.nodeType === 1) {',
   '              el.setAttribute("data-dsh-live-head", "");',
   '              document.head.appendChild(el);',
   '            }',
   '          }',
   '        }',
   '      }',
    '      if (doc.body) syncAttrs(document.body, doc.body);',
    '    }',
    '',
    '    /* Patch in place instead of replacing body.innerHTML on every tick:',
    '       element identity survives progressive reveal, so typers, sweeps and',
    '       cursors keep working on the same nodes instead of restarting. */',
    '    var styleCache = typeof WeakMap === "function" ? new WeakMap() : null;',
    '    function syncAttrs(a, b) {',
    '      var i, nm, at;',
    '      for (i = a.attributes.length - 1; i >= 0; i--) {',
    '        nm = a.attributes[i].name;',
    '        if (nm !== "style" && !b.hasAttribute(nm)) a.removeAttribute(nm);',
    '      }',
    '      for (i = 0; i < b.attributes.length; i++) {',
    '        at = b.attributes[i]; nm = at.name;',
    '        if (nm === "style") continue;',
    '        if (a.getAttribute(nm) !== at.value) a.setAttribute(nm, at.value);',
    '      }',
    '      var bs = b.getAttribute("style") || "";',
    '      if (styleCache) {',
    '        if (styleCache.get(a) !== bs) {',
    '          if (bs) a.setAttribute("style", bs); else a.removeAttribute("style");',
    '          styleCache.set(a, bs);',
    '        }',
    '      } else if ((a.getAttribute("style") || "") !== bs) {',
    '        if (bs) a.setAttribute("style", bs); else a.removeAttribute("style");',
    '      }',
    '    }',
    '    function sameNode(a, b) {',
    '      if (!a || !b || a.nodeType !== b.nodeType) return false;',
    '      if (a.nodeType === 1) return a.nodeName === b.nodeName;',
    '      return true;',
    '    }',
    '    function patchInto(a, b) {',
    '      if (!sameNode(a, b)) {',
    '        var fresh = document.importNode(b, true);',
    '        if (a.parentNode) a.parentNode.replaceChild(fresh, a);',
    '        return fresh;',
    '      }',
    '      if (a.nodeType === 3 || a.nodeType === 8) {',
    '        if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;',
    '        return a;',
    '      }',
    '      syncAttrs(a, b);',
    '      morphChildren(a, b);',
    '      return a;',
    '    }',
    '    function morphChildren(parent, src) {',
    '      var want = src.childNodes;',
    '      var cur = parent.childNodes;',
    '      var i = 0, j = 0;',
    '      while (j < want.length) {',
    '        var w = want[j];',
    '        var c = cur[i] || null;',
    '        if (c && sameNode(c, w)) { patchInto(c, w); i++; j++; continue; }',
    '        var found = -1;',
    '        for (var k = i + 1; k < cur.length && k < i + 12; k++) {',
    '          if (sameNode(cur[k], w)) { found = k; break; }',
    '        }',
    '        if (found >= 0) {',
    '          var moved = cur[found];',
    '          parent.insertBefore(moved, c);',
    '          patchInto(moved, w);',
    '          i++; j++; continue;',
    '        }',
    '        var cNeededLater = false;',
    '        if (c) {',
    '          for (var m = j + 1; m < want.length && m < j + 12; m++) {',
    '            if (sameNode(c, want[m])) { cNeededLater = true; break; }',
    '          }',
    '        }',
    '        var fresh = document.importNode(w, true);',
    '        if (cNeededLater) parent.insertBefore(fresh, c);',
    '        else if (c) parent.replaceChild(fresh, c);',
    '        else parent.appendChild(fresh);',
    '        i++; j++;',
    '      }',
    '      while (cur.length > i) parent.removeChild(cur[cur.length - 1]);',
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
   '        if (s.slice(lt, lt + 4) === "<!--") { var ce = s.indexOf("-->", lt + 4); i = ce < 0 ? s.length : ce + 3; continue; }',
   '        var gt = s.indexOf(">", lt);',
   '        if (gt < 0) break;',
   '        var raw = s.slice(lt, gt + 1);',
   '        var m = /^<\\s*(\\/)?\\s*([a-zA-Z][\\w-]*)/.exec(raw);',
   '        if (m) {',
   '          var closing = !!m[1];',
   '          var name = m[2].toLowerCase();',
   '          var self = /\\/\\s*>$/.test(raw) || VOID[name] === 1;',
  '          if (!closing && !self && (name === "script" || name === "style")) {',
  '            var low = s.toLowerCase();',
  '            var re2 = new RegExp("</" + name + "\\\\s*>", "ig");',
  '            re2.lastIndex = gt + 1;',
  '            var rm = re2.exec(low);',
  '            if (rm) { i = rm.index + rm[0].length; continue; }',
  '            s = s.slice(0, lt);',
  '            break;',
  '          }',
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
    '      if (doc.body) {',
    '        syncAttrs(document.body, doc.body);',
    '        morphChildren(document.body, doc.body);',
    '      } else {',
    '        document.body.innerHTML = "";',
    '      }',
   '      syncHeadAndBody(doc);',
   '      updateHud(text.length, head, blocks.length);',
   '    }',
  '',
    '    var lastPainted = "";',
   '    var lastHeadSig = "";',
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
  '      if (shownBody > body.length) shownBody = body.length;',
  '      if (shownBody >= body.length) { paint(balanceHtml(headPrefix + body)); return; }',
  '      shownBody = Math.min(body.length, advanceReveal(body, shownBody));',
  '      displayText = headPrefix + body.slice(0, shownBody);',
  '      paint(balanceHtml(displayText));',
  '      revealTimer = window.setTimeout(revealTick, revealInterval);',
  '    }',
  '    function advanceReveal(body, from) {',
  '      var end = Math.min(body.length, from + revealChars);',
  '      var lt = body.lastIndexOf("<", end - 1);',
  '      if (lt >= from) {',
  '        var gt = body.indexOf(">", lt);',
  '        if (gt < 0) return body.length;',
  '        if (gt >= end) end = gt + 1;',
  '      }',
  '      if (body.slice(end - 4, end) === "<!--") {',
  '        var ce = body.indexOf("-->", end - 4);',
  '        end = ce < 0 ? body.length : ce + 3;',
  '      }',
  '      return Math.min(body.length, end);',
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
    '            var bs = bodyContentStart(targetText);',
    '            headPrefix = bs < 0 ? targetText : targetText.slice(0, bs);',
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
    '        })',
   '        .catch(function () {})',
   '        .then(function () { pull(); });',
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
   '          if (!text) { mode = null; window.__dshLiveGenActive = false; document.documentElement.removeAttribute("data-dsh-live-writing"); window.location.reload(); return; }',
  '          var bs = bodyContentStart(text);',
  '          var prefix = bs < 0 ? text : text.slice(0, bs);',
  '          var rest = bs < 0 ? [] : Array.from(text.slice(bs));',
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
   '        .catch(function () { mode = null; window.__dshLiveGenActive = false; document.documentElement.removeAttribute("data-dsh-live-writing"); });',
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
    let done = false
    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > 256 * 1024) {
        done = true
        reject(new Error('request body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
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
  const block = INJECT_START + '\n' + inject + '\n' + INJECT_END
  // Insert before the LAST </body> that is outside of inline <script>/<style> blocks.
  const lower = html.toLowerCase()
  let pos = -1
  let i = 0
  while (i < html.length) {
    const lt = lower.indexOf('<', i)
    if (lt < 0) break
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4)
      i = end < 0 ? html.length : end + 3
      continue
    }
    const m = /^<(script|style)\b[^>]*>/i.exec(html.slice(lt, lt + 1024))
    if (m) {
      const close = new RegExp('</' + m[1] + '\\s*>', 'ig')
      close.lastIndex = lt + m[0].length
      const cm = close.exec(html)
      i = cm ? cm.index + cm[0].length : html.length
      continue
    }
    if (/^<\/body\s*>/i.test(html.slice(lt, lt + 16))) pos = lt
    i = lt + 1
  }
  if (pos >= 0) return html.slice(0, pos) + block + '\n' + html.slice(pos)
  return html + '\n' + block + '\n'
}

export const inject = ['webServer']

export function apply(ctx) {
  const webServer = serviceOf(ctx, 'webServer')
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return

  let filePath = ''
  // Time-based so a newer attach always outranks a sequence the browser
  // remembered from before a plugin reload.
  let attachSeq = Date.now()
  const bumpAttachSeq = () => {
    attachSeq = Math.max(Date.now(), attachSeq + 1)
    return attachSeq
  }
  let lastWholeHtml = ''
  let lastWholePath = ''
  let realRootCache = { path: '', real: '' }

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

  // The version covers every file under the attached page's folder (including
  // subdirectories such as assets/ and css/), so shared css/js changes reload.
  const versionOf = () => {
    if (filePath === '' || statOf() === null) return '0'
    const dir = path.dirname(filePath)
    const sig = []
    const walk = (d) => {
      let entries
      try {
        entries = fs.readdirSync(d, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const full = path.join(d, entry.name)
        // state/ holds live-gen control files (gen.json); .git & node_modules
        // are huge or irrelevant — none of them are page content.
        if (entry.isDirectory()) {
          if (entry.name !== 'state' && entry.name !== '.git' && entry.name !== 'node_modules') walk(full)
          continue
        }
        // Symlinked folders are not traversed (avoids cycles and walking outside
        // the page folder); symlinked files are hashed through their target.
        if (!entry.isFile() && !entry.isSymbolicLink()) continue
        try {
          const st = fs.statSync(full)
          if (st.isFile()) sig.push(path.relative(dir, full) + ':' + st.mtimeMs + ':' + st.size)
        } catch {
          // a file that vanished mid-scan: ignore it
        }
      }
    }
    try {
      walk(dir)
    } catch {
      return '0'
    }
    sig.sort()
    return crypto.createHash('sha1').update(sig.join('|')).digest('hex').slice(0, 16)
  }

  const realSiteRoot = (dir) => {
    if (realRootCache.path === dir) return realRootCache.real
    let real = ''
    try {
      real = fs.realpathSync(dir)
    } catch {
      real = ''
    }
    realRootCache = { path: dir, real }
    return real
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
    let rawPath = ''
    try {
      rawPath = new URL(req.url, ROOT).pathname
    } catch {
      sendJson(res, 400, { error: 'bad url' })
      return
    }
    if (rawPath !== PREFIX && !rawPath.startsWith(PREFIX + '/')) {
      sendJson(res, 404, { error: 'not found' })
      return
    }
    let sub = rawPath.slice(PREFIX.length)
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
      realRootCache = { path: '', real: '' }
      lastWholeHtml = ''
      lastWholePath = target
      bumpAttachSeq()
      sendJson(res, 200, Object.assign({ ok: true }, stateOf()))
      return
    }

    if (sub === '/detach') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method' })
        return
      }
      filePath = ''
      realRootCache = { path: '', real: '' }
      lastWholeHtml = ''
      lastWholePath = ''
      bumpAttachSeq()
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
        // Serve partial files as-is so live-gen can mirror progressive writes.
        // Only bridge the brief truncate-to-empty window of a non-atomic save.
        if (raw.length > 0 || lastWholePath !== filePath) {
          lastWholeHtml = raw
          lastWholePath = filePath
          html = raw
        } else {
          html = lastWholeHtml
        }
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
      let rel
      try {
        rel = decodeURIComponent(sub.replace(/^\/+/, ''))
      } catch {
        sendJson(res, 400, { error: 'bad encoding' })
        return
      }
      if (rel.includes('\0')) {
        sendJson(res, 400, { error: 'bad path' })
        return
      }
      const dir = path.dirname(filePath)
      const target = path.resolve(dir, rel)
      if (target === dir || target.startsWith(dir + path.sep)) {
        const realRoot = realSiteRoot(dir)
        let realTarget
        try {
          realTarget = fs.realpathSync(target)
        } catch {
          sendJson(res, 404, { error: 'not found' })
          return
        }
        if (realRoot === '' || (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep))) {
          sendJson(res, 403, { error: 'forbidden' })
          return
        }
        sendAsset(res, realTarget)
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
    pageServer = http.createServer((req, res) => {
      void handle(req, res).catch(() => {
        if (!res.writableEnded) sendJson(res, 500, { error: 'internal error' })
      })
    })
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
