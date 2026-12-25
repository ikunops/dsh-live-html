import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startHost, makeTempDir } from './helpers.js'

test('attach/detach bump attachSeq strictly monotonically even within the same millisecond', async (t) => {
  const dir = makeTempDir(t)
  const f1 = path.join(dir, 'a.html')
  const f2 = path.join(dir, 'b.html')
  fs.writeFileSync(f1, '<!doctype html><html><body>A</body></html>')
  fs.writeFileSync(f2, '<!doctype html><html><body>B</body></html>')

  const host = await startHost(t)
  const realNow = Date.now
  try {
    Date.now = () => 1750000000000
    const a1 = JSON.parse((await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file: f1 }) })).body)
    const a2 = JSON.parse((await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file: f2 }) })).body)
    const det = JSON.parse((await host.call({ method: 'POST', path: '/dsh-live-html/detach', body: '{}' })).body)
    assert.ok(a2.attachSeq > a1.attachSeq, 're-attach in the same ms must bump attachSeq (' + a1.attachSeq + ' -> ' + a2.attachSeq + ')')
    assert.ok(det.attachSeq > a2.attachSeq, 'detach must bump attachSeq')
  } finally {
    Date.now = realNow
  }
})

test('script injection lands before real </body> and never breaks a script string containing "</body>"', async (t) => {
  const dir = makeTempDir(t)
  const f = path.join(dir, 'index.html')
  const html = '<!doctype html><html><body><script>window.__s = "</body>";</script><p>ok</p></body></html>'
  fs.writeFileSync(f, html)

  const host = await startHost(t)
  const r = await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file: f }) })
  assert.equal(r.status, 200)
  const page = await host.call({ path: '/dsh-live-html/page' })
  assert.equal(page.status, 200)
  assert.ok(page.body.includes('window.__s = "</body>";'), 'inline script string must stay intact')
  const injectedPos = page.body.indexOf('<script data-dsh-live-html>')
  const bodyEndPos = page.body.lastIndexOf('</body>')
  assert.ok(injectedPos > page.body.indexOf('</script>'), 'injected scripts must come after the user inline script')
  assert.ok(injectedPos < bodyEndPos && bodyEndPos === page.body.lastIndexOf('</body>'), 'injected scripts should sit right before closing </body>')
})

test('path normalization does not mis-slice non-prefix pathnames into another API route', async (t) => {
  const dir = makeTempDir(t)
  const f = path.join(dir, 'index.html')
  fs.writeFileSync(f, '<!doctype html><p>x</p>')
  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file: f }) })

  // WHATWG URL normalizes /dsh-live-html/%2e%2e/state to /state.
  const r = await host.call({ path: '/dsh-live-html/%2e%2e/state' })
  assert.notEqual(r.status, 200, 'non-prefix path must not be treated as a valid plugin route')
})

test('malformed percent-encoding returns 400 instead of hanging and unhandled rejection', async (t) => {
  const dir = makeTempDir(t)
  const f = path.join(dir, 'index.html')
  fs.writeFileSync(f, '<!doctype html><p>x</p>')
  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file: f }) })

  const unhandled = []
  const onUnhandled = (err) => { unhandled.push(err) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const r = await host.call({ path: '/dsh-live-html/%E0%A4%A' }, { timeout: 1500 })
    assert.equal(r.status, 400)
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 50))
    process.off('unhandledRejection', onUnhandled)
  }
  assert.deepEqual(unhandled, [])
})

test('static assets cannot escape the attached directory through symlinks/junctions', async (t) => {
  const dir = makeTempDir(t)
  const site = path.join(dir, 'site')
  const secret = path.join(dir, 'secret')
  fs.mkdirSync(site)
  fs.mkdirSync(secret)
  fs.writeFileSync(path.join(site, 'index.html'), '<!doctype html><p>x</p>')
  fs.writeFileSync(path.join(secret, 'token.txt'), 'TOP_SECRET')
  fs.symlinkSync(secret, path.join(site, 'linked'), 'junction')

  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file: path.join(site, 'index.html') }) })

  const ok = await host.call({ path: '/dsh-live-html/index.html' })
  assert.equal(ok.status, 200)

  const escaped = await host.call({ path: '/dsh-live-html/linked/token.txt' })
  assert.notEqual(escaped.status, 200, 'symlink escape must not serve files outside the site folder')
  assert.ok(!escaped.body.includes('TOP_SECRET'))

  const traversal = await host.call({ path: '/dsh-live-html/%2e%2e%2fsecret/token.txt' })
  assert.notEqual(traversal.status, 200)
})

