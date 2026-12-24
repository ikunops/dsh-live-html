/**
 * dsh-live-swarm overlay —— 光标集群层（只在 html[data-dsh-live-writing] 期间出现）
 *
 * 与 LIVE_GEN_SCRIPT 并肩工作：
 *   - LIVE_GEN_SCRIPT 用原位 DOM diff 把半截 HTML 镜像进页面，保留元素身份；
 *   - 本脚本只给“真实有活干”的元素派光标，且光标身份绑定 DOM 元素（WeakMap），
 *     兄弟元素新增不会导致 key 漂移或光标重派。
 *
 * 不演戏原则：
 *   1. 打字不回退：光标没到位前不遮原文；副本从光标到位那一刻的已有字数往后逐字追，
 *      绝不把已到位的字再抹掉重打；追平后短暂停留即交还原文并收工，不赖着不走。
 *   2. 测量不演戏：layout/ui 框只对没量过的元素拉一次「宽 × 高」，量完即走，不反复量。
 *   3. 视觉不遮挡：media/视觉块不 clip-path 隐藏原文，只拉一条下扫线 + 光标沿线推进。
 *   4. 不磨洋工：只有真实推进（到达途中、打字中、测量中、扫描中）才刷新活跃时间；
 *      静默 QUIET_MS 或离开视口即退休腾位，队列优先派视口内的活。
 *   5. 不乱画：收工不弹涟漪圆圈、不补画多余框；只有收尾聚拢（finale）有一次脉冲。
 *   6. 不落盘：覆盖层挂在 documentElement（.dshsw-layer / HUD / dock），不进 body，
 *      不污染页面源文件，结束后随刷新消失。
 */
