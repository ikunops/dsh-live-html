# dsh-live-html · HTML 实时预览

把工作区的一个 HTML 文件开在**侧栏浏览器**里，然后让助手继续改这个文件：页面在几百毫秒内**自动刷新**，不用手动刷新、不用重新打开——和在浏览器 F12 里改页面一样即时。

## 工作方式

1. Host 提供一个回环 HTTP 路由族 `/dsh-live-html/*`：
   - `GET /dsh-live-html/page` —— 读取被附着的 HTML，在 `</body>` 前注入一段 20 行的轮询脚本后返回（不落盘，不改原文件）
   - `GET /dsh-live-html/version` —— 返回 `<mtimeMs>-<size>`，页面脚本每 300ms 取一次
   - `GET /dsh-live-html/state` —— `{ attached, file, attachSeq, version, exists, mtimeMs, size }`
   - `POST /dsh-live-html/attach` —— body `{ "file": "绝对路径.html" }`，附着并 `attachSeq++`
   - `POST /dsh-live-html/detach`
   - 其它路径 = 被附着 HTML 同目录的静态资源（CSS / JS / 图片 / 字体…），挡跨目录穿越
2. Client（`client.js`）每 500ms 看一次 `state.attachSeq`；一看到新的 attach 就调 `ctx.sidebarRight.openTab('browser', { params: { url: location.origin + '/dsh-live-html/page' } })`，在侧栏浏览器里打开。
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
- 没做历史版本/撤销：每次保存都直接反映最新文件；要回放/回退用编辑器或 git。

## 接口速查

| 路由 | 说明 |
|---|---|
| `GET /dsh-live-html/state` | 当前附着状态和版本 |
| `POST /dsh-live-html/attach` | `{ "file": "…/x.html" }` 附着（并触发侧栏浏览器打开） |
| `GET /dsh-live-html/page` | 带自动刷新脚本的页面 |
| `GET /dsh-live-html/version` | 版本号（`mtime-size`） |
| `POST /dsh-live-html/detach` | 解除附着 |

## 聚焦跟随（focus camera）

注入的脚本里除了自动刷新，还有一台「聚焦相机」：页面里只要有一个元素带 `data-live-focus` 属性，它就一直盯着它——

- **阈值**：焦点块底边越过视口 80% → 平滑下移，把块底放到 68%；块整体跑到视口上方（bottom < 12%）→ 拉回来。块比视口高时只追「写入头」（块底），不会因为顶边超界来回抖。
- **平滑**：`requestAnimationFrame` 里指数缓动 `cur += (target - cur) * 0.085`（约 0.2s 时间常数，0.6–0.8s 到位），不是一次性跳转。
- **不吃页面自己的动画**：用 `window.scrollTo({ top, behavior: 'instant' })`，绕开页面的 `scroll-behavior: smooth`，避免两套动画打架。
- **用户优先**：手动滚轮 / 触摸 / 按键 → 相机暂停 1.5s，然后自动接回焦点块。
- 没有 `data-live-focus` 元素时相机什么都不做（零开销：每帧一次 `querySelector`）。

配合「逐字写入」的页面（见 `business-site/live-gen.js`：文件写到哪、页面长到哪，正在写的块打上 `data-live-focus`），效果是：侧栏内容溢出时，视角跟着正在写的那一块一路平滑下移，像一镜到底。

## 自动生成镜像（live-gen，注入脚本 3/3）

页面自己一行都不用改。插件注入的 `LIVE_GEN_SCRIPT` 会看页面同目录的 `state/gen.json`：

`json
{ "active": true }                                  // 实时：镜像磁盘上的文件
{ "replay": 1797495917734, "chars": 6, "interval": 40 }   // 回放：按当前文本逐段长出来
`

