# dsh-live-html · HTML 实时预览

把工作区的一个 HTML 文件开在**侧栏浏览器**里，然后让助手继续改这个文件：页面在几百毫秒内**自动刷新**，不用手动刷新、不用重新打开——和在浏览器 F12 里改页面一样即时。

## 工作方式

1. Host 提供一个回环 HTTP 路由族 `/dsh-live-html/*`：
   - `GET /dsh-live-html/page` —— 读取被附着的 HTML，在 `</body>` 前注入四段脚本（自动刷新、聚焦相机、live-gen 镜像、swarm 光标）后返回（不落盘，不改原文件）
   - `GET /dsh-live-html/version` —— 返回整个页面目录（跳过 `state/`、`.git/`、`node_modules/`，含子目录与符号链接文件）的签名哈希（sha1 前 16 位），页面脚本每 300ms 取一次
   - `GET /dsh-live-html/state` —— `{ attached, file, attachSeq, version, exists, mtimeMs, size }`
   - `POST /dsh-live-html/attach` —— body `{ "file": "绝对路径.html" }`，附着并 `attachSeq++`
   - `POST /dsh-live-html/detach`
   - `GET /dsh-live-html/swarm.js` —— swarm 光标集群脚本（`swarm-overlay.js`）
   - 其它路径 = 被附着 HTML 同目录的静态资源（CSS / JS / 图片 / 字体…），挡跨目录穿越
2. Client（`client.js`）每 500ms 拉一次 `/dsh-live-html/state`，比对 `attachSeq + '|' + state.url`（带 `inFlight` 并发去重与 dispose 保护）；发现新 attach 或端口变化时调 `ctx.sidebarRight.openTab('browser', { params: { url: state.url } })` 在侧栏浏览器打开（`state.url` 指向插件自带的 `http://127.0.0.1:<临时端口>/dsh-live-html/page`）。
3. `page` 的脚本：
   - 每 300ms `fetch('/dsh-live-html/version')`，变了就 `location.reload()`；
   - 用 `sessionStorage` 记 `scrollY`，reload 后回到原位置。
4. 所以整条链是：**文件 mtime 变 → 版本变 → 页面自己 reload → 新内容**。不需要手动刷新。

## 使用

```powershell
# 1. 附着要预览的 HTML（助手或用户都可做）
Invoke-WebRequest -Method POST -Uri http://127.0.0.1:<DSH Web 端口>/dsh-live-html/attach `
  -ContentType 'application/json' -Body '{"file":"E:/deepseek项目/live-html-demo/index.html"}'
