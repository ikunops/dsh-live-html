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

const PREFIX = '/dsh-live-html'
const ROOT = 'http://localhost'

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
  '    window.addEventListener("beforeunload", function () { try { sessionStorage.setItem(KEY, String(window.scrollY)) } catch (e) {} });',
  '    window.addEventListener("load", function () { try { var v = sessionStorage.getItem(KEY); if (v !== null) window.scrollTo(0, Number(v) || 0) } catch (e) {} });',
  '    var last = null;',
  '    function tick() {',
  '      fetch("/dsh-live-html/version", { cache: "no-store" })',
  '        .then(function (r) { return r.text() })',
  '        .then(function (t) {',
  '          if (last === null) { last = t; }',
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
  '    function pickFocus() {',
  '      var els = document.querySelectorAll("[data-live-focus]");',
  '      if (els.length === 0) return null;',
  '      if (els.length === 1) return els[0];',
  '      var vh = window.innerHeight;',
  '      var best = null;',
  '      var bestScore = -1;',
  '      for (var i = 0; i < els.length; i++) {',
  '        var r = els[i].getBoundingClientRect();',
  '        var vis = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));',
  '        var score = vis * 1000 + (r.top >= 0 && r.top < vh ? 1 : 0);',
  '        if (score > bestScore) { bestScore = score; best = els[i]; }',
  '      }',
  '      return best;',
  '    }',
  '',
  '    function frame() {',
  '      requestAnimationFrame(frame);',
  '      var y = window.scrollY;',
  '      if (!inited) { inited = true; cur = target = y; lastSet = y; }',
  '      if (lastSet >= 0 && Math.abs(y - lastSet) > 2) { cur = target = y; }',
  '      var el = pickFocus();',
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
  '    var revealTimer = 0;',
  '    var revealChars = 2;',
  '    var revealInterval = 16;',
  '    var seenKey = "dshLiveGenReplay";',
  '    var replaySeen = "";',
  '    try { replaySeen = window.sessionStorage.getItem(seenKey) || ""; } catch (e) {}',
  '    var DASH = "section,article,aside,header,footer,nav,form,table,ul,ol,li,figure,blockquote";',
  '    var prevTopSig = {};',
  '    var hot = {};',
  '',
  '    function styleOnce() {',
  '      if (document.getElementById("dsh-live-style")) return;',
  '      var st = document.createElement("style");',
  '      st.id = "dsh-live-style";',
  '      st.textContent =',
  '        "html[data-dsh-live-writing] [data-live-block]{outline:1.5px dashed rgba(56,189,248,.42);outline-offset:6px;border-radius:14px}" +',
  '        "html[data-dsh-live-writing] [data-live-focus]{outline:1.5px solid rgba(56,189,248,.95);outline-offset:4px;border-radius:6px;box-shadow:0 0 0 6px rgba(56,189,248,.10)}" +',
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
  '    function updateHud(chars, focusEl, blockCount, activeCount) {',
  '      if (!hud) return;',
  '      var name = labelOf(focusEl);',
  '      hud.querySelector("b").textContent = "AI 正在写入" + (name ? " · " + name : "") + (activeCount > 1 ? " · " + activeCount + " 个工地并行" : "");',
  '      hud.querySelector("span").textContent = (blockCount ? blockCount + " 块 · " : "") + chars.toLocaleString() + " 字符";',
  '    }',
  '',
  '    function stripInjected(text) {',
  '      var i = text.indexOf("<script data-dsh-live");',
  '      return i >= 0 ? text.slice(0, i) : text;',
  '    }',
  '',
  '    function lastTextParent(el) {',
  '      var w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);',
  '      var last = null;',
  '      while (w.nextNode()) {',
  '        if (w.currentNode.nodeValue.replace(/\\s+/g, "") !== "") last = w.currentNode;',
  '      }',
  '      return last ? last.parentElement : null;',
  '    }',
  '',
  '    function render(text) {',
  '      text = stripInjected(text);',
  '      var doc = new DOMParser().parseFromString(text, "text/html");',
  '      var ss = doc.querySelectorAll("script");',
  '      for (var i = ss.length - 1; i >= 0; i--) ss[i].parentNode.removeChild(ss[i]);',
  '      var blocks = [];',
  '      if (doc.body) blocks = doc.body.querySelectorAll(DASH);',
  '      for (var b = 0; b < blocks.length; b++) blocks[b].setAttribute("data-live-block", "");',
  '',
  '      /* Top-level blocks are the "sites". A site is active when its content grew',
  '         since the previous render — several can be active at once when the writer',
  '         fills several sites in parallel. */',
  '      var tops = [];',
  '      for (var k = 0; k < blocks.length; k++) {',
  '        var par = blocks[k].parentElement;',
  '        if (!par || par.closest(DASH) === null) tops.push(blocks[k]);',
  '      }',
  '      var nextSig = {};',
  '      var seen = {};',
  '      var activeHeads = [];',
  '      for (var t = 0; t < tops.length; t++) {',
  '        var base = tops[t].tagName + "|" + (tops[t].id || "") + "|" + (tops[t].className || "");',
  '        seen[base] = (seen[base] || 0) + 1;',
  '        var key = base + "#" + seen[base];',
  '        var sig = tops[t].innerHTML.length;',
  '        nextSig[key] = sig;',
  '        if (sig > (prevTopSig[key] || 0)) hot[key] = Date.now() + 4000;',
  '        if (hot[key] && hot[key] > Date.now()) {',
  '          var hd = lastTextParent(tops[t]);',
  '          if (hd) { hd.setAttribute("data-live-focus", ""); activeHeads.push(hd); }',
  '        }',
  '      }',
  '      prevTopSig = nextSig;',
  '',
  '      document.body.innerHTML = doc.body ? doc.body.innerHTML : "";',
  '      updateHud(text.length, activeHeads[0] || null, blocks.length, activeHeads.length);',
  '    }',
  '',
  '    function dropHash() {',
  '      try { if (location.hash) history.replaceState(null, "", location.pathname + location.search); } catch (e) {}',
  '    }',
  '',
  '    /* Reveal buffer: the file may jump several characters per write, but the',
  '       page advances by revealChars each tick — so text appears character by',
  '       character. displayText is always a prefix of the real file; when it',
  '       catches up it stops, and end() reloads the exact real file. */',
  '    function startReveal() {',
  '      if (revealTimer) return;',
  '      revealTimer = window.setInterval(function () {',
  '        if (displayText.length >= targetText.length) {',
  '          window.clearInterval(revealTimer);',
  '          revealTimer = 0;',
  '          return;',
  '        }',
  '        var next = Math.min(targetText.length, displayText.length + revealChars);',
  '        displayText = targetText.slice(0, next);',
  '        render(displayText);',
  '      }, revealInterval);',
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
  '            if (targetText.length < displayText.length) displayText = "";',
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
  '      dropHash();',
  '      styleOnce();',
  '      document.documentElement.setAttribute("data-dsh-live-writing", "");',
  '      ensureHud();',
  '      document.body.innerHTML = "";',
  '      updateHud(0, null, 0);',
  '      lastText = "";',
  '      prevTopSig = {};',
  '      hot = {};',
  '      displayText = "";',
  '      targetText = "";',
  '      if (revealTimer) { window.clearInterval(revealTimer); revealTimer = 0; }',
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
  '      window.location.reload();',
  '    }',
  '',
  '    function localReplay(chars, interval) {',
  '      if (mode) return;',
  '      mode = "replay";',
  '      dropHash();',
  '      styleOnce();',
  '      document.documentElement.setAttribute("data-dsh-live-writing", "");',
  '      ensureHud();',
  '      document.body.innerHTML = "";',
  '      updateHud(0, null, 0);',
  '      prevTopSig = {};',
  '      hot = {};',
  '      displayText = "";',
  '      targetText = "";',
  '      if (revealTimer) { window.clearInterval(revealTimer); revealTimer = 0; }',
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
  '              window.setTimeout(function () { mode = null; window.location.reload(); }, 900);',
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
  '            localReplay(d.chars || 1, d.interval || 16);',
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

