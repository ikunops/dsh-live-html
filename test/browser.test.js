import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHost, makeTempDir, loadChromium, findBrowserExecutable } from './helpers.js'

const chromium = loadChromium()
const executablePath = findBrowserExecutable()

async function launchBrowser(t) {
  const browser = await chromium.launch({ executablePath, headless: true })
  t.after(async () => { await browser.close() })
  return browser
}

/** Write state/gen.json next to the attached HTML so injected LIVE_GEN_SCRIPT picks it up. */
function writeGen(dir, obj) {
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(stateDir, 'gen.json'), JSON.stringify(obj))
}

async function openAttachedPage(browser, host) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (err) => errors.push(String(err)))
  await page.goto(host.base + '/dsh-live-html/page', { waitUntil: 'domcontentloaded' })
  page.__errors = errors
  page.__context = context
  return page
}

test('injected scripts run in the browser and live-gen mirrors HTML into a non-empty page', async (t) => {
  const dir = makeTempDir(t)
  const file = path.join(dir, 'index.html')
  fs.writeFileSync(file, '<!doctype html><html><head><title>Demo</title></head><body><section class="card"><h1>标题</h1><p>正文内容</p></section></body></html>')

  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file }) })
  const browser = await launchBrowser(t)
  const page = await openAttachedPage(browser, host)

  writeGen(dir, { active: true })
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-dsh-live-writing'), null, { timeout: 8000 })
  // Reveal loop is progressive; give it enough time to type the body content.
  await page.waitForFunction(() => {
    const el = document.querySelector('h1')
    return el && el.textContent.includes('标题')
  }, null, { timeout: 8000 })
  assert.deepEqual(page.__errors, [])
})

test('live-gen applies <head> CSS, <body> attributes, and <body class="..."> progressive reveal', async (t) => {
  const dir = makeTempDir(t)
  const file = path.join(dir, 'index.html')
  const html = '<!doctype html><html><head><style>body { background-color: rgb(17, 34, 51); } h1 { color: rgb(255, 0, 0); }</style></head><body class="theme-dark"><h1>' + '标题文字需要足够长以便逐段揭示'.repeat(4) + '</h1></body></html>'
  fs.writeFileSync(file, html)

  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file }) })
  const browser = await launchBrowser(t)
  const page = await openAttachedPage(browser, host)

  writeGen(dir, { active: true })
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-dsh-live-writing'), null, { timeout: 8000 })
  await page.waitForFunction(() => document.querySelector('h1') && document.querySelector('h1').textContent.length > 0, null, { timeout: 8000 })

  const info = await page.evaluate(() => ({
    h1Color: getComputedStyle(document.querySelector('h1')).color,
    bodyBg: getComputedStyle(document.body).backgroundColor,
    bodyClass: document.body.className,
  }))
  assert.equal(info.h1Color, 'rgb(255, 0, 0)', '<head><style> must be applied during live-gen mirror')
  assert.equal(info.bodyBg, 'rgb(17, 34, 51)')
  assert.ok(info.bodyClass.split(/\s+/).includes('theme-dark'), '<body class="theme-dark"> attributes must be preserved')
  assert.deepEqual(page.__errors, [])
})

test('live-gen initial mirror renders existing file immediately (not only on subsequent file writes)', async (t) => {
  const dir = makeTempDir(t)
  const file = path.join(dir, 'index.html')
  fs.writeFileSync(file, '<!doctype html><html><body><p id="already">Already on disk before live started</p></body></html>')

  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file }) })
  const browser = await launchBrowser(t)
  const page = await openAttachedPage(browser, host)

  // Start live-gen when the file is NOT changing afterwards.
  writeGen(dir, { active: true })
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-dsh-live-writing'), null, { timeout: 8000 })

  // Give reveal loop time to run without touching the file again.
  await page.waitForTimeout(1200)
  const text = await page.evaluate(() => document.body.textContent)
  assert.ok(text.includes('Already on disk before live started'), 'existing content must appear even if no further file write happens; got: ' + JSON.stringify(text))
})