# 2. 侧栏浏览器会自动打开 http://127.0.0.1:<DSH Web 端口>/dsh-live-html/page
# 3. 继续改文件即可；页面会自动刷新
```

## 支持范围

- **单 HTML 文件**为入口；**同目录**下的相对资源（`style.css`、`app.js`、图片）也能被服务，所以多文件页面同样能跑（只要都在这一个目录里）。
- `file:` 不能直接用：侧栏浏览器只收 HTTP(S)，且本地文件被拒（那是 Document Preview 的活）。所以走本插件的回环路由。
- 侧栏浏览器是 **Desktop 的 Electron `<webview>`**（Web 端的侧栏浏览器是跨域 sandbox iframe；本路由在同一页面的 webview 里也照常可用）。
- 自动刷新是整页 `location.reload()`（不是 CSS-only HMR）；滚动位置会保留。
- **实时生成镜像 / swarm 光标** 只在页面同目录 `state/gen.json` 有 `active:true` 或新的 `replay` 时启用；平时编辑仍走自动刷新。
- 没做历史版本/撤销：每次保存都直接反映最新文件；要回放/回退用编辑器或 git。

## 接口速查

| 路由 | 说明 |
|---|---|
| `GET /dsh-live-html/state` | 当前附着状态和版本 |
| `POST /dsh-live-html/attach` | `{ "file": "…/x.html" }` 附着（并触发侧栏浏览器打开） |
| `GET /dsh-live-html/page` | 带自动刷新脚本的页面 |
| `GET /dsh-live-html/version` | 版本号（目录文件 mtime+size 签名哈希，前 16 位 hex） |
| `POST /dsh-live-html/detach` | 解除附着 |

## 聚焦跟随（focus camera）

注入的脚本里除了自动刷新，还有一台「聚焦相机」：页面里只要有一个元素带 `data-live-focus` 属性，它就一直盯着它——

- **阈值**：焦点块底边越过视口 80% → 平滑下移，把块底放到 68%；块整体跑到视口上方（bottom < 12%）→ 拉回来。块比视口高时只追「写入头」（块底），不会因为顶边超界来回抖。
- **平滑**：`requestAnimationFrame` 里指数缓动 `cur += (target - cur) * 0.085`（约 0.2s 时间常数，0.6–0.8s 到位），不是一次性跳转。
- **不吃页面自己的动画**：用 `window.scrollTo({ top, behavior: 'instant' })`，绕开页面的 `scroll-behavior: smooth`，避免两套动画打架。
- **用户优先**：手动滚轮 / 触摸 / 按键 → 相机暂停 1.5s，然后自动接回焦点块。
- 没有 `data-live-focus` 元素时相机什么都不做（零开销：每帧一次 `querySelector`）。

配合 live-gen 的逐字写入（见下一节：文件写到哪、页面长到哪，正在写的块打上 `data-live-focus`），效果是：侧栏内容溢出时，视角跟着正在写的那一块一路平滑下移，像一镜到底。

## 自动生成镜像（live-gen，注入脚本 3/4）

页面自己一行都不用改。插件注入的 `LIVE_GEN_SCRIPT` 会看页面同目录的 `state/gen.json`：

```json
{ "active": true }                                  // 实时：镜像磁盘上的文件
{ "replay": 1797495917734, "chars": 6, "interval": 40 }   // 回放：按当前文本逐段长出来
```

- **实时**：每 35ms `fetch(location.pathname + "?ts=…")` 取文件此刻的内容 → `stripInjected` 去掉注入脚本 → `DOMParser` 解析（半截 HTML 也能解析）→ 给容器打 `data-live-block`（虚线框）、给「写入头」打 `data-live-focus`（实线框）→ 用 `morphChildren` 原位 diff 更新 body（不是整块 `innerHTML` 重建，已存在的节点和状态不丢）。
- **渐进揭示**：`<head>`（含 `<style>`）整段生效；`<body>` 按 `revealChars = 12` / `revealInterval = 16ms`（约 750 字符/秒）逐段露出。`advanceReveal` 跳过未闭合的标签和注释，`balanceHtml` 把半截标签补齐成合法 HTML；`shownBody` 只增不减，文件被截短时回夹而不是清空重来。`<body>` 还没出现时整段内容按 head 前缀处理，`<body>` 出现后继续往下揭示，不会卡死。
- **写入头** = 文档里最后一个非空文本节点的父元素，或最后新打开的元素（空容器也能被框出）→ 焦点从大容器一路细到叶子（section → div → h4 → a），和元素选择器「从大到小」一致。
- **块（虚线）** 是通用选择器 `section, article, aside, header, footer, nav, form, table, ul, ol, li, figure, blockquote`，不用每页配置。
- 进镜像前会 `history.replaceState` 摘掉 URL 的 hash（否则每次重建 body 浏览器都会滚回锚点，表现为「回到顶部 → 下拉」循环），并冻结自动刷新（把 `/dsh-live-html/version` 的回答固定住）。
- 解析前先截掉服务端追加的注入脚本（`<script data-dsh-live…`），否则文件断在标签中间时脚本会被当成正文文字。
- 样式与 HUD 由插件注入（`#dsh-live-style` / `.dsh-live-hud`），仅在 `html[data-dsh-live-writing]` 时生效；`[class*=reveal]` 的入场动画会被强制取消。
- `active` 变回 false（或回放结束）→ 先让 swarm 光标聚拢，再回顶 `location.reload()`，标记全部消失（它们从来没进过文件）。

## 实时光标集群（swarm overlay，注入脚本 4/4）

只在 `html[data-dsh-live-writing]`（live-gen 镜像进行中）时出现。脚本由 `/dsh-live-html/swarm.js` 提供，挂在 `document.documentElement` 上，不随 `body` 重建消失，也不依赖任何页面侧代码。