/**
 * Live swarm overlay — shown only while the live-gen mirror is writing
 * (`html[data-dsh-live-writing]`).
 *
 * It adds what a plain outline lacks: a Figma-style selection frame with
 * corner handles and a W × H badge around the focus block, top/left rulers
 * with the measured span highlighted, a caret at the actual write head, and
 * a swarm of cursors orbiting the block. The cursor count follows the real
 * writing speed read from the HUD, and the caret sits on the last character
 * written — nothing here is a canned loop.
 */
const SWARM_SCRIPT = `<script data-dsh-live-swarm>
(function () {
  try {
    if (window.__dshLiveSwarm) return
    window.__dshLiveSwarm = true

    var overlay = null
    var rt = null
    var rl = null
    var sites = []
    var tick = 0

    var CSS =
      '.dsh-live-swarm{position:fixed;inset:0;pointer-events:none;z-index:2147482900;overflow:hidden}' +
      '.dsh-live-swarm *{box-sizing:border-box}' +
      'html[data-dsh-live-writing] [data-live-focus]{outline:0 !important;box-shadow:none !important}' +
      '.dsh-live-swarm-box{position:fixed;left:0;top:0;width:0;height:0;border:1.5px solid rgba(56,189,248,.92);border-radius:3px;transition:left .25s cubic-bezier(.2,.8,.2,1),top .25s cubic-bezier(.2,.8,.2,1),width .25s cubic-bezier(.2,.8,.2,1),height .25s cubic-bezier(.2,.8,.2,1)}' +
      '.dsh-live-swarm-box i{position:absolute;width:7px;height:7px;border:1.5px solid #38bdf8;background:#0b1220;border-radius:1px}' +
      '.dsh-live-swarm-box i.tl{left:-4.5px;top:-4.5px}' +
      '.dsh-live-swarm-box i.tr{right:-4.5px;top:-4.5px}' +
      '.dsh-live-swarm-box i.bl{left:-4.5px;bottom:-4.5px}' +
      '.dsh-live-swarm-box i.br{right:-4.5px;bottom:-4.5px}' +
      '.dsh-live-swarm-badge{position:fixed;left:0;top:0;padding:2px 6px;border-radius:4px;background:#38bdf8;color:#06121f;font:600 11px/1.45 ui-monospace,Menlo,Consolas,monospace;white-space:nowrap;transition:left .25s cubic-bezier(.2,.8,.2,1),top .25s cubic-bezier(.2,.8,.2,1)}' +
      '.dsh-live-swarm-rt{position:fixed;left:0;top:0;right:0;height:16px;background-color:rgba(11,18,32,.72);background-image:repeating-linear-gradient(90deg,rgba(56,189,248,.5) 0 1px,transparent 1px 20px);border-bottom:1px solid rgba(56,189,248,.3)}' +
      '.dsh-live-swarm-rt i{position:absolute;top:0;height:100%;background:rgba(56,189,248,.28)}' +
      '.dsh-live-swarm-rl{position:fixed;left:0;top:0;bottom:0;width:16px;background-color:rgba(11,18,32,.72);background-image:repeating-linear-gradient(0deg,rgba(56,189,248,.5) 0 1px,transparent 1px 20px);border-right:1px solid rgba(56,189,248,.3)}' +
      '.dsh-live-swarm-rl i{position:absolute;left:0;width:100%;background:rgba(56,189,248,.28)}' +
      '.dsh-live-swarm-cur{position:fixed;left:0;top:0;will-change:transform;transition:transform .25s cubic-bezier(.2,.8,.2,1)}' +
      '.dsh-live-swarm-cur svg{display:block;filter:drop-shadow(0 2px 3px rgba(0,0,0,.28))}' +
      '.dsh-live-swarm-cur b{position:absolute;left:15px;top:17px;font:600 10px/1.4 ui-monospace,Menlo,Consolas,monospace;color:#06121f;background:#38bdf8;padding:1px 5px;border-radius:4px;white-space:nowrap}' +
      '.dsh-live-swarm-caret{position:fixed;left:0;top:0;width:2px;height:16px;background:#38bdf8;animation:dsh-live-caret 1s steps(1) infinite}' +
      '@keyframes dsh-live-caret{50%{opacity:0}}'

    function ensureStyle() {
      if (document.getElementById('dsh-live-swarm-style')) return
      var s = document.createElement('style')
      s.id = 'dsh-live-swarm-style'
      s.textContent = CSS
      ;(document.head || document.documentElement).appendChild(s)
    }

    function build() {
      ensureStyle()
      overlay = document.createElement('div')
      overlay.className = 'dsh-live-swarm'
      overlay.setAttribute('aria-hidden', 'true')
      rt = document.createElement('div')
      rt.className = 'dsh-live-swarm-rt'
      rt.innerHTML = '<i></i>'
      rl = document.createElement('div')
      rl.className = 'dsh-live-swarm-rl'
      rl.innerHTML = '<i></i>'
      overlay.appendChild(rt)
      overlay.appendChild(rl)
      document.documentElement.appendChild(overlay)
    }

    function makeSite(i) {
      var g = document.createElement('div')
      g.className = 'dsh-live-site'
      g.innerHTML =
        '<div class="dsh-live-swarm-box"><i class="tl"></i><i class="tr"></i><i class="bl"></i><i class="br"></i></div>' +
        '<div class="dsh-live-swarm-badge"></div>' +
        '<div class="dsh-live-swarm-caret"></div>' +
        '<div class="dsh-live-swarm-cur"><svg width="14" height="20" viewBox="0 0 14 20"><path d="M4 2v16M1 2h6M1 18h6" fill="none" stroke="#38bdf8" stroke-width="1.8" stroke-linecap="round"/></svg><b>AI ' + (i + 1) + '</b></div>'
      overlay.appendChild(g)
      return {
        root: g,
        box: g.querySelector('.dsh-live-swarm-box'),
        badge: g.querySelector('.dsh-live-swarm-badge'),
        caret: g.querySelector('.dsh-live-swarm-caret'),
        cur: g.querySelector('.dsh-live-swarm-cur')
      }
    }

    function writeHead(el) {
      try {
        var w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null)
        var last = null
        while (w.nextNode()) {
          if (w.currentNode.nodeValue.replace(/\\s+/g, '') !== '') last = w.currentNode
        }
        if (last === null) return null
        var range = document.createRange()
        range.selectNodeContents(last)
        range.collapse(false)
        var rects = range.getClientRects()
        var rr = rects.length > 0 ? rects[rects.length - 1] : range.getBoundingClientRect()
        return { x: rr.right, y: rr.top + rr.height / 2 }
      } catch (e) {
        return null
      }
    }

    function step() {
      var writing = document.documentElement.hasAttribute('data-dsh-live-writing')
      var els = writing ? document.querySelectorAll('[data-live-focus]') : []
      if (els.length === 0) {
        if (overlay && overlay.style.display !== 'none') overlay.style.display = 'none'
        return
      }
      if (!overlay) build()
      overlay.style.display = ''
      tick++

      while (sites.length < els.length) sites.push(makeSite(sites.length))

      var x0 = 1e9
      var x1 = -1e9
      var y0 = 1e9
      var y1 = -1e9

      for (var i = 0; i < sites.length; i++) {
        var s = sites[i]
        if (i >= els.length) {
          s.root.style.display = 'none'
          continue
        }
        var el = els[i]
        var r = el.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) {
          s.root.style.display = 'none'
          continue
        }
        s.root.style.display = ''

        var W = Math.round(r.width)
        var H = Math.round(r.height)
        s.box.style.left = r.left + 'px'
        s.box.style.top = r.top + 'px'
        s.box.style.width = W + 'px'
        s.box.style.height = H + 'px'

        s.badge.textContent = W + ' × ' + H
        s.badge.style.left = Math.max(0, Math.min(window.innerWidth - 90, r.left)) + 'px'
        s.badge.style.top = Math.min(window.innerHeight - 24, r.bottom + 8) + 'px'

        var head = writeHead(el)
        if (head === null) head = { x: r.left + 24, y: r.top + 20 }
        s.caret.style.left = (head.x - 1) + 'px'
        s.caret.style.top = (head.y - 9) + 'px'
        s.cur.style.transform = 'translate(' + Math.round(head.x + 2) + 'px,' + Math.round(head.y - 10) + 'px)'

        if (r.left < x0) x0 = r.left
        if (r.right > x1) x1 = r.right
        if (r.top < y0) y0 = r.top
        if (r.bottom > y1) y1 = r.bottom
      }

      if (x1 < x0) {
        rt.firstChild.style.width = '0px'
        rl.firstChild.style.height = '0px'
      } else {
        x0 = Math.max(0, x0)
        x1 = Math.min(window.innerWidth, x1)
        y0 = Math.max(0, y0)
        y1 = Math.min(window.innerHeight, y1)
        rt.firstChild.style.left = x0 + 'px'
        rt.firstChild.style.width = Math.max(0, x1 - x0) + 'px'
        rl.firstChild.style.top = y0 + 'px'
        rl.firstChild.style.height = Math.max(0, y1 - y0) + 'px'
      }
    }

    window.setInterval(step, 100)
  } catch (e) {}
})();
</script>`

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
  const inject = RELOAD_SCRIPT + '\n' + FOCUS_SCRIPT + '\n' + LIVE_GEN_SCRIPT + '\n' + SWARM_SCRIPT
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
        html = fs.readFileSync(filePath, 'utf8')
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
