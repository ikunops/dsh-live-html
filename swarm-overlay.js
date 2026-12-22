/**
 * dsh-live-swarm overlay —— 让 dsh-live-html 的“实时镜像”长出光标集群
 *
 * 被 dsh-live-html 注入到每个附着的页面里，与 LIVE_GEN_SCRIPT 并肩运行：
 *   - LIVE_GEN_SCRIPT 负责每 70ms 把磁盘上的半截 HTML 镜像成真实 DOM；
 *   - 本脚本只观察 DOM 的真实增量（MutationObserver + 前后快照对比），
 *     谁是新出现的元素、谁的文字正在变长，才给谁派光标。
 *
 * 行为：
 *   1. layout 光标拉出测量框，边拉边显示「宽 × 高」，写完闪一下收工；
 *   2. 标题（h1–h6）由 I 形光标逐字敲出，副本只活在覆盖层，不动页面原文；
 *   3. 大视觉块（img/svg/hero-art/card-art…）由下扫线从上到下揭开；
 *   4. 同一行/同一列的元素自动拉出对齐参考线并显示偏差值；
 *   5. live-gen 结束时所有光标先向页面中心聚拢，再交回 live-html 刷新成品。
 *
 * 光标层挂在 <html> 上（documentElement），不在 <body> 里，所以 LIVE_GEN
 * 每次整块替换 body.innerHTML 时不会把自己冲掉。
 */