- **施工胶囊（顶部居中）**：`施工中 · 活跃光标 N · 已落位 M 项`，带扫动进度条；收尾时切换为 `收尾校验中 · 光标聚拢`。
- **控制条（右下角）**：`并发 1 / 3 / 6 / 10`、`速度 1× / 2× / 3×`，施工中点击即时生效（默认 `6` / `2×`）。并发数限制同时在岗的光标数；速度按比例缩放逐字、拉框、扫描、参考线和光标移动。
- **只给真实有活的元素派光标**：对比前后两次 DOM 快照，只给「新出现或文本变长」的元素派工；光标身份绑定 DOM 元素（WeakMap），兄弟元素新增不会导致 key 漂移或重复派工。
- **光标先到位、动作再发生**：新光标出生在目标附近（偏差约 90px 内），到位后才开始动作；光标追击带紧贴吸附（误差 <1.2px）。
- **拉框 + 尺寸**：`layout` / `ui` 光标飞到元素左上角，沿右下角拉出测量框；宽高与 `宽 × 高` 徽章跟着光标增长。每个元素只量一次，量完即淡出，不反复量。
- **逐字输入**：`copy` 文本在光标到位前不遮原文；到位后用同宽同位置、保留背景/边框/圆角/flex 样式的覆盖层副本，从「已有字数」往后逐字追（绝不把已出现的字再抹掉重打），追平后短暂停留即交还原文并收工。同一行里的 `span / strong / output / dt / dd` 等小字合并成一个 `copy-NN` 文本组；短标签快、长段落封顶。
- **视觉扫描**：`img / svg / video / canvas / picture` 与 `hero-art / card-art / visual / illustration / artwork / mockup` 等大视觉块**不隐藏原文**，只由箭头光标沿一条粉白下扫线推进（1× 约 0.9s / 2× 约 0.45s）。
- **参考线对齐**：同一行/列兄弟元素边缘差 ≤5px 时，琥珀色钢笔光标（`align-NN`）从起点拉出青色虚线，并标注 `顶对齐 / 底对齐 / 左对齐 / 右对齐 · Δpx`；最多同时 1 条（画完停留后淡出再画下一条）。
- **不磨洋工**：只有真实推进（到位途中、打字中、测量中、扫描中）才刷新活跃时间；静默约 420ms（2× 时约 210ms）或离开视口即退休腾位，队列优先派视口内的活。
- **不乱画**：收工不弹涟漪圆圈、不补画多余框；只有收尾聚拢（finale）有一次脉冲环。
- **收尾**：live-gen 结束（`state/gen.json active:false` 或 replay 完成）→ `window.__dshSwarmFinale(reloadAtTop)` 让光标向焦点中心聚拢、打脉冲环，清理逐字副本/扫描/参考线后回顶刷新；成品页再显示 `全部拼装完成` 印章与底部 toast 约 3 秒。
- **普通刷新不受影响**：收尾回顶使用一次性 `sessionStorage` 标记 `__dsh_live_html_top__<path>`，并把 `history.scrollRestoration` 设为 `manual`；平时手动刷新仍恢复原滚动位置。
- **目标筛选**：跳过视觉块内部装饰与嵌套 inline 子元素，只给主要布局块、卡片、文本块派光标，避免几十个光标围着同一个小链接抢活。

截图：`docs/swarm-overlay.png`。

## 测试

```powershell
npm test          # node --test test/host.test.js test/client.test.js test/browser.test.js
```

- 不依赖插件运行时 `dependencies`（包内无 `node_modules`）：Host 测试用 Node 内置 `node:http` + 内存 mock `webServer`；Client 测试用 `node:vm` 加载 `client.js`。
- 浏览器测试需要 `playwright-core` 与本机 Edge/Chrome：测试辅助脚本会自动在相邻工作区子目录的 `node_modules` 里查找 `playwright-core`（也可用环境变量 `DSH_PLAYWRIGHT_PKG` 指定某个 `package.json` 路径），并自动查找本机 Edge/Chrome（或用 `DSH_TEST_BROWSER` 指定浏览器 exe 路径）。

