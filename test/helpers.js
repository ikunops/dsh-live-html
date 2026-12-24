import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { apply } from '../index.js'

const require = createRequire(import.meta.url)
let cachedChromium = null

/** Look for a sibling workspace project that already has playwright-core installed. */
function siblingRequire() {
  let dir = process.cwd()
  for (let depth = 0; depth < 4; depth++) {
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const pkg = path.join(dir, entry.name, 'node_modules', 'playwright-core', 'package.json')
      try {
        if (fs.existsSync(pkg)) return createRequire(pkg)
      } catch {
        // ignore
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/** Locate playwright-core without adding a runtime dependency to the plugin. */
export function loadChromium() {
  if (cachedChromium) return cachedChromium
  const candidates = [
    process.env.DSH_PLAYWRIGHT_PKG ? createRequire(process.env.DSH_PLAYWRIGHT_PKG) : null,
    require,
    createRequire(path.resolve(process.cwd(), 'package.json')),
    siblingRequire(),
  ].filter(Boolean)
  for (const req of candidates) {
    try {
      cachedChromium = req('playwright-core').chromium
      return cachedChromium
    } catch {
      // try next candidate
    }
  }
  throw new Error('playwright-core not found; set DSH_PLAYWRIGHT_PKG to a package.json next to playwright-core')
}

export function findBrowserExecutable() {
  const list = [
    process.env.DSH_TEST_BROWSER,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean)
  for (const p of list) {
    try {
      if (fs.existsSync(p)) return p
    } catch {
      // ignore
    }
  }
  return undefined
}

/** Boot the host plugin with an in-memory webServer registry, served by a real HTTP server. */
export async function startHost(t) {
  const routes = []
  const disposers = []
  const ctx = {
    get(name) {
      if (name === 'webServer') {
        return {
          register(opts) {
            routes.push(opts)
            return () => {}
          },
        }
      }
      return undefined
    },
    effect(fn) {
      disposers.push(fn())
    },
  }
  apply(ctx)
  const prefixRoute = routes.find((r) => r.path === '/dsh-live-html')
  if (!prefixRoute) throw new Error('plugin did not register /dsh-live-html route')

  const server = http.createServer((req, res) => {
    // Mirror a real async route runner: if handler rejects without responding, return 500.
    Promise.resolve(prefixRoute.handler(req, res)).catch((err) => {
      if (!res.writableEnded) {
        res.statusCode = 500
        res.end('handler error: ' + (err && err.message))
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const base = 'http://127.0.0.1:' + server.address().port

  t.after(async () => {
    for (const d of disposers.splice(0)) {
      try { d() } catch {}
    }
    if (server.listening) await new Promise((resolve) => server.close(resolve))
  })

  return {
    base,
    call: (opts) => rawHttp(base, opts),
    getJson: async (pathname) => JSON.parse((await rawHttp(base, { path: pathname })).body),
  }
}

export function rawHttp(base, { method = 'GET', path: rawPath = '/', headers = {}, body = null, timeout = 2000 } = {}) {
  const u = new URL(base)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        method,
        path: rawPath,
        headers: body ? Object.assign({ 'content-length': Buffer.byteLength(body) }, headers) : headers,
        timeout,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', reject)
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error('request timed out'))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

export function makeTempDir(t, prefix = 'dsh-live-html-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  })
  return dir
}