(function () {
  'use strict';
  if (window.__dshLiveSwarm) return;
  window.__dshLiveSwarm = true;

  var QUIET_MS = 760;         // 1× 速度下元素静默多久算“写完”
  var FINISH_FLASH_MS = 360;
  var BASE_TYPE_CHAR_MS = 68; // 1× 速度下逐字间隔（默认 2× → 34ms/字）
  var BASE_TYPE_HOLD_MS = 420;
  var BASE_SWEEP_MS = 4200;   // 1× 速度下视觉扫描时长
  var BASE_GUIDE_DRAW_MS = 460;
  var GUIDE_HOLD_MS = 1000;
  var BASE_BOX_MS = 560;
  var GATHER_MS = 680;        // 收尾光标聚拢时长
  var state = { concurrency: 6, speed: 2 };
  var finishedFlag = '__dsh_swarm_finished__';
  function d(ms) { return Math.max(12, ms / state.speed); }

  var ROLE_DEF = {
    layout: { color: '#FF5A5F', tool: 'cross', prefix: 'layout' },
    align:  { color: '#F59E0B', tool: 'pen',   prefix: 'align'  },
    copy:   { color: '#3B82F6', tool: 'ibeam', prefix: 'copy' },
    ui:     { color: '#10B981', tool: 'cross', prefix: 'ui' },
    media:  { color: '#EC4899', tool: 'arrow', prefix: 'media' }
  };

  var LAYOUT = ['header', 'footer', 'main', 'nav', 'section', 'article', 'aside', 'form', 'ul', 'ol', 'li', 'div', 'figure', 'table', 'thead', 'tbody', 'tr'];
  var LAYOUT_TAGS = ['header', 'footer', 'main', 'nav', 'section', 'article', 'aside', 'form', 'table', 'figure', 'ul', 'ol'];
  var LAYOUT_CLASS = /(^|\s)((?:[\w-]*-)?(?:card|panel|box|container|row|grid|col|band)|metric|stat|feature|toolbar|banner)(\s|$)/i;
  var COPY = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'a', 'button', 'label', 'blockquote', 'pre', 'span', 'strong', 'em', 'b', 'i', 'small', 'code', 'time', 'figcaption', 'summary', 'dt', 'dd', 'th', 'td', 'legend', 'caption', 'output'];
  var UI = ['input', 'select', 'textarea', 'progress', 'meter'];
  var MEDIA = ['img', 'svg', 'video', 'canvas', 'picture'];
  var INLINE_COPY = ['span', 'strong', 'em', 'b', 'i', 'small', 'code', 'time', 'a', 'label', 'abbr', 'mark', 'kbd', 's', 'u', 'sub', 'sup'];
  var TYPABLE = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p'];
  var SKIP_TAGS = ['script', 'style', 'noscript', 'template', 'br', 'wbr', 'hr', 'meta', 'link', 'source', 'track', 'title', 'option', 'optgroup', 'path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'g', 'defs', 'stop', 'use', 'ellipse', 'clippath', 'lineargradient', 'radialgradient', 'mask', 'symbol', 'filter', 'fegaussianblur', 'feoffset', 'femerge', 'femergenode', 'feblend', 'fecolormatrix', 'animate', 'animatetransform'];
  var VISUAL_CLASS = /(hero-art|hero-image|hero-visual|hero-media|visual|illustration|artwork|card-art|product-art|mockup|cover-art)/i;

  function inList(list, tag) { return list.indexOf(tag) >= 0; }
  function roleFor(tag) {
    if (inList(LAYOUT, tag)) return 'layout';
    if (inList(COPY, tag)) return 'copy';
    if (inList(UI, tag)) return 'ui';
    if (inList(MEDIA, tag)) return 'media';
    return null;
  }

  var ICONS = {
    arrow: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M4 2.2 4 19.4l4.8-4.4 3.1 6.8 3-1.4-3-6.6 6.4.1L4 2.2z" fill="var(--c,#EC4899)" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>',
    cross: '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M12 2v6.4M12 15.6V22M2 12h6.4M15.6 12H22" stroke="var(--c,#FF5A5F)" stroke-width="2.4" stroke-linecap="round"/><circle cx="12" cy="12" r="2.6" fill="#fff" stroke="var(--c,#FF5A5F)" stroke-width="1.8"/></svg>',
    ibeam: '<svg viewBox="0 0 24 24" width="18" height="20"><path d="M7 4h10M7 20h10M12 4v16" stroke="var(--c,#3B82F6)" stroke-width="2.4" stroke-linecap="round"/></svg>',
    pen:   '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M4 20l3.2-1 11-11-2.2-2.2-11 11L4 20z" fill="var(--c,#F59E0B)" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/><path d="M14.8 7 17 9.2" stroke="#fff" stroke-width="1.2"/></svg>'
  };

  var CSS = [
    '.dshsw-layer{position:fixed;inset:0;z-index:2147482500;pointer-events:none;overflow:hidden;font-family:"Noto Sans SC","PingFang SC","Microsoft YaHei",system-ui,sans-serif}',
    '.dshsw-layer *{box-sizing:border-box}',
    '.dshsw-cursor{position:fixed;left:0;top:0;z-index:2147482475;display:flex;align-items:flex-start;gap:5px;will-change:transform;opacity:0;transition:opacity .22s ease;pointer-events:none}',
    '.dshsw-ico{display:block;line-height:0}',
    '.dshsw-ico svg{display:block;filter:drop-shadow(0 2px 4px rgba(20,12,4,.32))}',
    '.dshsw-tag{font-family:"Cascadia Code","JetBrains Mono",Consolas,ui-monospace,monospace;font-size:10px;font-weight:600;letter-spacing:.01em;line-height:1.4;color:#fff;background:var(--c);padding:2px 6px;border-radius:6px;margin-top:13px;white-space:nowrap;box-shadow:0 4px 10px -4px rgba(0,0,0,.35)}',
    '.dshsw-box{position:fixed;border:1.6px solid;pointer-events:none;opacity:1;transition:opacity .3s ease;z-index:2147482440}',
    '.dshsw-badge{position:fixed;left:0;top:0;font-family:"Cascadia Code","JetBrains Mono",Consolas,ui-monospace,monospace;font-size:10.5px;font-weight:600;line-height:1.5;color:#fff;padding:2px 7px;border-radius:6px;pointer-events:none;white-space:nowrap;box-shadow:0 4px 10px -4px rgba(0,0,0,.4);opacity:1;transition:opacity .3s ease;z-index:2147482442}',
    '.dshsw-type-clone{pointer-events:none!important;margin:0!important;z-index:2147482450!important;overflow:visible!important;max-height:none!important}',
    '.dshsw-sweep{position:fixed;height:2px;pointer-events:none;z-index:2147482460;opacity:1;transition:opacity .25s ease;background:linear-gradient(90deg,rgba(236,72,153,0),rgba(236,72,153,.95) 16%,rgba(255,255,255,.96) 50%,rgba(236,72,153,.95) 84%,rgba(236,72,153,0));box-shadow:0 0 18px 3px rgba(236,72,153,.55)}',
    '.dshsw-sweep::after{content:"";position:absolute;left:0;right:0;top:1px;height:44px;background:linear-gradient(180deg,rgba(236,72,153,.16),rgba(236,72,153,0));pointer-events:none}',
    '.dshsw-guide{position:fixed;pointer-events:none;z-index:2147482430;opacity:0;transition:opacity .2s ease;filter:drop-shadow(0 0 5px rgba(56,189,248,.6))}',
    '.dshsw-guide.h{height:1px;background:repeating-linear-gradient(90deg,rgba(56,189,248,.96) 0 6px,transparent 6px 11px)}',
    '.dshsw-guide.v{width:1px;background:repeating-linear-gradient(180deg,rgba(56,189,248,.96) 0 6px,transparent 6px 11px)}',
    '.dshsw-guide-tag{position:fixed;pointer-events:none;z-index:2147482432;opacity:0;transition:opacity .2s ease;font-family:"Cascadia Code","JetBrains Mono",Consolas,ui-monospace,monospace;font-size:9.5px;font-weight:600;line-height:1.45;color:#0b1220;background:#7DD3FC;border-radius:4px;padding:1px 5px;white-space:nowrap;box-shadow:0 4px 10px -4px rgba(0,0,0,.45)}',
    '.dshsw-gather{position:fixed;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;border:2px solid rgba(237,233,218,.86);box-shadow:0 0 0 6px rgba(201,241,88,.14),0 0 24px rgba(201,241,88,.45);pointer-events:none;z-index:2147482470;animation:dshswGatherPulse .68s ease-out forwards}',
    '@keyframes dshswGatherPulse{0%{transform:scale(1.8);opacity:0}28%{opacity:1}100%{transform:scale(.25);opacity:0}}',
    '.dshsw-hud{position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:2147482600;display:none;align-items:center;gap:9px;padding:8px 15px 8px 12px;border-radius:999px;background:rgba(24,22,18,.94);color:#fff;font-family:"Noto Sans SC","PingFang SC","Microsoft YaHei",system-ui,sans-serif;font-size:12px;font-weight:600;line-height:1.4;letter-spacing:.02em;pointer-events:none;box-shadow:0 14px 30px -12px rgba(0,0,0,.6);white-space:nowrap;max-width:calc(100vw - 18px);overflow:hidden}',
    'html[data-dsh-live-writing] .dshsw-hud{display:flex}',
    'html[data-dsh-live-writing] .dsh-live-hud{display:none!important}',
    '.dshsw-hud i.dot{width:8px;height:8px;border-radius:50%;background:#FFB020;flex:none}',
    '.dshsw-hud.hot i.dot{background:#3AD07F;animation:dshswBlink 1s ease-in-out infinite}',
    '.dshsw-hud b{font-weight:700;color:#fff}',
    '.dshsw-hud .dshsw-hud-meta{color:rgba(255,255,255,.72);font-weight:500;font-size:11.5px}',
    '.dshsw-hud .dshsw-bar{position:relative;width:66px;height:3px;border-radius:99px;background:rgba(255,255,255,.16);overflow:hidden;flex:none}',
    '.dshsw-hud .dshsw-bar em{position:absolute;left:0;top:0;bottom:0;width:42%;border-radius:99px;background:linear-gradient(90deg,#FF6B3D,#FFB020);animation:dshswBar 1.2s ease-in-out infinite}',
    '.dshsw-hud .dshsw-count{font-family:"Cascadia Code","JetBrains Mono",Consolas,ui-monospace,monospace;font-size:11px;font-weight:500;color:rgba(255,255,255,.78)}',
    '@keyframes dshswBar{0%{transform:translateX(-110%)}100%{transform:translateX(280%)}}',
    '@keyframes dshswBlink{0%,100%{opacity:1}50%{opacity:.25}}',
    '.dshsw-ripple{position:fixed;width:22px;height:22px;margin:-11px 0 0 -11px;border:2px solid;border-radius:50%;pointer-events:none;z-index:2147482465;animation:dshswRipple .58s ease-out forwards}',
    '@keyframes dshswRipple{0%{transform:scale(.3);opacity:.9}100%{transform:scale(2.1);opacity:0}}',
    '.dshsw-dock{position:fixed;right:14px;bottom:14px;z-index:2147482620;display:none;align-items:center;gap:4px;padding:5px 8px;border-radius:14px;background:rgba(255,255,255,.94);border:1px solid rgba(25,23,20,.12);box-shadow:0 12px 30px -14px rgba(0,0,0,.45);font-family:"Noto Sans SC","PingFang SC","Microsoft YaHei",system-ui,sans-serif;font-size:11px;color:#191714;pointer-events:auto;white-space:nowrap;backdrop-filter:blur(10px)}',
    'html[data-dsh-live-writing] .dshsw-dock{display:flex}',
    '.dshsw-dock .dshsw-lab{color:#8a8478;font-weight:600;padding:0 2px}',
    '.dshsw-dock button{appearance:none;border:0;background:transparent;color:#5f5a52;font:inherit;font-weight:600;min-width:24px;height:24px;padding:0 7px;border-radius:999px;cursor:pointer;pointer-events:auto;line-height:1}',
    '.dshsw-dock button:hover{background:rgba(25,23,20,.07)}',
    '.dshsw-dock button.active{background:#191714;color:#fff}',
    '.dshsw-dock .dshsw-sep{width:1px;height:14px;background:rgba(25,23,20,.12);flex:none;margin:0 2px}',
    '.dshsw-stamp{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%) scale(.78);z-index:2147482650;display:flex;align-items:center;gap:9px;padding:14px 24px;border-radius:999px;background:#191714;color:#fff;font-family:"Noto Sans SC","PingFang SC","Microsoft YaHei",system-ui,sans-serif;font-size:15px;font-weight:700;letter-spacing:.03em;box-shadow:0 22px 50px -18px rgba(0,0,0,.6);pointer-events:none;opacity:0;transition:opacity .24s ease, transform .24s cubic-bezier(.2,1.4,.4,1)}',
    '.dshsw-stamp.in{opacity:1;transform:translate(-50%,-50%) scale(1)}',
    '.dshsw-stamp i{width:24px;height:24px;border-radius:50%;background:#3AD07F;display:grid;place-items:center;flex:none}',
    '.dshsw-stamp i svg{display:block}',
    '.dshsw-toast{position:fixed;left:50%;bottom:28px;transform:translate(-50%,12px);z-index:2147482650;display:flex;align-items:center;gap:8px;padding:10px 18px;border-radius:999px;background:rgba(25,23,20,.93);color:#fff;font-family:"Noto Sans SC","PingFang SC","Microsoft YaHei",system-ui,sans-serif;font-size:12px;font-weight:600;letter-spacing:.02em;box-shadow:0 16px 34px -14px rgba(0,0,0,.55);pointer-events:none;white-space:nowrap;max-width:calc(100vw - 20px);overflow:hidden;text-overflow:ellipsis;opacity:0;transition:opacity .25s ease, transform .25s ease}',
    '.dshsw-toast.in{opacity:1;transform:translate(-50%,0)}',
    '.dshsw-toast b{color:#3AD07F;font-weight:700}'
  ].join('');

  var layer = null, hud = null, hudTxt = null, hudMeta = null, hudTitle = null, hudCount = null, dock = null;
  var pool = new Map();       // key -> rec（在岗光标）
  var queue = [];             // 待开工的 key
  var queued = new Set();
  var seen = new Map();       // key -> { direct, total, el, role }
  var seqByRole = {};
  var lastHud = '';
  var booted = false;
  var lastFrameT = 0;

  var typers = new Map();     // key -> 逐字标题状态
  var sweepers = new Map();   // key -> 视觉扫描状态
  var sweepDone = new Set();
  var guidesDone = new Set();
  var activeGuides = [];
  var gathering = false;
  var gatherStart = 0;
  var gatherPoint = null;
  var gatherDone = null;
  var gatherRing = null;
  var settledCount = 0;
  var activePens = 0;

  function isWriting() {
    return document.documentElement.hasAttribute('data-dsh-live-writing');
  }
  function now() { return performance.now(); }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function hexA(hex, a) {
    var n = parseInt(hex.slice(1), 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
  }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function easeInOut(p) { return p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2; }

  /* ---------- 样式 / 图层（挂在 documentElement，不进 body） ---------- */
  function ensureStyle() {
    if (document.getElementById('dshsw-style')) return;
    var st = document.createElement('style');
    st.id = 'dshsw-style';
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }
  function syncDock() {
    if (!dock) return;
    var bs = dock.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) {
      var b = bs[i];
      var on = b.hasAttribute('data-conc')
        ? Number(b.getAttribute('data-conc')) === state.concurrency
        : Number(b.getAttribute('data-spd')) === state.speed;
      b.classList.toggle('active', on);
    }
  }
  function mount() {
    ensureStyle();
    if (!layer || !layer.isConnected) {
      layer = document.createElement('div');
      layer.className = 'dshsw-layer';
      layer.id = 'dshsw-layer';
      document.documentElement.appendChild(layer);
    }
    if (!hud || !hud.isConnected) {
      hud = document.createElement('div');
      hud.className = 'dshsw-hud';
      hud.innerHTML = '<i class="dot"></i><b class="dshsw-hud-title">施工中</b><span class="dshsw-hud-meta">活跃光标 0</span><span class="dshsw-bar"><em></em></span><span class="dshsw-count">0 项</span>';
      hudTitle = hud.querySelector('.dshsw-hud-title');
      hudMeta = hud.querySelector('.dshsw-hud-meta');
      hudCount = hud.querySelector('.dshsw-count');
      document.documentElement.appendChild(hud);
    }
    if (!dock || !dock.isConnected) {
      dock = document.createElement('div');
      dock.className = 'dshsw-dock';
      dock.innerHTML = '<span class="dshsw-lab">并发</span>' +
        '<button type="button" data-conc="1">1</button>' +
        '<button type="button" data-conc="3">3</button>' +
        '<button type="button" data-conc="6">6</button>' +
        '<span class="dshsw-sep"></span>' +
        '<span class="dshsw-lab">速度</span>' +
        '<button type="button" data-spd="1">1×</button>' +
        '<button type="button" data-spd="2">2×</button>' +
        '<button type="button" data-spd="3">3×</button>';
      dock.addEventListener('click', function (ev) {
        var b = ev.target && ev.target.closest ? ev.target.closest('button') : null;
        if (!b) return;
        ev.stopPropagation();
        if (b.hasAttribute('data-conc')) state.concurrency = Number(b.getAttribute('data-conc'));
        else if (b.hasAttribute('data-spd')) state.speed = Number(b.getAttribute('data-spd'));
        syncDock();
        pumpQueue(now());
        updateHud(true);
      });
      dock.addEventListener('mousedown', function (ev) { ev.stopPropagation(); });
      document.documentElement.appendChild(dock);
    }
    syncDock();
  }

  /* ---------- 目标位置 ---------- */
  function caretTarget(el) {
    try {
      var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
      var last = null;
      while (walker.nextNode()) {
        if (walker.currentNode.nodeValue && walker.currentNode.nodeValue.replace(/\s+/g, '') !== '') last = walker.currentNode;
      }
      if (last) {
        var len = last.nodeValue.length;
        var range = document.createRange();
        range.setStart(last, Math.max(0, len - 1));
        range.setEnd(last, len);
        var rr = range.getBoundingClientRect();
        if (rr && (rr.left || rr.top || rr.width || rr.height)) return { x: rr.right + 2, y: rr.bottom - 1 };
      }
    } catch (e) {}
    return null;
  }
  function sweepProgress(sw, t) {
    return easeInOut(clamp((t - sw.start) / Math.max(1, sw.end - sw.start), 0, 1));
  }
  function targetFor(rec) {
    var el = rec.el;
    if (!el || !el.isConnected) return null;
    var r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return null;
    if (rec.role === 'copy') {
      var ty = typers.get(rec.key);
      if (ty) {
        if (ty.started && ty.clone && ty.clone.isConnected) {
          var tc = caretTarget(ty.clone);
          if (tc && tc.x >= -20 && tc.x <= innerWidth + 30 && tc.y >= -10 && tc.y <= innerHeight + 30) return tc;
        }
        return { x: r.left + Math.min(24, r.width * 0.2), y: clamp(r.top + r.height * 0.72, 10, innerHeight - 10) };
      }
      var c = caretTarget(el);
      if (c && c.x >= 0 && c.x <= innerWidth + 30 && c.y >= -10 && c.y <= innerHeight + 30) return c;
      return { x: r.left + Math.min(28, r.width * 0.4), y: r.top + Math.min(18, Math.max(8, r.height * 0.5)) };
    }
    if (rec.role === 'layout') {
      if (rec.boxEl) {
        var bp = rec.measureStarted ? easeInOut(clamp((now() - rec.measureT) / d(BASE_BOX_MS), 0, 1)) : 0;
        return {
          x: clamp(r.left - 3 + (r.width + 6) * bp, 10, innerWidth - 10),
          y: clamp(r.top - 3 + (r.height + 6) * bp, 24, innerHeight - 14)
        };
      }
      return { x: Math.min(r.right, innerWidth - 22) - 10, y: clamp(r.bottom, 46, innerHeight - 18) - 6 };
    }
    if (rec.role === 'ui') {
      if (rec.boxEl) {
        var up = rec.measureStarted ? easeInOut(clamp((now() - rec.measureT) / d(BASE_BOX_MS), 0, 1)) : 0;
        return {
          x: clamp(r.left - 3 + (r.width + 6) * up, 10, innerWidth - 10),
          y: clamp(r.top - 3 + (r.height + 6) * up, 24, innerHeight - 14)
        };
      }
      return { x: r.left + Math.min(Math.max(r.width * 0.5, 12), 34), y: r.top + r.height * 0.5 + 4 };
    }
    var sw = sweepers.get(rec.key);
    if (sw && sw.el === el) {
      if (!sw.armed) return { x: r.left + 24, y: clamp(r.top + 10, 28, innerHeight - 18) };
      var p = sweepProgress(sw, now());
      return { x: r.left + 24 + Math.sin(p * 10) * 6, y: clamp(r.top + r.height * p, 30, innerHeight - 20) };
    }
    return { x: r.left + r.width * 0.72, y: clamp(r.top + r.height * 0.6, 30, innerHeight - 20) };
  }

  /* ---------- 视觉块识别：img/svg/大图容器 + hero-art/card-art 等 ---------- */
  function isVisualMarker(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = (el.tagName || '').toLowerCase();
    var cls = typeof el.className === 'string' ? el.className : '';
    return inList(MEDIA, tag) || VISUAL_CLASS.test(cls);
  }
  function isVisualContainer(el) {
    if (!isVisualMarker(el)) return false;
    if (el.closest && el.closest('.dshsw-layer,.dshsw-hud,.dsh-live-hud')) return false;
    for (var a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      if (isVisualMarker(a)) return false;
    }
    var r = el.getBoundingClientRect();
    return r.width >= 120 && r.height >= 110;
  }
  function isInsideVisual(el) {
    for (var p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      if (isVisualMarker(p)) return true;
    }
    return false;
  }
  function hasCopyAncestor(el) {
    for (var p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      var t = (p.tagName || '').toLowerCase();
      if (inList(COPY, t)) return true;
    }
    return false;
  }
  var GROUP_CHILD_TAGS = ['span', 'strong', 'em', 'b', 'i', 'small', 'code', 'time', 'output', 'a', 'label', 'dt', 'dd', 'abbr', 'mark', 'kbd', 's', 'u', 'sub', 'sup'];
  function isTextGroupCandidate(el) {
    if (!el || el.nodeType !== 1) return false;
    if ((el.tagName || '').toLowerCase() !== 'div') return false;
    if (el.closest && el.closest('.dshsw-layer,.dshsw-hud,.dsh-live-hud')) return false;
    if (isInsideVisual(el)) return false;
    var cls = typeof el.className === 'string' ? el.className : '';
    if (LAYOUT_CLASS.test(cls)) return false;
    if (el.getAttribute('role') === 'button') return false;
    var txt = el.textContent ? el.textContent.replace(/\s+/g, '') : '';
    if (!txt) return false;
    var kids = el.children;
    if (!kids.length) return false;
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      var ct = (c.tagName || '').toLowerCase();
      if (!inList(GROUP_CHILD_TAGS, ct)) return false;
      if (c.getAttribute('role') === 'button') return false;
    }
    return true;
  }

  /* ---------- 测量框：下拉 + 实时宽高 ---------- */
  function createMeasure(rec, el, t) {
    if (!layer || !el) return;
    var r = el.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return;
    var box = document.createElement('div');
    box.className = 'dshsw-box';
    box.style.borderColor = hexA(rec.color, 0.92);
    box.style.background = hexA(rec.color, 0.06);
    box.style.borderRadius = Math.min(12, r.height / 2 + 2) + 'px';
    box.style.opacity = '1';
    layer.appendChild(box);
    var bd = document.createElement('div');
    bd.className = 'dshsw-badge';
    bd.style.background = rec.color;
    bd.textContent = '0 × 0';
    layer.appendChild(bd);
    rec.boxEl = box;
    rec.badgeEl = bd;
    rec.measureT = 0;
    rec.measureStarted = false;
    rec.measureDone = false;
  }
  function updateMeasure(rec, t, final) {
    if (!rec.boxEl || !rec.el || !rec.el.isConnected) return;
    var r = rec.el.getBoundingClientRect();
    var visible = r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
    if (!visible) {
      rec.boxEl.style.display = 'none';
      if (rec.badgeEl) rec.badgeEl.style.display = 'none';
      return;
    }
    rec.boxEl.style.display = 'block';
    if (rec.badgeEl) rec.badgeEl.style.display = 'block';
    var p = final ? 1 : (rec.measureStarted ? easeInOut(clamp((t - rec.measureT) / d(BASE_BOX_MS), 0, 1)) : 0);
    rec.boxEl.style.opacity = p > 0 ? '1' : '0';
    if (rec.badgeEl) rec.badgeEl.style.opacity = p > 0 ? '1' : '0';
    var w = r.width * p;
    var h = r.height * p;
    var x = r.left - 3;
    var y = r.top - 3;
    rec.boxEl.style.left = x + 'px';
    rec.boxEl.style.top = y + 'px';
    rec.boxEl.style.width = (w + 6) + 'px';
    rec.boxEl.style.height = (h + 6) + 'px';
    if (rec.badgeEl) {
      rec.badgeEl.textContent = Math.round(w) + ' × ' + Math.round(h);
      var bx = clamp(r.left + w + 6, 6, innerWidth - 82);
      var by = clamp(r.top + h + 6, 6, innerHeight - 24);
      rec.badgeEl.style.transform = 'translate(' + bx.toFixed(1) + 'px,' + by.toFixed(1) + 'px)';
    }
  }
  function fadeMeasure(rec) {
    if (rec.boxEl) {
      var box = rec.boxEl, bd = rec.badgeEl;
      requestAnimationFrame(function () {
        if (box) box.style.opacity = '0';
        if (bd) bd.style.opacity = '0';
      });
      setTimeout(function () {
        if (box && box.parentNode) box.parentNode.removeChild(box);
        if (bd && bd.parentNode) bd.parentNode.removeChild(bd);
      }, FINISH_FLASH_MS + 80);
      rec.boxEl = null;
      rec.badgeEl = null;
    }
  }
  function removeMeasure(rec) {
    if (rec.boxEl && rec.boxEl.parentNode) rec.boxEl.parentNode.removeChild(rec.boxEl);
    if (rec.badgeEl && rec.badgeEl.parentNode) rec.badgeEl.parentNode.removeChild(rec.badgeEl);
    rec.boxEl = null;
    rec.badgeEl = null;
  }

  /* ---------- 逐字标题：覆盖层副本，不污染页面原文 ---------- */
  var TYPE_PROPS = ['display', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontStretch', 'fontVariant', 'lineHeight', 'letterSpacing', 'wordSpacing', 'color', 'textAlign', 'textTransform', 'textDecorationLine', 'textDecorationColor', 'whiteSpace', 'wordBreak', 'overflowWrap', 'textIndent', 'verticalAlign'];
  var BOX_PROPS = ['backgroundColor', 'backgroundImage', 'backgroundSize', 'backgroundPosition', 'backgroundRepeat', 'backgroundClip', 'webkitBackgroundClip', 'webkitTextFillColor', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor', 'borderTopLeftRadius', 'borderTopRightRadius', 'borderBottomLeftRadius', 'borderBottomRightRadius', 'boxShadow', 'backdropFilter', 'filter', 'opacity', 'width', 'height', 'minWidth', 'minHeight', 'flexGrow', 'flexShrink', 'flexBasis', 'flexDirection', 'justifyContent', 'alignItems', 'flexWrap', 'gap', 'rowGap', 'columnGap'];
  function copyStyleTree(src, dst, root) {
    if (!src || !dst) return;
    var cs;
    try { cs = getComputedStyle(src); } catch (e) { return; }
    for (var i = 0; i < TYPE_PROPS.length; i++) {
      try { dst.style[TYPE_PROPS[i]] = cs[TYPE_PROPS[i]]; } catch (e2) {}
    }
    for (var bp = 0; bp < BOX_PROPS.length; bp++) {
      try {
        var bv = cs.getPropertyValue(BOX_PROPS[bp]);
        if (bv) dst.style.setProperty(BOX_PROPS[bp], bv);
      } catch (e4) {}
    }
    if (root) {
      try {
        dst.style.paddingTop = cs.paddingTop;
        dst.style.paddingRight = cs.paddingRight;
        dst.style.paddingBottom = cs.paddingBottom;
        dst.style.paddingLeft = cs.paddingLeft;
        dst.style.boxSizing = 'border-box';
      } catch (e3) {}
    }
    var sc = src.children, dc = dst.children;
    for (var j = 0; j < sc.length && j < dc.length; j++) copyStyleTree(sc[j], dc[j], false);
  }
  function applyTypeProgress(ty) {
    var remain = Math.max(0, Math.floor(ty.shown));
    for (var i = 0; i < ty.nodes.length; i++) {
      var seg = ty.nodes[i];
      var take = clamp(remain - seg.start, 0, seg.full.length);
      var val = seg.full.slice(0, take);
      if (seg.node.nodeValue !== val) seg.node.nodeValue = val;
    }
  }
  function destroyTypeClone(ty) {
    if (ty.clone && ty.clone.parentNode) ty.clone.parentNode.removeChild(ty.clone);
    ty.clone = null;
    ty.nodes = [];
  }
  function buildTypeClone(key, el, ty) {
    var oldClone = ty.clone;
    var prevEl = ty.el;
    var clone = el.cloneNode(true);
    copyStyleTree(el, clone, true);
    clone.classList.add('dshsw-type-clone');
    clone.setAttribute('aria-hidden', 'true');
    clone.removeAttribute('data-live-focus');
    clone.removeAttribute('data-live-block');
    clone.removeAttribute('id');
    var idEls = clone.querySelectorAll('[id]');
    for (var ii = 0; ii < idEls.length; ii++) idEls[ii].removeAttribute('id');
    var r = el.getBoundingClientRect();
    clone.style.position = 'fixed';
    clone.style.left = r.left + 'px';
    clone.style.top = r.top + 'px';
    clone.style.width = r.width + 'px';
    clone.style.height = 'auto';
    clone.style.margin = '0';
    clone.style.opacity = '1';
    clone.style.visibility = 'visible';
    clone.style.pointerEvents = 'none';
    clone.style.maxHeight = 'none';
    clone.style.overflow = 'visible';
    clone.style.zIndex = '2147482450';
    var nodes = [];
    var w = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT, null);
    var total = 0;
    while (w.nextNode()) {
      var node = w.currentNode;
      var full = node.nodeValue || '';
      nodes.push({ node: node, full: full, start: total });
      total += full.length;
    }
    ty.el = el;
    ty.clone = clone;
    ty.nodes = nodes;
    ty.total = total;
    if (ty.shown > total) ty.shown = total;
    if (ty.target > total) ty.target = total;
    ty.doneAt = 0;
    try { el.style.visibility = 'hidden'; } catch (e) {}
    if (oldClone && oldClone.parentNode) oldClone.parentNode.removeChild(oldClone);
    if (layer) layer.appendChild(clone);
    else if (prevEl) {}
    applyTypeProgress(ty);
    positionClone(ty);
  }
  function positionClone(ty) {
    if (!ty.clone || !ty.el || !ty.el.isConnected) return;
    var r = ty.el.getBoundingClientRect();
    ty.clone.style.left = r.left + 'px';
    ty.clone.style.top = r.top + 'px';
    ty.clone.style.width = r.width + 'px';
  }
  function cleanupTyper(key) {
    var ty = typers.get(key);
    if (!ty) return;
    if (ty.el) { try { ty.el.style.visibility = ''; } catch (e) {} }
    destroyTypeClone(ty);
    typers.delete(key);
  }
  function charMsFor(ty) {
    return clamp(900 / Math.max(1, ty.target), 10, 68);
  }
  function finishAllTypers() {
    Array.from(typers.keys()).forEach(cleanupTyper);
  }
  function updateTypers(t, dt) {
    typers.forEach(function (ty, key) {
      if (!ty.el || !ty.el.isConnected) { cleanupTyper(key); return; }
      if (!ty.started) {
        var r0 = ty.el.getBoundingClientRect();
        if (r0.width < 1 || r0.height < 1) { cleanupTyper(key); return; }
        var rec0 = pool.get(key);
        if (!rec0) return;
        if (!ty.waitSince) ty.waitSince = t;
        rec0.lastActivity = t;
        var sx = r0.left + Math.min(24, r0.width * 0.2);
        var sy = clamp(r0.top + r0.height * 0.72, 10, innerHeight - 10);
        var dist = Math.abs(rec0.x - sx) + Math.abs(rec0.y - sy);
        if (dist <= 26 || t - ty.waitSince > d(1000)) ty.started = true;
        return;
      }
      if (ty.shown < ty.target) {
        ty.shown = Math.min(ty.target, ty.shown + dt / d(charMsFor(ty)));
        applyTypeProgress(ty);
        positionClone(ty);
        var rec = pool.get(key);
        if (rec) rec.lastActivity = t;
        if (ty.shown >= ty.target) ty.doneAt = t;
      } else if (ty.doneAt && t - ty.doneAt > d(BASE_TYPE_HOLD_MS)) {
        cleanupTyper(key);
      }
    });
  }

  /* ---------- 视觉扫描：从上到下揭开视觉块 ---------- */
  function startSweep(key, el, t) {
    if (!layer) mount();
    if (!layer) return;
    var line = document.createElement('div');
    line.className = 'dshsw-sweep';
    line.style.display = 'none';
    layer.appendChild(line);
    var sw = { key: key, el: el, start: 0, end: 0, armed: false, createdAt: t, line: line };
    sweepers.set(key, sw);
    try {
      el.style.clipPath = 'inset(0 0 100% 0)';
      el.style.webkitClipPath = 'inset(0 0 100% 0)';
    } catch (e) {}
  }
  function endSweep(sw, gone) {
    if (!sw) return;
    try {
      if (!gone && sw.el && sw.el.isConnected) {
        sw.el.style.clipPath = '';
        sw.el.style.webkitClipPath = '';
      }
    } catch (e) {}
    if (sw.line && sw.line.parentNode) sw.line.parentNode.removeChild(sw.line);
    if (sweepers.get(sw.key) === sw) sweepers.delete(sw.key);
    sweepDone.add(sw.key);
  }
  function endAllSweeps() {
    Array.from(sweepers.values()).forEach(function (sw) {
      try {
        if (sw.el && sw.el.isConnected) {
          sw.el.style.clipPath = '';
          sw.el.style.webkitClipPath = '';
        }
      } catch (e) {}
      if (sw.line && sw.line.parentNode) sw.line.parentNode.removeChild(sw.line);
    });
    sweepers.clear();
  }
  function updateSweeps(t) {
    sweepers.forEach(function (sw, key) {
      if (!sw.el || !sw.el.isConnected) { return; }
      var r = sw.el.getBoundingClientRect();
      if (!sw.armed) {
        try {
          sw.el.style.clipPath = 'inset(0 0 100% 0)';
          sw.el.style.webkitClipPath = 'inset(0 0 100% 0)';
        } catch (e) {}
        sw.line.style.display = 'none';
        var rec0 = pool.get(key);
        if (!rec0 || !rec0.el || !rec0.el.isConnected) return;
        rec0.lastActivity = t;
        var sx = r.left + 24;
        var sy = clamp(r.top + 10, 28, innerHeight - 18);
        var dist = Math.abs(rec0.x - sx) + Math.abs(rec0.y - sy);
        if (dist <= 28 || t - sw.createdAt > d(1400)) {
          sw.armed = true;
          sw.start = t;
          sw.end = t + d(BASE_SWEEP_MS);
        }
        return;
      }
      var p = sweepProgress(sw, t);
      var clip = p >= 1 ? '' : 'inset(0 0 ' + ((1 - p) * 100).toFixed(2) + '% 0)';
      try {
        sw.el.style.clipPath = clip;
        sw.el.style.webkitClipPath = clip;
      } catch (e) {}
      if (r.width > 0 && r.bottom > 0 && r.top < innerHeight) {
        sw.line.style.display = 'block';
        sw.line.style.left = r.left + 'px';
        sw.line.style.width = r.width + 'px';
        sw.line.style.top = (r.top + r.height * p - 1) + 'px';
        sw.line.style.opacity = p >= 1 ? '0' : '1';
      } else {
        sw.line.style.display = 'none';
      }
      if (p >= 1) endSweep(sw, false);
    });
  }

  /* ---------- 参考线对齐 ---------- */
  function removeGuide(entry) {
    if (!entry) return;
    if (entry.line && entry.line.parentNode) entry.line.parentNode.removeChild(entry.line);
    if (entry.tag && entry.tag.parentNode) entry.tag.parentNode.removeChild(entry.tag);
    if (entry.pen && entry.pen.parentNode) entry.pen.parentNode.removeChild(entry.pen);
    if (entry.penActive) {
      entry.penActive = false;
      activePens = Math.max(0, activePens - 1);
      updateHud(true);
    }
    var idx = activeGuides.indexOf(entry);
    if (idx >= 0) activeGuides.splice(idx, 1);
  }
  function clearGuides() {
    while (activeGuides.length) removeGuide(activeGuides[0]);
    activePens = 0;
    if (layer) {
      var olds = layer.querySelectorAll('.dshsw-guide,.dshsw-guide-tag,.dshsw-pen');
      for (var i = 0; i < olds.length; i++) if (olds[i].parentNode) olds[i].parentNode.removeChild(olds[i]);
    }
  }
  function createGuide(b) {
    if (!layer) return;
    while (activeGuides.length >= 2) removeGuide(activeGuides[0]);
    var line = document.createElement('div');
    line.className = 'dshsw-guide ' + b.axis;
    var tag = document.createElement('div');
    tag.className = 'dshsw-guide-tag';
    tag.textContent = b.label + ' · ' + Math.round(b.diff) + 'px';
    var sx, sy, ex, ey;
    if (b.axis === 'h') {
      line.style.left = b.x1 + 'px';
      line.style.top = b.val + 'px';
      line.style.width = Math.max(1, b.x2 - b.x1) + 'px';
      line.style.clipPath = 'inset(-3px 100% -3px 0)';
      tag.style.left = clamp(b.x1 + 4, 6, innerWidth - 110) + 'px';
      tag.style.top = clamp(b.val - 20, 6, innerHeight - 22) + 'px';
      sx = b.x1; sy = b.val; ex = b.x2; ey = b.val;
    } else {
      line.style.left = b.val + 'px';
      line.style.top = b.y1 + 'px';
      line.style.height = Math.max(1, b.y2 - b.y1) + 'px';
      line.style.clipPath = 'inset(0 -3px 100% -3px)';
      tag.style.left = clamp(b.val + 6, 6, innerWidth - 110) + 'px';
      tag.style.top = clamp(b.y1 + 2, 6, innerHeight - 22) + 'px';
      sx = b.val; sy = b.y1; ex = b.val; ey = b.y2;
    }
    line.style.opacity = '1';
    layer.appendChild(line);
    layer.appendChild(tag);

    var def = ROLE_DEF.align;
    seqByRole.align = (seqByRole.align || 0) + 1;
    var pen = document.createElement('div');
    pen.className = 'dshsw-cursor dshsw-pen';
    pen.style.setProperty('--c', def.color);
    pen.innerHTML = '<span class="dshsw-ico">' + ICONS.pen + '</span><span class="dshsw-tag">align-' + pad2(seqByRole.align) + '</span>';
    pen.style.opacity = '1';
    pen.style.transform = 'translate3d(' + sx.toFixed(1) + 'px,' + sy.toFixed(1) + 'px,0)';
    layer.appendChild(pen);
    activePens++;
    updateHud(true);

    var entry = { line: line, tag: tag, pen: pen, penActive: true };
    activeGuides.push(entry);
    var start = now();
    var drawMs = d(BASE_GUIDE_DRAW_MS);
    function finishDraw() {
      if (entry.pen === pen && pen.parentNode) pen.parentNode.removeChild(pen);
      entry.pen = null;
      if (entry.penActive) {
        entry.penActive = false;
        activePens = Math.max(0, activePens - 1);
        updateHud(true);
      }
      tag.style.opacity = '1';
      setTimeout(function () { removeGuide(entry); }, d(GUIDE_HOLD_MS));
    }
    function frame(t) {
      if (!line.isConnected) { removeGuide(entry); return; }
      var p = clamp((t - start) / drawMs, 0, 1);
      var e = easeInOut(p);
      if (b.axis === 'h') line.style.clipPath = 'inset(-3px ' + ((1 - e) * 100).toFixed(2) + '% -3px 0)';
      else line.style.clipPath = 'inset(0 -3px ' + ((1 - e) * 100).toFixed(2) + '% -3px)';
      var px = sx + (ex - sx) * e;
      var py = sy + (ey - sy) * e;
      pen.style.transform = 'translate3d(' + px.toFixed(1) + 'px,' + py.toFixed(1) + 'px,0)';
      if (p < 1) requestAnimationFrame(frame);
      else finishDraw();
    }
    requestAnimationFrame(frame);
  }
  function maybeGuide(rec, el) {
    if (guidesDone.has(rec.key)) return;
    if (!el || !el.parentElement) return;
    if (rec.role !== 'layout') return;
    if (el.closest && el.closest('.hero-art,.card-art,.jar,.dshsw-layer')) return;
    var r = el.getBoundingClientRect();
    if (r.width < 60 || r.height < 20) return;
    if (r.bottom < 0 || r.top > innerHeight) return;
    var parent = el.parentElement;
    var pr = parent.getBoundingClientRect();
    if (r.width >= pr.width * 0.9) return;
    var kids = parent.children;
    var best = null;
    for (var i = 0; i < kids.length; i++) {
      var sib = kids[i];
      if (sib === el || sib.nodeType !== 1) continue;
      var cs = getComputedStyle(sib);
      if (cs.position === 'absolute' || cs.position === 'fixed' || cs.display === 'none') continue;
      var sr = sib.getBoundingClientRect();
      if (sr.width < 20 || sr.height < 20) continue;
      var cands = [
        { axis: 'h', val: r.top, sv: sr.top, x1: Math.min(r.left, sr.left), x2: Math.max(r.right, sr.right), label: '顶对齐' },
        { axis: 'h', val: r.bottom, sv: sr.bottom, x1: Math.min(r.left, sr.left), x2: Math.max(r.right, sr.right), label: '底对齐' },
        { axis: 'v', val: r.left, sv: sr.left, y1: Math.min(r.top, sr.top), y2: Math.max(r.bottom, sr.bottom), label: '左对齐' },
        { axis: 'v', val: r.right, sv: sr.right, y1: Math.min(r.top, sr.top), y2: Math.max(r.bottom, sr.bottom), label: '右对齐' }
      ];
      for (var c = 0; c < cands.length; c++) {
        var cd = cands[c];
        var diff = Math.abs(cd.val - cd.sv);
        if (diff > 5) continue;
        var len = cd.axis === 'h' ? (cd.x2 - cd.x1) : (cd.y2 - cd.y1);
        if (len < 18 || len > 1500) continue;
        if (!best || diff < best.diff || (diff === best.diff && len < best.len)) {
          best = { axis: cd.axis, val: cd.val, x1: cd.x1, x2: cd.x2, y1: cd.y1, y2: cd.y2, label: cd.label, diff: diff, len: len };
        }
      }
    }
    if (!best) return;
    guidesDone.add(rec.key);
    createGuide(best);
  }

  /* ---------- 光标生命周期 ---------- */
  function createRipple(x, y, color) {
    if (!layer || x < 0 || y < 0 || x > innerWidth || y > innerHeight) return;
    var d = document.createElement('div');
    d.className = 'dshsw-ripple';
    d.style.left = x + 'px';
    d.style.top = y + 'px';
    d.style.borderColor = color;
    layer.appendChild(d);
    setTimeout(function () { if (d.parentNode) d.parentNode.removeChild(d); }, 600);
  }
  function spawn(key, el, t, role) {
    if (!layer) mount();
    var hash = key.lastIndexOf('#');
    var tag = hash >= 0 ? key.slice(0, hash) : key;
    role = role || roleFor(tag) || 'copy';
    var def = ROLE_DEF[role] || ROLE_DEF.copy;
    seqByRole[role] = (seqByRole[role] || 0) + 1;
    var name = def.prefix + '-' + pad2(seqByRole[role]);

    var cur = document.createElement('div');
    cur.className = 'dshsw-cursor';
    cur.style.setProperty('--c', def.color);
    cur.innerHTML = '<span class="dshsw-ico">' + ICONS[def.tool] + '</span><span class="dshsw-tag">' + name + '</span>';
    layer.appendChild(cur);

    var rec = {
      key: key, role: role, tag: tag, name: name, color: def.color,
      el: el, node: cur,
      x: innerWidth / 2 + (Math.random() - 0.5) * 72,
      y: innerHeight / 2 + (Math.random() - 0.5) * 56,
      tx: 0, ty: 0,
      lastActivity: t, born: t, tool: def.tool,
      boxEl: null, badgeEl: null, measureT: 0, measureStarted: false
    };
    if (role === 'layout' || role === 'ui') createMeasure(rec, el, t);
    maybeGuide(rec, el);
    var tg = targetFor(rec);
    if (tg) { rec.tx = tg.x; rec.ty = tg.y; }
    cur.style.transform = 'translate3d(' + rec.x.toFixed(1) + 'px,' + rec.y.toFixed(1) + 'px,0)';
    requestAnimationFrame(function () { if (cur.parentNode) cur.style.opacity = '1'; });
    pool.set(key, rec);
  }

  function finish(key, abrupt) {
    var rec = pool.get(key);
    if (!rec) return;
    pool.delete(key);
    cleanupTyper(key);
    if (!abrupt) settledCount++;
    var el = rec.el;
    if (!abrupt && el && el.isConnected && layer) {
      var r = el.getBoundingClientRect();
      if (r.width > 10 && r.height > 10 && r.bottom > 0 && r.top < innerHeight) {
        if (rec.boxEl) {
          updateMeasure(rec, now(), true);
          fadeMeasure(rec);
        } else if (rec.role === 'layout' || rec.role === 'ui') {
          var box = document.createElement('div');
          box.className = 'dshsw-box';
          box.style.left = (r.left - 3) + 'px';
          box.style.top = (r.top - 3) + 'px';
          box.style.width = (r.width + 6) + 'px';
          box.style.height = (r.height + 6) + 'px';
          box.style.borderColor = hexA(rec.color, .9);
          box.style.background = hexA(rec.color, .07);
          box.style.borderRadius = Math.min(12, r.height / 2 + 2) + 'px';
          layer.appendChild(box);
          var bd = document.createElement('div');
          bd.className = 'dshsw-badge';
          bd.style.background = rec.color;
          var bx = Math.min(r.left + r.width + 6, innerWidth - 86);
          var by = Math.min(r.bottom + 6, innerHeight - 24);
          bd.style.transform = 'translate(' + Math.max(6, bx) + 'px,' + Math.max(6, by) + 'px)';
          bd.textContent = Math.round(r.width) + ' × ' + Math.round(r.height);
          layer.appendChild(bd);
          requestAnimationFrame(function () { box.style.opacity = '0'; bd.style.opacity = '0'; });
          setTimeout(function () {
            if (box.parentNode) box.parentNode.removeChild(box);
            if (bd.parentNode) bd.parentNode.removeChild(bd);
          }, FINISH_FLASH_MS + 80);
        } else {
          removeMeasure(rec);
        }
      } else {
        removeMeasure(rec);
      }
    } else {
      removeMeasure(rec);
    }
    if (!abrupt) createRipple(rec.x + 6, rec.y + 8, rec.color);
    var node = rec.node;
    node.style.opacity = '0';
    setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 260);
  }

  function hardDrop() {
    finishAllTypers();
    endAllSweeps();
    clearGuides();
    if (layer) layer.innerHTML = '';
    pool.clear();
    queue.length = 0;
    queued.clear();
    seen = new Map();
    sweepers.clear();
    sweepDone = new Set();
    guidesDone = new Set();
    gathering = false;
    gatherDone = null;
    gatherPoint = null;
    gatherRing = null;
    settledCount = 0;
    activePens = 0;
    updateHud(true);
  }

  function updateHud(force) {
    if (!hud || !hudTitle) return;
    if (!isWriting()) { hud.className = 'dshsw-hud'; return; }
    var active = pool.size + activePens;
    var title = '施工中';
    var meta = active > 0 ? '活跃光标 ' + active : '等待页面结构…';
    var count = settledCount > 0 ? '已落位 ' + settledCount + ' 项' : '';
    var hot = active > 0;
    if (gathering) {
      title = '收尾校验中';
      meta = '光标聚拢';
      count = '';
      hot = true;
    }
    var sig = title + '|' + meta + '|' + count + '|' + (hot ? 1 : 0);
    if (!force && sig === lastHud) return;
    lastHud = sig;
    hudTitle.textContent = title;
    hudMeta.textContent = meta;
    if (hudCount) hudCount.textContent = count;
    hud.className = 'dshsw-hud' + (hot ? ' hot' : '');
  }

  function pumpQueue(t) {
    while (pool.size < state.concurrency && queue.length) {
      var key = queue.shift();
      if (!queued.has(key)) continue;
      queued.delete(key);
      var info = seen.get(key);
      if (!info || !info.el || !info.el.isConnected) continue;
      spawn(key, info.el, t, info.role);
    }
  }

  function touch(key, t) {
    var rec = pool.get(key);
    if (rec) { rec.lastActivity = t; return; }
    if (!queued.has(key)) { queued.add(key); queue.push(key); }
  }

  /* ---------- 核心：对比前后两次 DOM 快照，只认真实新增/增长 ---------- */
  function scan() {
    if (!booted) return;
    if (gathering) return;
    if (!isWriting() || !document.body) {
      if (pool.size || queue.length || seen.size || typers.size || sweepers.size) hardDrop();
      updateHud();
      return;
    }
    mount();
    var t = now();
    var els = document.body.querySelectorAll('*');
    var ordinals = {};
    var newSeen = new Map();
    var groupSet = new Set();
    var i, el, tag, ord, key;
    for (i = 0; i < els.length; i++) {
      if (isTextGroupCandidate(els[i])) groupSet.add(els[i]);
    }

    for (i = 0; i < els.length; i++) {
      el = els[i];
      tag = (el.tagName || '').toLowerCase();
      ord = ordinals[tag] || 0;
      ordinals[tag] = ord + 1;
      if (inList(SKIP_TAGS, tag)) continue;
      if (el.closest && el.closest('.dsh-live-hud,.dshsw-layer,.dshsw-hud')) continue;
      var isGroup = groupSet.has(el);
      var inGroup = false;
      if (!isGroup) {
        for (var gp = el.parentElement; gp && gp !== document.body; gp = gp.parentElement) {
          if (groupSet.has(gp)) { inGroup = true; break; }
        }
      }
      var role = roleFor(tag);
      var visual = isVisualContainer(el);
      if (visual) role = 'media';
      else if (inList(MEDIA, tag) && role === 'media') {
        var mr = el.getBoundingClientRect();
        if (mr.width < 64 || mr.height < 48) role = null;
      }
      if (isGroup) role = 'copy';
      if (!role) continue;
      if (isInsideVisual(el)) continue;
      if (inGroup) continue;
      var cls = typeof el.className === 'string' ? el.className : '';
      if (isGroup) {
        /* 文本组：整行交给一个 copy 任务，组内 inline 子元素不再单派光标 */
      } else if (tag === 'button' || el.getAttribute('role') === 'button' || /(^|\s)(?:btn|button|[\w-]*btn)(?:\s|-|$)/i.test(cls)) {
        role = 'ui';
      } else if (role === 'layout') {
        if (tag === 'div') {
          if (!LAYOUT_CLASS.test(cls)) role = null;
        } else if (!inList(LAYOUT_TAGS, tag)) {
          role = null;
        }
        if (role) {
          var lr = el.getBoundingClientRect();
          if (lr.width >= innerWidth * 0.7 && lr.height >= innerHeight * 0.42) role = null;
        }
      } else if (role === 'copy' && inList(INLINE_COPY, tag)) {
        if (hasCopyAncestor(el) || tag !== 'a') role = null;
      }
      if (!role) continue;

      var direct = 0, hasOwnText = false, n;
      for (n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) {
          direct += n.nodeValue.length;
          if (n.nodeValue.replace(/\s+/g, '') !== '') hasOwnText = true;
        }
      }
      if (inList(INLINE_COPY, tag) && !hasOwnText && role !== 'media') continue;

      var total = el.textContent ? el.textContent.length : 0;
      key = tag + '#' + ord;
      var prev = seen.get(key);
      if (!prev) {
        touch(key, t);
      } else if (direct > prev.direct) {
        touch(key, t);
      }
      var prevTotal = prev ? prev.total : 0;

      if (role === 'copy' && total > 0) {
        var ty = typers.get(key);
        if (!ty && total > prevTotal) {
          ty = { key: key, el: null, clone: null, nodes: [], total: 0, shown: 0, target: total, doneAt: 0, started: false, createdAt: t, waitSince: 0 };
          typers.set(key, ty);
          touch(key, t);
        }
        if (ty) {
          if (!ty.clone) {
            ty.target = total;
            buildTypeClone(key, el, ty);
          } else if (total > ty.target) {
            ty.target = total;
            ty.doneAt = 0;
            buildTypeClone(key, el, ty);
          } else if (ty.el !== el) {
            try { el.style.visibility = 'hidden'; } catch (e) {}
            ty.el = el;
            positionClone(ty);
          }
        }
      }

      if (visual) {
        if (!sweepers.has(key) && !sweepDone.has(key)) {
          startSweep(key, el, t);
        } else {
          var sw = sweepers.get(key);
          if (sw && sw.el !== el) sw.el = el;
        }
      }

      var rec = pool.get(key);
      if (rec) {
        rec.el = el;
        if (total > prev.total) rec.lastActivity = t;
      }
      newSeen.set(key, { direct: direct, total: total, el: el, role: role });
    }

    // 消失的元素 → 正在它头上干活的光标立刻收工；排队中的任务作废
    seen.forEach(function (v, k) {
      if (!newSeen.has(k)) {
        if (pool.has(k)) finish(k, true);
        if (typers.has(k)) cleanupTyper(k);
        queued.delete(k);
      }
    });
    seen = newSeen;
    pumpQueue(t);
    updateSweeps(t);
    updateHud();
  }

  /* ---------- 收尾：光标聚拢 ---------- */
  function markFinished() {
    try { sessionStorage.setItem(finishedFlag + location.pathname, '1'); } catch (e) {}
  }
  function finale(done) {
    if (gathering) { gatherDone = done; return; }
    markFinished();
    if (!booted || !isWriting() || pool.size === 0) {
      finishAllTypers();
      endAllSweeps();
      clearGuides();
      if (typeof done === 'function') done();
      return;
    }
    gathering = true;
    gatherStart = now();
    gatherDone = done || null;
    finishAllTypers();
    endAllSweeps();
    clearGuides();
    queue.length = 0;
    queued.clear();
    var targetEl = document.querySelector('[data-live-focus]');
    var tr = targetEl && targetEl.getBoundingClientRect();
    if (tr && tr.width > 20 && tr.bottom > 0 && tr.top < innerHeight) {
      gatherPoint = { x: tr.left + tr.width / 2, y: clamp(tr.top + tr.height / 2, 40, innerHeight - 40) };
    } else {
      gatherPoint = { x: innerWidth / 2, y: innerHeight * 0.48 };
    }
    pool.forEach(function (rec) {
      rec.gsx = rec.x;
      rec.gsy = rec.y;
    });
    if (layer) {
      gatherRing = document.createElement('div');
      gatherRing.className = 'dshsw-gather';
      gatherRing.style.left = gatherPoint.x + 'px';
      gatherRing.style.top = gatherPoint.y + 'px';
      layer.appendChild(gatherRing);
    }
    updateHud(true);
    setTimeout(function () { if (gathering) finishGather(); }, GATHER_MS + 140);
  }
  function finishGather() {
    if (!gathering) return;
    gathering = false;
    pool.forEach(function (rec) {
      rec.node.style.opacity = '0';
      var node = rec.node;
      setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 200);
    });
    pool.clear();
    if (gatherRing && gatherRing.parentNode) gatherRing.parentNode.removeChild(gatherRing);
    gatherRing = null;
    if (layer) {
      var olds = layer.querySelectorAll('.dshsw-box,.dshsw-badge');
      for (var i = 0; i < olds.length; i++) if (olds[i].parentNode) olds[i].parentNode.removeChild(olds[i]);
    }
    var fn = gatherDone;
    gatherDone = null;
    updateHud(true);
    if (typeof fn === 'function') {
      try { fn(); } catch (e) {}
    }
  }
  function updateGather(t) {
    if (!gatherPoint) return;
    var g = clamp((t - gatherStart) / GATHER_MS, 0, 1);
    var e = easeInOut(g);
    pool.forEach(function (rec) {
      var sx = typeof rec.gsx === 'number' ? rec.gsx : rec.x;
      var sy = typeof rec.gsy === 'number' ? rec.gsy : rec.y;
      rec.x = sx + (gatherPoint.x - sx) * e;
      rec.y = sy + (gatherPoint.y - sy) * e;
      rec.node.style.transform = 'translate3d(' + rec.x.toFixed(1) + 'px,' + rec.y.toFixed(1) + 'px,0)';
      rec.node.style.opacity = g > 0.8 ? String(Math.max(0, 1 - (g - 0.8) / 0.2)) : '1';
    });
    if (g >= 1) finishGather();
  }

  /* ---------- 每帧：光标追目标、逐字/扫描推进、静默超时收工 ---------- */
  function frame() {
    requestAnimationFrame(frame);
    if (!booted) return;
    var t = now();
    var dt = lastFrameT ? Math.min(80, t - lastFrameT) : 16;
    lastFrameT = t;
    if (!isWriting()) {
      if (pool.size || queue.length || typers.size || sweepers.size) hardDrop();
      return;
    }
    if (gathering) { updateGather(t); return; }
    updateTypers(t, dt);
    updateSweeps(t);
    var finished = false;
    pool.forEach(function (rec) {
      if (!rec.el || !rec.el.isConnected) { finish(rec.key, true); finished = true; return; }
      if (rec.boxEl) {
        if (!rec.measureStarted) {
          var rr = rec.el.getBoundingClientRect();
          var d0 = Math.abs(rec.x - (rr.left - 3)) + Math.abs(rec.y - (rr.top - 3));
          rec.lastActivity = t;
          if (d0 <= 26 || t - rec.born > d(1100)) {
            rec.measureStarted = true;
            rec.measureT = t;
          }
        } else {
          var mp = easeInOut(clamp((t - rec.measureT) / d(BASE_BOX_MS), 0, 1));
          if (mp < 1) rec.lastActivity = t;
        }
        updateMeasure(rec, t, false);
      }
      if (t - rec.lastActivity > d(QUIET_MS)) { finish(rec.key, false); finished = true; return; }
      var tg = targetFor(rec);
      if (!tg) return;
      rec.tx = tg.x; rec.ty = tg.y;
      var dx = tg.x - rec.x, dy = tg.y - rec.y;
      var dist = Math.abs(dx) + Math.abs(dy);
      if (dist < 1.2) {
        rec.x = tg.x;
        rec.y = tg.y;
      } else {
        var k = clamp((dist > 80 ? 0.35 : 0.3) * (0.7 + state.speed * 0.15), 0.14, 0.6);
        rec.x += dx * k;
        rec.y += dy * k;
      }
      rec.node.style.transform = 'translate3d(' + rec.x.toFixed(1) + 'px,' + rec.y.toFixed(1) + 'px,0)';
    });
    if (pool.size < state.concurrency && queue.length) pumpQueue(t);
    if (finished) updateHud(true);
  }

  function boot() {
    if (booted) return;
    booted = true;
    mount();
    maybeShowFinished();
    var obs = new MutationObserver(function () { scan(); });
    if (document.body) obs.observe(document.body, { childList: true, subtree: true, characterData: true });
    try {
      new MutationObserver(function () {
        if (isWriting()) scan(); else { hardDrop(); updateHud(true); }
      }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-dsh-live-writing'] });
    } catch (e) {}
    requestAnimationFrame(frame);
    // 保险轮询：即使某些变化没触发 MutationObserver，也能及时对比快照 / 收工
    setInterval(function () { if (isWriting() && !gathering) scan(); }, 160);
  }

  window.__dshSwarmFinale = finale;
  window.__dshLiveSwarmState = function () {
    var arr = [];
    pool.forEach(function (r) {
      arr.push(r.name + ':' + r.tag + ':' + Math.round(now() - r.lastActivity));
    });
    var tyList = [];
    typers.forEach(function (ty, k) {
      tyList.push({ k: k, shown: Math.round(ty.shown), target: ty.target });
    });
    var swList = [];
    sweepers.forEach(function (sw, k) {
      swList.push({ k: k, p: +sweepProgress(sw, now()).toFixed(2) });
    });
    return {
      writing: isWriting(),
      active: pool.size,
      queued: queue.length,
      cursors: arr,
      typers: typers.size,
      sweepers: sweepers.size,
      guides: activeGuides.length,
      gathering: gathering,
      typerList: tyList,
      sweepList: swList
      ,concurrency: state.concurrency,
      speed: state.speed,
      settled: settledCount,
      pens: activePens
    };
  };

  function maybeShowFinished() {
    var key = finishedFlag + location.pathname;
    var on = false;
    try {
      if (sessionStorage.getItem(key) === '1') {
        on = true;
        sessionStorage.removeItem(key);
      }
    } catch (e) {}
    if (!on) return;
    ensureStyle();
    var stamp = document.createElement('div');
    stamp.className = 'dshsw-stamp';
    stamp.innerHTML = '<i><svg viewBox="0 0 24 24" width="15" height="15"><path d="M5 12.5 10 17.5 19 7" fill="none" stroke="#fff" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg></i><span>全部拼装完成</span>';
    var toast = document.createElement('div');
    toast.className = 'dshsw-toast';
    toast.innerHTML = '<b><svg viewBox="0 0 24 24" width="14" height="14"><path d="M5 12.5 10 17.5 19 7" fill="none" stroke="#3AD07F" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg></b> 页面拼装完成 · 现在是可以真实点击和悬停的页面';
    document.documentElement.appendChild(stamp);
    document.documentElement.appendChild(toast);
    requestAnimationFrame(function () {
      stamp.classList.add('in');
      toast.classList.add('in');
    });
    setTimeout(function () {
      stamp.classList.remove('in');
      toast.classList.remove('in');
      setTimeout(function () {
        if (stamp.parentNode) stamp.parentNode.removeChild(stamp);
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      }, 360);
    }, 3200);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