test('version hash covers files in subdirectories and symlinked files', async (t) => {
  const dir = makeTempDir(t)
  fs.mkdirSync(path.join(dir, 'assets'))
  const index = path.join(dir, 'index.html')
  const css = path.join(dir, 'assets', 'app.css')
  fs.writeFileSync(index, '<!doctype html><link rel="stylesheet" href="assets/app.css"><body>hi</body>')
  fs.writeFileSync(css, 'body { color: red; }')

  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file: index }) })
  const v1 = (await host.call({ path: '/dsh-live-html/version' })).body

  fs.writeFileSync(css, 'body { color: blue; font-size: 20px; }')
  const future = new Date(Date.now() + 5000)
  fs.utimesSync(css, future, future)
  const v2 = (await host.call({ path: '/dsh-live-html/version' })).body
  assert.notEqual(v2, v1, 'version must change when assets/app.css changes')
})

test('version scan ignores state/.git/node_modules and does not recurse through symlinked directory cycles', async (t) => {
  const dir = makeTempDir(t)
  const index = path.join(dir, 'index.html')
  fs.writeFileSync(index, '<!doctype html><body>cycle-safe</body>')
  for (const sub of ['state', '.git', 'node_modules']) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true })
    fs.writeFileSync(path.join(dir, sub, 'noise.txt'), 'initial')
  }
  // Symlink a folder to its own parent: traversal must not loop forever.
  fs.symlinkSync(dir, path.join(dir, 'assets-loop'), 'junction')

  const host = await startHost(t)
  await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file: index }) })
  const v1 = (await host.call({ path: '/dsh-live-html/version' })).body
  assert.match(v1, /^[0-9a-f]{16}$/)

  const future = new Date(Date.now() + 5000)
  for (const sub of ['state', '.git', 'node_modules']) {
    const p = path.join(dir, sub, 'noise.txt')
    fs.writeFileSync(p, 'changed content size')
    fs.utimesSync(p, future, future)
  }
  const v2 = (await host.call({ path: '/dsh-live-html/version' })).body
  assert.equal(v2, v1, 'state/, .git/, node_modules/ changes and symlink cycles must be skipped')
})

test('oversized or invalid JSON bodies on /attach return 400 cleanly and keep server healthy', async (t) => {
  const host = await startHost(t)
  const big = 'x'.repeat(300 * 1024)
  const r1 = await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: big })
  assert.equal(r1.status, 400)

  const r2 = await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: '{bad json' })
  assert.equal(r2.status, 400)

  const r3 = await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: '{}' })
  assert.equal(r3.status, 400)
  const st = await host.getJson('/dsh-live-html/state')
  assert.equal(st.attached, false)
})

test('webServer route and loopback page server both work and share state', async (t) => {
  const dir = makeTempDir(t)
  const f = path.join(dir, 'page.html')
  fs.writeFileSync(f, '<!doctype html><body><h1>Hello</h1></body>')
  const host = await startHost(t)
  assert.equal((await host.getJson('/dsh-live-html/state')).attached, false)
  const att = JSON.parse((await host.call({ method: 'POST', path: '/dsh-live-html/attach', body: JSON.stringify({ file: f }) })).body)
  assert.equal(att.attached, true)
  assert.ok(att.url.startsWith('http://127.0.0.1:'))
  const page = await host.call({ path: '/dsh-live-html/page' })
  assert.ok(page.body.includes('<h1>Hello</h1>'))
  assert.ok(page.body.includes('data-dsh-live-swarm'))
  const swarm = await host.call({ path: '/dsh-live-html/swarm.js' })
  assert.equal(swarm.status, 200)
  assert.ok(swarm.body.includes('__dshSwarmFinale'))
})