test('live-gen handles <body class="..."> and inline script "</body>" during progressive mirror', async (t) => {
  const dir = makeTempDir(t)
  const file = path.join(dir, 'index.html')
  const bodyText = '深色主题标题逐字揭示测试内容'.repeat(8)
  fs.writeFileSync(file, '<!doctype html><html><head><style>h1{color:rgb(200,30,40)}</style></head><body class="dark-mode"><h1>' + bodyText + '</h1><script>window.__str = "</body>";</script></body></html>')

  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file }) })
  const browser = await launchBrowser(t)
  const page = await openAttachedPage(browser, host)

  writeGen(dir, { active: true })
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-dsh-live-writing'), null, { timeout: 8000 })
  await page.waitForTimeout(1500)
  const info = await page.evaluate(() => ({
    bodyClass: document.body.className,
    h1Text: document.querySelector('h1') && document.querySelector('h1').textContent,
    h1Color: document.querySelector('h1') && getComputedStyle(document.querySelector('h1')).color,
  }))
  assert.equal(info.bodyClass, 'dark-mode', 'body class attribute must be preserved during live mirror')
  assert.ok(info.h1Text && info.h1Text.includes(bodyText), 'h1 text should fully reveal')
  assert.equal(info.h1Color, 'rgb(200, 30, 40)', 'head CSS must be applied')
})

test('live-gen does not freeze when <body> appears after a long streamed <head>', async (t) => {
  const dir = makeTempDir(t)
  const file = path.join(dir, 'index.html')
  fs.writeFileSync(file, '<!doctype html><html><head></head><body></body></html>')

  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file }) })
  const browser = await launchBrowser(t)
  const page = await openAttachedPage(browser, host)

  writeGen(dir, { active: true })
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-dsh-live-writing'), null, { timeout: 8000 })

  // Stream a long <head> first (no <body> yet). The reveal cursor must not advance
  // inside this head-only text, otherwise it runs ahead of the body length and
  // freezes the page once <body> finally shows up.
  const head = '<!doctype html><html><head><style>body{background:#fff}' + ' '.repeat(4000) + '</style></head>'
  fs.writeFileSync(file, head)
  await page.waitForTimeout(1500)

  fs.writeFileSync(file, head + '<body><h1 id="after-head">AFTER HEAD</h1></body></html>')
  await page.waitForFunction(() => {
    const el = document.querySelector('#after-head')
    return el && el.textContent.includes('AFTER HEAD')
  }, null, { timeout: 8000 })
  assert.deepEqual(page.__errors, [])
})

test('swarm typer clone copies camelCase BOX_PROPS (backgroundColor, minWidth, boxShadow, borderRadius)', async (t) => {
  const dir = makeTempDir(t)
  const file = path.join(dir, 'index.html')
  fs.writeFileSync(file, '<!doctype html><html><head><style>h1.demo-box { background-color: rgb(200, 10, 20); min-width: 222px; border-top-left-radius: 17px; box-shadow: rgb(1, 2, 3) 0px 0px 5px 0px; }</style></head><body><h1 class="demo-box">标题文字</h1></body></html>')

  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file }) })
  const browser = await launchBrowser(t)
  const page = await openAttachedPage(browser, host)

  writeGen(dir, { active: true })
  await page.waitForFunction(() => document.querySelector('.dshsw-type-clone') !== null, null, { timeout: 8000, polling: 50 })
  const styles = await page.evaluate(() => {
    const c = document.querySelector('.dshsw-type-clone')
    const cs = getComputedStyle(c)
    return {
      bg: cs.backgroundColor,
      minWidth: cs.minWidth,
      radius: cs.borderTopLeftRadius,
      shadow: cs.boxShadow,
    }
  })
  assert.equal(styles.bg, 'rgb(200, 10, 20)', 'BOX_PROPS camelCase backgroundColor must be copied')
  assert.equal(styles.minWidth, '222px', 'BOX_PROPS camelCase minWidth must be copied')
  assert.equal(styles.radius, '17px', 'BOX_PROPS camelCase borderTopLeftRadius must be copied')
  assert.ok(styles.shadow.includes('1, 2, 3'), 'BOX_PROPS camelCase boxShadow must be copied: ' + styles.shadow)
})