- **实时**：每 70ms `fetch(location.pathname)` 取文件此刻的内容 → `DOMParser` 解析（半截 HTML 也能解析）→ 给容器打 `data-live-block`（虚线框）、给「写入头」打 `data-live-focus`（实线框）→ `document.body.innerHTML = …`。写到哪长到哪。
- **写入头** = 文档里最后一个有字的文本节点所在的元素 → 焦点从大容器一路细到叶子（section → div → h4 → a），和元素选择器「从大到小」一致。
- **块（虚线）** 是通用选择器 `section, article, aside, header, footer, nav, form, table, ul, ol, li, figure, blockquote`，不用每页配置。
- 进镜像前会 `history.replaceState` 摘掉 URL 的 hash（否则每次重建 body 浏览器都会滚回锚点，表现为「回到顶部 → 下拉」循环），并冻结自动刷新（把 `/dsh-live-html/version` 的回答固定住）。
- 解析前先截掉服务端追加的注入脚本（`<script data-dsh-live…`），否则文件断在标签中间时脚本会被当成正文文字。
- 样式与 HUD 由插件注入（`#dsh-live-style` / `.dsh-live-hud`），仅在 `html[data-dsh-live-writing]` 时生效；`[class*=reveal]` 的入场动画会被强制取消。
- `active` 变回 false（或回放结束）→ `location.reload()`，标记全部消失（它们从来没进过文件）。

## 实时光标集群（swarm overlay，注入脚本 4/4）

只在 `html[data-dsh-live-writing]`（逐字镜像进行中）时出现，挂在 `document.documentElement` 上（不随 body 重建消失）：

- **选中框 + 四个角手柄**：贴住当前 `[data-live-focus]` 元素（替换掉原来的实线 outline）；框的 left/top/width/height 带 .28s 过渡，换块时滑过去。
- **尺寸徽章**：框下方显示真实的 `宽 × 高`（如 `490 × 52`）。
- **标尺**：顶部和左侧 16px 刻度条，高亮当前块在视口里的那一段。
- **写入头光标**：I-beam 停在最后一个已写入字符的末尾（用 `Range` 取最后一个文本节点的客户端矩形），旁边一条闪烁的插入符。
- **光标群**：其余 8 个箭头光标（带 AI N 标签）绕着焦点块转；**数量跟真实写入速度走**（读 HUD 的「N 字符」算 chars/s，慢时 2 个、快时最多 9 个）。
- 光标绕的矩形至少 190×120（小元素也不会挤成一团）。

它由 `SWARM_SCRIPT` 注入；不依赖任何页面侧代码。截图：`docs/swarm-overlay.png`。

## 多工地并行（multi-site focus）

上一版的问题是：**9 个光标全绕着同一个焦点元素转**，看着像一堆「看热闹的」，而页面其实一次只在一个地方写。现在改成按「工地」分配：

- **工地 = 顶层块**：main 的直接子块（以及 header / footer）。文件里同时有几个顶层块在长，就有几个工地。
- **一个工地一个光标**：每个正在写的顶层块拿到自己的 data-live-focus，各自配一个选中框、尺寸徽章、写入头光标和 **1 个** AI 光标（makeSite(i) 生成一组）。不再出现多个光标挤在一个小链接上。
- **工地热度**：块的内容长度比上一帧增加 → 该块「热」4 秒（hot[key] = Date.now() + 4000）；4 秒内持续显示焦点框，之后自动熄灭。所以 HUD 会显示 N 个工地并行（真实同时写入数），每个框里的徽章是该块的真实 宽 × 高。
- **聚焦相机**：FOCUS_SCRIPT 的 pickFocus() 从多个焦点里挑「视口内可见面积最大」的那个跟随，不再只读第一个。
- 写入轮询从 70ms 提到 35ms，减少整块出现的概率。

**关于「逐字」**：镜像渲染的是磁盘上文件的**真实当前内容**，一帧 = 一次 etch。所以字是不是一个一个冒出来，取决于**写文件的一方一次写多少字符**：
- 写 6 字符 / 40ms → 每帧多 6 个字符，短标签（如 <h1>栏目</h1>）仍可能一帧到位；
- 写 1 字符 / tick → 严格逐字。

插件不伪造打字动画——它显示的就是文件此刻的样子。要更细只能让写入方减小步长，或在镜像层加「逐字揭示缓冲」（那属于presentation动画，不是真实镜像）。