(function () {
  'use strict';
  if (window.__dshLiveSwarm) return;
  window.__dshLiveSwarm = true;

  var QUIET_MS = 420;            // 1× 静默收工阈值（2× → 210ms）
  var OFFSCREEN_QUIET_MS = 420;  // 1× 离屏光标退休阈值（2× → 210ms）
  var FINISH_FLASH_MS = 260;
  var ARRIVE_TIMEOUT_MS = 620;   // 1× 等光标飞到起点的最长等待（2× → 310ms）
  var BASE_TYPE_HOLD_MS = 120;   // 追平后副本保留时长，随后把显示交还原元素
  var BASE_SWEEP_MS = 900;       // 1× 下扫线时长（2× → 450ms）
  var BASE_GUIDE_DRAW_MS = 420;
  var GUIDE_HOLD_MS = 680;
  var BASE_BOX_MS = 380;         // 1× 测量框拉出时长（2× → 190ms）
  var GATHER_MS = 640;
  var state = { concurrency: 6, speed: 2 };
  var finishedFlag = '__dsh_swarm_finished__';
  function d(ms) { return Math.max(10, ms / state.speed); }

  var ROLE_DEF = {
    layout: { color: '#FF5A5F', tool: 'cross', prefix: 'layout' },
    align:  { color: '#F59E0B', tool: 'pen',   prefix: 'align' },
    copy:   { color: '#3B82F6', tool: 'ibeam', prefix: 'copy' },
    ui:     { color: '#10B981', tool: 'arrow', prefix: 'ui' },
    media:  { color: '#EC4899', tool: 'arrow', prefix: 'media' }
  };

  var LAYOUT = ['header', 'footer', 'main', 'nav', 'section', 'article', 'aside', 'form', 'ul', 'ol', 'li', 'div', 'figure', 'table', 'thead', 'tbody', 'tr'];
  var LAYOUT_TAGS = ['header', 'footer', 'main', 'nav', 'section', 'article', 'aside', 'form', 'table', 'figure', 'ul', 'ol'];
  var LAYOUT_CLASS = /(^|\s)((?:[\w-]*-)?(?:card|panel|box|container|row|grid|col|band)|metric|stat|feature|toolbar|banner)(\s|$)/i;
  var COPY = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'a', 'button', 'label', 'blockquote', 'pre', 'span', 'strong', 'em', 'b', 'i', 'small', 'code', 'time', 'figcaption', 'summary', 'dt', 'dd', 'th', 'td', 'legend', 'caption', 'output'];
  var UI = ['input', 'select', 'textarea', 'progress', 'meter'];
  var MEDIA = ['img', 'svg', 'video', 'canvas', 'picture'];
  var INLINE_COPY = ['span', 'strong', 'em', 'b', 'i', 'small', 'code', 'time', 'a', 'label', 'abbr', 'mark', 'kbd', 's', 'u', 'sub', 'sup'];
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
    cross: '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M12 2v7.5M12 14.5V22M2 12h7.5M14.5 12H22" stroke="var(--c,#FF5A5F)" stroke-width="2.4" stroke-linecap="round"/></svg>',
    ibeam: '<svg viewBox="0 0 24 24" width="18" height="20"><path d="M7 4h10M7 20h10M12 4v16" stroke="var(--c,#3B82F6)" stroke-width="2.4" stroke-linecap="round"/></svg>',
    pen:   '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M4 20l3.2-1 11-11-2.2-2.2-11 11L4 20z" fill="var(--c,#F59E0B)" stroke="#fff" stroke-width="1.2" stroke-linejoin="round"/><path d="M14.8 7 17 9.2" stroke="#fff" stroke-width="1.2"/></svg>'
  };

  var CSS = [
    '.dshsw-layer{position:fixed;inset:0;z-index:2147482500;pointer-events:none;overflow:hidden;font-family:"Noto Sans SC","PingFang SC","Microsoft YaHei",system-ui,sans-serif}',
    '.dshsw-layer *{box-sizing:border-box}',
    '.dshsw-cursor{position:fixed;left:0;top:0;z-index:2147482475;display:flex;align-items:flex-start;gap:5px;will-change:transform;opacity:0;transition:opacity .18s ease;pointer-events:none}',
    '.dshsw-ico{display:block;line-height:0}',
    '.dshsw-ico svg{display:block;filter:drop-shadow(0 2px 4px rgba(20,12,4,.32))}',
    '.dshsw-tag{font-family:"Cascadia Code","JetBrains Mono",Consolas,ui-monospace,monospace;font-size:10px;font-weight:600;letter-spacing:.01em;line-height:1.4;color:#fff;background:var(--c);padding:2px 6px;border-radius:6px;margin-top:13px;white-space:nowrap;box-shadow:0 4px 10px -4px rgba(0,0,0,.35)}',
    '.dshsw-box{position:fixed;border:1.6px solid;pointer-events:none;opacity:1;transition:opacity .22s ease;z-index:2147482440}',
    '.dshsw-badge{position:fixed;left:0;top:0;font-family:"Cascadia Code","JetBrains Mono",Consolas,ui-monospace,monospace;font-size:10.5px;font-weight:600;line-height:1.5;color:#fff;padding:2px 7px;border-radius:6px;pointer-events:none;white-space:nowrap;box-shadow:0 4px 10px -4px rgba(0,0,0,.4);opacity:1;transition:opacity .22s ease;z-index:2147482442}',
    '.dshsw-type-clone{pointer-events:none!important;margin:0!important;z-index:2147482450!important;overflow:visible!important;max-height:none!important}',
    '.dshsw-sweep{position:fixed;height:2px;pointer-events:none;z-index:2147482460;opacity:1;transition:opacity .2s ease;background:linear-gradient(90deg,rgba(236,72,153,0),rgba(236,72,153,.95) 16%,rgba(255,255,255,.96) 50%,rgba(236,72,153,.95) 84%,rgba(236,72,153,0));box-shadow:0 0 18px 3px rgba(236,72,153,.55)}',
    '.dshsw-sweep::after{content:"";position:absolute;left:0;right:0;top:1px;height:40px;background:linear-gradient(180deg,rgba(236,72,153,.14),rgba(236,72,153,0));pointer-events:none}',
    '.dshsw-guide{position:fixed;pointer-events:none;z-index:2147482430;opacity:0;transition:opacity .2s ease;filter:drop-shadow(0 0 5px rgba(56,189,248,.6))}',
    '.dshsw-guide.h{height:1px;background:repeating-linear-gradient(90deg,rgba(56,189,248,.96) 0 6px,transparent 6px 11px)}',
    '.dshsw-guide.v{width:1px;background:repeating-linear-gradient(180deg,rgba(56,189,248,.96) 0 6px,transparent 6px 11px)}',
    '.dshsw-guide-tag{position:fixed;pointer-events:none;z-index:2147482432;opacity:0;transition:opacity .2s ease;font-family:"Cascadia Code","JetBrains Mono",Consolas,ui-monospace,monospace;font-size:9.5px;font-weight:600;line-height:1.45;color:#0b1220;background:#7DD3FC;border-radius:4px;padding:1px 5px;white-space:nowrap;box-shadow:0 4px 10px -4px rgba(0,0,0,.45)}',
    '.dshsw-gather{position:fixed;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;border:2px solid rgba(237,233,218,.86);box-shadow:0 0 0 6px rgba(201,241,88,.14),0 0 24px rgba(201,241,88,.45);pointer-events:none;z-index:2147482470;animation:dshswGatherPulse .64s ease-out forwards}',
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
  var pool = new Map();       // key -> rec（在岗光标；key 绑定 DOM 元素身份）
  var queue = [];             // 待派工的 key（FIFO，pump 时按视口优先排序）
  var queued = new Set();
  var seen = new Map();       // key -> { direct, total, el, role, visual }
  var seqByRole = {};
  var lastHud = '';
  var booted = false;
  var lastFrameT = 0;

  var elIds = typeof WeakMap === 'function' ? new WeakMap() : null;
  var nextElId = 1;
  function keyOf(el) {
    if (elIds) {
      var k = elIds.get(el);
      if (!k) { k = 'e' + (nextElId++); elIds.set(el, k); }
      return k;
    }
    if (!el.__dshSwarmK) el.__dshSwarmK = 'e' + (nextElId++);
    return el.__dshSwarmK;
  }

  var typers = new Map();     // key -> 逐字副本状态（只给 pool 内 copy 光标建）
  var sweepers = new Map();   // key -> 下扫线状态（只给 pool 内 media 光标建）
  var sweepDone = new Set();  // 已扫完的元素 key
  var measuredDone = new Set(); // 已测量过的几何块 key（每块只量一次）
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
  function inViewport(r, pad) {
    var m = pad || 0;
    return r.width > 0 && r.height > 0 && r.bottom > -m && r.top < innerHeight + m && r.right > -m && r.left < innerWidth + m;
  }

  /* ---------- 样式 / 图层 ---------- */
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
        '<button type="button" data-conc="10">10</button>' +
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

  /* ---------- 落字位置 ---------- */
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
  function startCorner(r) {
    return { x: r.left + Math.min(24, r.width * 0.2), y: clamp(r.top + Math.min(r.height * 0.72, 28), 10, innerHeight - 10) };
  }
  function targetFor(rec) {
    var el = rec.el;
    if (!el || !el.isConnected) return null;
    var r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return null;
    if (rec.role === 'copy') {
      var ty = typers.get(rec.key);
      if (ty && ty.clone && ty.clone.isConnected) {
        var tc = caretTarget(ty.clone);
        if (tc && tc.x >= -20 && tc.x <= innerWidth + 30 && tc.y >= -10 && tc.y <= innerHeight + 30) return tc;
      }
      var c = caretTarget(el);
      if (c && c.x >= 0 && c.x <= innerWidth + 30 && c.y >= -10 && c.y <= innerHeight + 30) return c;
      return { x: r.left + Math.min(28, r.width * 0.4), y: r.top + Math.min(18, Math.max(8, r.height * 0.5)) };
    }
    if (rec.role === 'layout' || rec.role === 'ui') {
      if (rec.boxEl) {
        var bp = rec.measureStarted ? easeInOut(clamp((now() - rec.measureT) / d(BASE_BOX_MS), 0, 1)) : 0;
        return {
          x: clamp(r.left - 3 + (r.width + 6) * bp, 10, innerWidth - 10),
          y: clamp(r.top - 3 + (r.height + 6) * bp, 24, innerHeight - 14)
        };
      }
      return { x: Math.min(r.right, innerWidth - 22) - 10, y: clamp(r.bottom, 46, innerHeight - 18) - 6 };
    }
    var sw = sweepers.get(rec.key);
    if (sw && sw.el === el) {
      var p = sw.armed ? sweepProgress(sw, now()) : 0;
      return { x: r.left + 24 + Math.sin(p * 10) * 6, y: clamp(r.top + 10 + (Math.min(r.height, innerHeight - r.top - 20)) * p, 30, innerHeight - 20) };
    }
    return { x: r.left + r.width * 0.72, y: clamp(r.top + r.height * 0.6, 30, innerHeight - 20) };
  }

  /* ---------- 元素分类辅助 ---------- */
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
    // 父级文本不能把子级短文本“吞”成一个大组（否则父 div 总量远大于子节点，
    // 子节点每次单独变化时父组看似没长、随后又长，派工像打地鼠）。
    var kidLen = 0;
    var kr = el.getBoundingClientRect();
    for (var m = 0; m < kids.length; m++) kidLen += (kids[m].textContent || '').replace(/\s+/g, '').length;
    if (txt.length > kidLen * 1.35 + 4) return false;
    // 太大的容器不当成一个文字块（宽度接近整屏或高度很大时说明是布局容器）
    if (kr.width >= innerWidth * 0.88 && kr.height > 180) return false;
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      var ct = (c.tagName || '').toLowerCase();
      if (!inList(GROUP_CHILD_TAGS, ct)) return false;
      if (c.getAttribute('role') === 'button') return false;
      var cr = c.getBoundingClientRect();
      if (cr.width === 0 || cr.height === 0) continue;
      // 子元素应大体在同一行/相邻两行内，排除跨多栏的大块
      if (kr.height > 0 && cr.height > kr.height * 0.85 && i > 1) return false;
    }
    return true;
  }

  /* ---------- 测量框：只量一次，量完淡出，不补画第二遍 ---------- */
  function createMeasure(rec, el) {
    if (!layer || !el || measuredDone.has(rec.key)) return;
    var r = el.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return;
    measuredDone.add(rec.key);
    var box = document.createElement('div');
    box.className = 'dshsw-box';
    box.style.borderColor = hexA(rec.color, 0.92);
    box.style.background = hexA(rec.color, 0.05);
    box.style.borderRadius = Math.min(12, r.height / 2 + 2) + 'px';
    box.style.opacity = '0';
    layer.appendChild(box);
    var bd = document.createElement('div');
    bd.className = 'dshsw-badge';
    bd.style.background = rec.color;
    bd.style.opacity = '0';
    bd.textContent = '0 × 0';
    layer.appendChild(bd);
    rec.boxEl = box;
    rec.badgeEl = bd;
    rec.measureT = 0;
    rec.measureStarted = false;
  }
  function updateMeasure(rec, t) {
    if (!rec.boxEl || !rec.el || !rec.el.isConnected) return;
    var r = rec.el.getBoundingClientRect();
    if (!inViewport(r, 40)) {
      rec.boxEl.style.display = 'none';
      if (rec.badgeEl) rec.badgeEl.style.display = 'none';
      return;
    }
    rec.boxEl.style.display = 'block';
    if (rec.badgeEl) rec.badgeEl.style.display = 'block';
    var p = rec.measureStarted ? easeInOut(clamp((t - rec.measureT) / d(BASE_BOX_MS), 0, 1)) : 0;
    rec.boxEl.style.opacity = p > 0 ? '1' : '0';
    if (rec.badgeEl) rec.badgeEl.style.opacity = p > 0 ? '1' : '0';
    var w = r.width * p, h = r.height * p;
    var x = r.left - 3, y = r.top - 3;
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
  function removeMeasure(rec) {
    if (!rec) return;
    if (rec.boxEl) {
      var box = rec.boxEl, bd = rec.badgeEl;
      rec.boxEl = null;
      rec.badgeEl = null;
      if (box.style.display !== 'none') {
        box.style.opacity = '0';
        if (bd) bd.style.opacity = '0';
        setTimeout(function () {
          if (box.parentNode) box.parentNode.removeChild(box);
          if (bd && bd.parentNode) bd.parentNode.removeChild(bd);
        }, FINISH_FLASH_MS + 40);
      } else {
        if (box.parentNode) box.parentNode.removeChild(box);
        if (bd && bd.parentNode) bd.parentNode.removeChild(bd);
      }
    }
  }

  /* ---------- 逐字副本：只追平光标到位后的新字符，永不回退已有文字 ---------- */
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
        var prop = BOX_PROPS[bp];
        var bv = cs[prop] || cs.getPropertyValue(prop);
        if (bv) dst.style[prop] = bv;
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
    if (ty && ty.clone && ty.clone.parentNode) ty.clone.parentNode.removeChild(ty.clone);
    if (ty) { ty.clone = null; ty.nodes = []; }
  }
  function buildTypeClone(ty, el) {
    var oldClone = ty.clone;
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
    clone.style.transition = 'none';
    clone.style.animation = 'none';
    clone.style.transform = 'none';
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
    if (ty.startShown > total) ty.startShown = total;
    if (ty.hiddenEl !== el) ty.prevVisibility = el.style.visibility;
    el.style.visibility = 'hidden';
    ty.hiddenEl = el;
    if (oldClone && oldClone.parentNode) oldClone.parentNode.removeChild(oldClone);
    if (layer) layer.appendChild(clone);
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
  function releaseTyperClone(ty) {
    if (!ty) return;
    if (ty.hiddenEl) {
      try { ty.hiddenEl.style.visibility = ty.prevVisibility || ''; } catch (e) {}
      ty.hiddenEl = null;
    }
    destroyTypeClone(ty);
  }
  function cleanupTyper(key) {
    var ty = typers.get(key);
    if (!ty) return;
    releaseTyperClone(ty);
    typers.delete(key);
  }
  function finishAllTypers() {
    Array.from(typers.keys()).forEach(cleanupTyper);
  }
  function syncTyperFull(ty) {
    if (!ty.clone || !ty.el || !ty.el.isConnected) return;
    var w = document.createTreeWalker(ty.el, NodeFilter.SHOW_TEXT, null);
    var vals = [], n;
    while ((n = w.nextNode())) {
      var pv = n.parentElement ? (n.parentElement.tagName || '').toLowerCase() : '';
      if (pv === 'style' || pv === 'script' || pv === 'title' || pv === 'noscript') continue;
      vals.push(n.nodeValue || '');
    }
    if (vals.length !== ty.nodes.length) {
      var keep = ty.shown;
      buildTypeClone(ty, ty.el);
      ty.shown = Math.min(keep, ty.total);
      applyTypeProgress(ty);
      return;
    }
    var sum = 0;
    for (var i = 0; i < vals.length; i++) {
      ty.nodes[i].full = vals[i];
      ty.nodes[i].start = sum;
      sum += vals[i].length;
    }
    ty.total = sum;
  }
  function updateTypers(t, dt) {
    typers.forEach(function (ty, key) {
      var rec = pool.get(key);
      if (!ty.el || !ty.el.isConnected || !rec) { cleanupTyper(key); return; }
      var total = ty.el.textContent ? ty.el.textContent.length : 0;

      if (!ty.started) {
        var p1 = targetFor(rec);
        var d1 = p1 ? Math.abs(rec.x - p1.x) + Math.abs(rec.y - p1.y) : 0;
        if (d1 <= 32 || t - ty.waitSince > d(ARRIVE_TIMEOUT_MS)) {
          ty.started = true;
          // 从光标到位这一刻的已有字数开始往后写：绝不回到起飞时的旧字数
          ty.shown = total;
          buildTypeClone(ty, ty.el);
          ty.holdSince = 0;
        } else {
          if (inViewport(rec.el.getBoundingClientRect(), 60)) rec.lastActivity = t;
          return;
        }
      }
      if (!ty.clone) buildTypeClone(ty, ty.el);
      if (!ty.clone) return;
      syncTyperFull(ty);
      total = ty.total;
      if (ty.shown > total) ty.shown = total;
      ty.target = total;
      positionClone(ty);
      if (ty.shown < ty.target) {
        var backlog = ty.target - ty.shown;
        var charMs = clamp(d(220) / Math.max(1, backlog), 5, d(22));
        ty.shown = Math.min(ty.target, ty.shown + dt / charMs);
        applyTypeProgress(ty);
        rec.lastActivity = t; // 只有真正在落字时才刷新活跃时间
        ty.holdSince = 0;
      } else {
        // 已追平最新到达的字符：不再空挂光标，短暂停留后交还原文并收工
        if (!ty.holdSince) ty.holdSince = t;
        if (t - ty.holdSince >= d(BASE_TYPE_HOLD_MS)) {
          ty.holdSince = 0;
          releaseTyperClone(ty);
          finish(key, false);
        }
      }
    });
  }

  /* ---------- 视觉下扫线：不隐藏元素、不动 clip-path ---------- */
  function startSweep(key, el, t) {
    if (!layer) mount();
    if (!layer || sweepers.has(key)) return;
    var line = document.createElement('div');
    line.className = 'dshsw-sweep';
    line.style.display = 'none';
    layer.appendChild(line);
    sweepers.set(key, { key: key, el: el, start: 0, end: 0, armed: false, createdAt: t, line: line });
  }
  function endSweep(sw) {
    if (!sw) return;
    if (sw.line && sw.line.parentNode) sw.line.parentNode.removeChild(sw.line);
    if (sweepers.get(sw.key) === sw) sweepers.delete(sw.key);
    sweepDone.add(sw.key);
  }
  function endAllSweeps() {
    Array.from(sweepers.values()).forEach(endSweep);
    sweepers.clear();
  }
  function updateSweeps(t) {
    sweepers.forEach(function (sw, key) {
      var rec = pool.get(key);
      if (!sw.el || !sw.el.isConnected || !rec) { endSweep(sw); return; }
      var r = sw.el.getBoundingClientRect();
      if (!sw.armed) {
        sw.line.style.display = 'none';
        if (!inViewport(r, 0)) return;
        rec.lastActivity = t;
        var tg = targetFor(rec);
        var dist = tg ? Math.abs(rec.x - tg.x) + Math.abs(rec.y - tg.y) : 0;
        if (dist <= 28 || t - sw.createdAt > d(ARRIVE_TIMEOUT_MS)) {
          sw.armed = true;
          sw.start = t;
          sw.end = t + d(BASE_SWEEP_MS);
        }
        return;
      }
      var p = sweepProgress(sw, t);
      if (r.width > 0 && r.bottom > 0 && r.top < innerHeight) {
        sw.line.style.display = 'block';
        sw.line.style.left = r.left + 'px';
        sw.line.style.width = r.width + 'px';
        sw.line.style.top = (r.top + Math.min(r.height, innerHeight - r.top - 20) * p - 1) + 'px';
        sw.line.style.opacity = p >= 1 ? '0' : '1';
      } else {
        sw.line.style.display = 'none';
      }
      if (p < 1) rec.lastActivity = t;
      if (p >= 1) endSweep(sw);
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
    if (activeGuides.length >= 1 || activePens >= 1) return;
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
    if (!el || !el.parentElement || rec.role !== 'layout') return;
    if (el.closest && el.closest('.hero-art,.card-art,.jar,.dshsw-layer')) return;
    var r = el.getBoundingClientRect();
    if (r.width < 60 || r.height < 20) return;
    if (!inViewport(r, 0)) return;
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
  function spawn(key, el, t, role, visual) {
    if (!layer) mount();
    var def = ROLE_DEF[role] || ROLE_DEF.copy;
    seqByRole[role] = (seqByRole[role] || 0) + 1;
    var name = def.prefix + '-' + pad2(seqByRole[role]);

    var cur = document.createElement('div');
    cur.className = 'dshsw-cursor';
    cur.style.setProperty('--c', def.color);
    cur.innerHTML = '<span class="dshsw-ico">' + ICONS[def.tool] + '</span><span class="dshsw-tag">' + name + '</span>';
    layer.appendChild(cur);

    var tg0 = { x: innerWidth / 2 + (Math.random() - 0.5) * 72, y: innerHeight / 2 + (Math.random() - 0.5) * 56 };
    var er = el.getBoundingClientRect();
    // 出生在目标附近（偏差 90px 内），减少长途飞行中的“空跑”观感
    var bx = clamp(er.left + er.width * 0.4, 30, innerWidth - 30);
    var by = clamp(er.top + Math.min(er.height * 0.5, 60), 40, innerHeight - 40);
    if (inViewport(er, 0)) { tg0 = { x: bx + (Math.random() - 0.5) * 140, y: by + (Math.random() - 0.5) * 100 } }

    var rec = {
      key: key, role: role, tag: (el.tagName || '').toLowerCase(), name: name, color: def.color,
      el: el, node: cur, visual: !!visual,
      x: tg0.x, y: tg0.y, tx: tg0.x, ty: tg0.y,
      lastActivity: t, born: t, offscreenSince: 0,
      boxEl: null, badgeEl: null, measureT: 0, measureStarted: false
    };
    if ((role === 'layout' || role === 'ui') && !visual) {
      createMeasure(rec, el);
      if (rec.boxEl) maybeGuide(rec, el);
    } else if (role === 'media' && visual && !sweepDone.has(key)) {
      startSweep(key, el, t);
    }
    var tg = targetFor(rec);
    if (tg) { rec.tx = tg.x; rec.ty = tg.y; }
    cur.style.transform = 'translate3d(' + rec.x.toFixed(1) + 'px,' + rec.y.toFixed(1) + 'px,0)';
    requestAnimationFrame(function () { if (cur.parentNode) cur.style.opacity = '1'; });
    pool.set(key, rec);

    // 文本副本只先登记 baseline；光标到位后才挂克隆体，不提前遮原文
    if (role === 'copy') {
      var info = seen.get(key);
      var total = info ? info.total : (el.textContent || '').length;
      var ty = {
        key: key, el: el, clone: null, nodes: [], total: total,
        exposed: total, shown: total, target: total, holdSince: 0,
        doneAt: 0, started: false, waitSince: t, hiddenEl: null, prevVisibility: ''
      };
      typers.set(key, ty);
    }
  }

  function finish(key, abrupt) {
    var rec = pool.get(key);
    if (!rec) return;
    pool.delete(key);
    cleanupTyper(key);
    var sw = sweepers.get(key);
    if (sw) endSweep(sw);
    removeMeasure(rec);
    if (!abrupt) settledCount++;
    var node = rec.node;
    if (node) {
      node.style.opacity = '0';
      setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 220);
    }
  }

  function hardDrop() {
    finishAllTypers();
    endAllSweeps();
    clearGuides();
    pool.forEach(function (rec) {
      removeMeasure(rec);
      if (rec.node && rec.node.parentNode) rec.node.parentNode.removeChild(rec.node);
    });
    if (layer) layer.innerHTML = '';
    pool.clear();
    queue.length = 0;
    queued.clear();
    seen = new Map();
    sweepers.clear();
    sweepDone = new Set();
    measuredDone = new Set();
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
    var title = gathering ? '收尾校验中' : '施工中';
    var meta = active > 0 ? (gathering ? '光标聚拢' : '活跃光标 ' + active) : '等待页面结构…';
    var count = settledCount > 0 ? '已落位 ' + settledCount + ' 项' : '';
    var hot = active > 0 || gathering;
    var sig = title + '|' + meta + '|' + count + '|' + (hot ? 1 : 0);
    if (!force && sig === lastHud) return;
    lastHud = sig;
    hudTitle.textContent = title;
    hudMeta.textContent = meta;
    if (hudCount) hudCount.textContent = count;
    hud.className = 'dshsw-hud' + (hot ? ' hot' : '');
  }

  function pumpQueue(t) {
    if (pool.size >= state.concurrency || !queue.length) return;
    // 视口内的活优先；不可见或已消失的出队
    var vis = [], off = [], stale = [];
    for (var i = 0; i < queue.length; i++) {
      var k = queue[i];
      var info = seen.get(k);
      if (!info || !info.el || !info.el.isConnected) { queued.delete(k); stale.push(k); continue; }
      if (inViewport(info.el.getBoundingClientRect(), 80)) vis.push(k);
      else off.push(k);
    }
    queue = vis.concat(off);
    while (pool.size < state.concurrency && queue.length) {
      var key = queue.shift();
      if (!queued.has(key)) continue;
      queued.delete(key);
      var inf = seen.get(key);
      if (!inf || !inf.el || !inf.el.isConnected || pool.has(key)) continue;
      spawn(key, inf.el, t, inf.role, inf.visual);
    }
  }

  function touch(key) {
    var rec = pool.get(key);
    if (rec) return; // 在岗光标的活跃时间只由它自己的工作刷新，不在这里刷
    if (!queued.has(key)) { queued.add(key); queue.push(key); }
  }

  /* ---------- 核心：对比快照，只给真实有活的元素派工 ---------- */
  function scan() {
    if (!booted || gathering) return;
    if (!isWriting() || !document.body) {
      if (pool.size || queue.length || seen.size || typers.size || sweepers.size) hardDrop();
      updateHud();
      return;
    }
    mount();
    var t = now();
    var els = document.body.querySelectorAll('*');
    var groupSet = new Set();
    var i, el, tag, key;
    for (i = 0; i < els.length; i++) if (isTextGroupCandidate(els[i])) groupSet.add(els[i]);

    var newSeen = new Map();
    for (i = 0; i < els.length; i++) {
      el = els[i];
      tag = (el.tagName || '').toLowerCase();
      if (inList(SKIP_TAGS, tag)) continue;
      if (el.closest && el.closest('.dsh-live-hud,.dshsw-layer,.dshsw-hud,.dshsw-dock')) continue;
      var isGroup = groupSet.has(el);
      var inGroup = false;
      if (!isGroup) {
        for (var gp = el.parentElement; gp && gp !== document.body; gp = gp.parentElement) {
          if (groupSet.has(gp)) { inGroup = true; break; }
        }
      }
      if (inGroup) continue;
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
      var cls = typeof el.className === 'string' ? el.className : '';
      if (!isGroup) {
        if (tag === 'button' || el.getAttribute('role') === 'button' || /(^|\s)(?:btn|button|[\w-]*btn)(?:\s|-|$)/i.test(cls)) {
          role = 'ui';
        } else if (role === 'layout') {
          if (tag === 'div') { if (!LAYOUT_CLASS.test(cls)) role = null; }
          else if (!inList(LAYOUT_TAGS, tag)) role = null;
          if (role) {
            var lr = el.getBoundingClientRect();
            // 整屏大容器不派测量框（避免量整个 body/main）
            if (lr.width >= innerWidth * 0.7 && lr.height >= innerHeight * 0.42) role = null;
          }
        } else if (role === 'copy' && inList(INLINE_COPY, tag)) {
          if (hasCopyAncestor(el) || tag !== 'a') role = null;
        }
      }
      if (!role) continue;

      var direct = 0, hasOwnText = false, n;
      for (n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) {
          direct += n.nodeValue.length;
          if (n.nodeValue.replace(/\s+/g, '') !== '') hasOwnText = true;
        }
      }
      if (role === 'copy' && !isGroup && inList(INLINE_COPY, tag) && !hasOwnText) continue;
      var total = el.textContent ? el.textContent.length : 0;

      key = keyOf(el);
      var prev = seen.get(key);
      if (!prev || direct > prev.direct || total > prev.total) touch(key);
      newSeen.set(key, { direct: direct, total: total, el: el, role: role, visual: visual });
    }

    // 消失的元素：立刻撤光标、还原文本可见性、收掉扫描线
    seen.forEach(function (v, k) {
      if (!newSeen.has(k)) {
        if (pool.has(k)) finish(k, true);
        else cleanupTyper(k);
        queued.delete(k);
      }
    });
    seen = newSeen;

    pumpQueue(t);

    // 给在岗光标同步它的“活”：文本增量 → typer 目标；视觉块 → 扫描线
    pool.forEach(function (rec, k) {
      if (!rec.el || !rec.el.isConnected) { finish(k, true); return; }
      var info = seen.get(k);
      if (!info) { finish(k, true); return; }
      rec.el = info.el;
      if (rec.role === 'media' && info.visual && !sweepers.has(k) && !sweepDone.has(k)) {
        startSweep(k, rec.el, t);
      }
    });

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
    pool.forEach(function (rec) { rec.gsx = rec.x; rec.gsy = rec.y; });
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
      removeMeasure(rec);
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

  /* ---------- 每帧：追目标、推进打字/测量、静默或离屏退休 ---------- */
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

    pool.forEach(function (rec, key) {
      if (!rec.el || !rec.el.isConnected) { finish(key, true); return; }
      var r = rec.el.getBoundingClientRect();
      var vis = inViewport(r, 60);

      if (rec.boxEl) {
        if (!rec.measureStarted) {
          var rr = { left: r.left, top: r.top };
          var d0 = Math.abs(rec.x - (rr.left - 3)) + Math.abs(rec.y - (rr.top - 3));
          if (vis) rec.lastActivity = t; // 飞往测量起点的途中算在干活
          if ((vis && d0 <= 26) || t - rec.born > d(ARRIVE_TIMEOUT_MS)) {
            rec.measureStarted = true;
            rec.measureT = t;
          }
        } else {
          var mp = easeInOut(clamp((t - rec.measureT) / d(BASE_BOX_MS), 0, 1));
          if (mp < 1 && vis) rec.lastActivity = t;
        }
        updateMeasure(rec, t);
      }

      // 视觉下扫线在 updateSweeps 内刷新 lastActivity；这里只处理还在等武装的扫描
      var sw = sweepers.get(key);
      var ty = typers.get(key);

      if (!vis) {
        if (!rec.offscreenSince) rec.offscreenSince = t;
        if (t - rec.offscreenSince > d(OFFSCREEN_QUIET_MS)) { finish(key, true); return; }
      } else {
        rec.offscreenSince = 0;
      }
      if (t - rec.lastActivity > d(QUIET_MS)) { finish(key, false); return; }

      var tg = targetFor(rec);
      if (!tg) return;
      rec.tx = tg.x; rec.ty = tg.y;
      var dx = tg.x - rec.x, dy = tg.y - rec.y;
      var dist = Math.abs(dx) + Math.abs(dy);
      if (dist < 1.2) {
        rec.x = tg.x; rec.y = tg.y;
      } else {
        var k = clamp((dist > 80 ? 0.36 : 0.32) * (0.7 + state.speed * 0.15), 0.16, 0.62);
        rec.x += dx * k;
        rec.y += dy * k;
      }
      rec.node.style.transform = 'translate3d(' + rec.x.toFixed(1) + 'px,' + rec.y.toFixed(1) + 'px,0)';
    });

    if (pool.size < state.concurrency && queue.length) pumpQueue(t);
    updateHud();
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
    setInterval(function () { if (isWriting() && !gathering) scan(); }, 120);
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
      sweepList: swList,
      concurrency: state.concurrency,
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