test('swarm sweeper cleans up when element instance is replaced mid-sweep (old clip restored)', async (t) => {
  const browser = await launchBrowser(t)
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  t.after(() => context.close())
  const page = await context.newPage()
  const swarmSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../swarm-overlay.js'), 'utf8')
  await page.route('**/swarm-rebind', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><head><style>.hero-art{width:400px;height:300px}</style></head><body><div class="hero-art">art one</div></body></html>' }))
  await page.goto('http://127.0.0.1/swarm-rebind', { waitUntil: 'domcontentloaded' })
  await page.addScriptTag({ content: swarmSrc })
  await page.evaluate(() => document.documentElement.setAttribute('data-dsh-live-writing', ''))
  await page.waitForFunction(() => window.__dshLiveSwarmState().sweepers > 0, null, { timeout: 5000 })

  await page.evaluate(() => {
    const old = document.querySelector('.hero-art')
    old.style.clipPath = 'inset(0 0 33% 0)'
    const fresh = document.createElement('div')
    fresh.className = 'hero-art'
    fresh.textContent = 'art two'
    old.replaceWith(fresh)
  })
  await page.waitForTimeout(250)
  // Remove the replacement before sweep completes: sweeper must disappear.
  await page.evaluate(() => { document.querySelector('.hero-art').remove() })
  await page.waitForTimeout(300)
  const st = await page.evaluate(() => ({
    sweepers: window.__dshLiveSwarmState().sweepers,
    lines: document.querySelectorAll('.dshsw-sweep').length,
  }))
  assert.equal(st.sweepers, 0)
  assert.equal(st.lines, 0)
})

test('swarm typer rebuilds clone when element instance changes even if text shrinks, without leaving stale clone text', async (t) => {
  const browser = await launchBrowser(t)
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  t.after(() => context.close())
  const page = await context.newPage()
  const swarmSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../swarm-overlay.js'), 'utf8')
  await page.route('**/swarm-only', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><head></head><body><p>第一段内容ABCDEFGHIJKLMNOPQRSTUVWXYZ</p></body></html>' }))
  await page.goto('http://127.0.0.1/swarm-only', { waitUntil: 'domcontentloaded' })
  await page.addScriptTag({ content: swarmSrc })

  await page.evaluate(() => {
    document.documentElement.setAttribute('data-dsh-live-writing', '')
  })
  await page.waitForFunction(() => window.__dshLiveSwarmState().typers > 0, null, { timeout: 5000 })
  await page.waitForFunction(() => {
    const s = window.__dshLiveSwarmState()
    return s.typerList[0] && s.typerList[0].target >= 20
  }, null, { timeout: 4000 })

  await page.evaluate(() => {
    document.body.innerHTML = '<p>短文本</p>'
  })
  await page.waitForTimeout(250)
  const state = await page.evaluate(() => {
    const ty = window.__dshLiveSwarmState().typerList[0]
    const clones = Array.from(document.querySelectorAll('.dshsw-type-clone')).map((c) => c.textContent)
    const p = document.querySelector('p')
    return { ty, clones, pVisibility: p && getComputedStyle(p).visibility }
  })
  for (const c of state.clones) {
    assert.ok(!c.includes('ABCDEFGH'), 'stale clone from disconnected element is still displayed over new text: ' + JSON.stringify(state))
  }
})

test('swarm cleans up sweepers overlays when visual element leaves the DOM without completing', async (t) => {
  const browser = await launchBrowser(t)
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  t.after(() => context.close())
  const page = await context.newPage()
  const swarmSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../swarm-overlay.js'), 'utf8')
  await page.route('**/swarm-sweep', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<!doctype html><html><head></head><body><div class="hero-art" style="width:400px;height:300px">art</div></body></html>' }))
  await page.goto('http://127.0.0.1/swarm-sweep', { waitUntil: 'domcontentloaded' })
  await page.addScriptTag({ content: swarmSrc })

  await page.evaluate(() => {
    document.documentElement.setAttribute('data-dsh-live-writing', '')
  })
  await page.waitForFunction(() => window.__dshLiveSwarmState().sweepers > 0, null, { timeout: 5000 })
  await page.waitForFunction(() => document.querySelector('.dshsw-sweep') !== null, null, { timeout: 5000, polling: 50 })

  await page.evaluate(() => {
    document.querySelector('.hero-art').remove()
  })
  await page.waitForTimeout(600)
  const state = await page.evaluate(() => ({
    sweepers: window.__dshLiveSwarmState().sweepers,
    sweepLines: document.querySelectorAll('.dshsw-sweep').length,
  }))
  assert.equal(state.sweepers, 0, 'sweeper entry for vanished visual element must be removed')
  assert.equal(state.sweepLines, 0, 'orphan sweep line DOM nodes must be removed')
})

test('user content with <script data-dsh-live-custom> is not mangled by stripInjected during live mirror', async (t) => {
  const dir = makeTempDir(t)
  const file = path.join(dir, 'index.html')
  fs.writeFileSync(file, '<!doctype html><html><body><p id="before">before</p><script data-dsh-live-custom>window.__customLiveScript = 42;</script><p id="after">after</p></body></html>')
  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file }) })
  const pageHtml = (await host.call({ path: '/dsh-live-html/page' })).body
  assert.ok(pageHtml.includes('<p id="after">after</p>'), 'user HTML after a script mentioning data-dsh-live must remain intact')
  assert.ok(pageHtml.includes('window.__customLiveScript = 42;'))
})
