import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

const CLIENT_SRC = fs.readFileSync(path.resolve(import.meta.dirname, '../client.js'), 'utf8')

/** Load client.js in an isolated VM with controllable timers, fetch and storage. */
function bootClient({ openTabImpl, fetchImpl } = {}) {
  const store = new Map()
  const intervals = []
  const cleared = []
  let captured = null

  const sandbox = {
    fetch: fetchImpl || (async () => ({ ok: false })),
    setInterval: (fn, ms) => {
      const id = { fn, ms }
      intervals.push(id)
      return id
    },
    clearInterval: (id) => { cleared.push(id) },
    console,
  }
  sandbox.window = {
    setInterval: sandbox.setInterval,
    clearInterval: sandbox.clearInterval,
    sessionStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)) },
    },
    __ModuleLoader__: {
      load(def) { captured = def },
    },
  }
  vm.runInNewContext(CLIENT_SRC, sandbox, { filename: 'client.js' })
  assert.ok(captured, 'client.js must register through window.__ModuleLoader__.load')

  const mod = captured.factory(() => ({}))
  const calls = []
  const effects = []
  const ctx = {
    sidebarRight: {
      openTab(...args) {
        calls.push(args)
        if (openTabImpl) return openTabImpl(...args)
      },
    },
    effect(fn) { effects.push(fn()) },
  }
  mod.apply(ctx)
  return {
    mod,
    calls,
    intervals,
    cleared,
    effects,
    store,
    dispose: () => { for (const fn of effects) fn() },
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

test('client factory exposes expected module id and sidebarRight injection', () => {
  let id = null
  const store = new Map()
  const sandbox = {
    window: {
      setInterval: () => ({}),
      clearInterval: () => {},
      sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
      __ModuleLoader__: { load: (def) => { id = def.id } },
    },
    fetch: async () => ({ ok: false }),
  }
  vm.runInNewContext(CLIENT_SRC, sandbox)
  assert.equal(id, 'dsh-live-html')
  const mod = bootClient().mod
  assert.equal(typeof mod.apply, 'function')
  assert.equal(Array.from(mod.inject).join(','), 'sidebarRight')
})

test('client retries opening the tab on the next poll if sidebarRight.openTab throws', async () => {
  let attempts = 0
  const c = bootClient({
    openTabImpl: () => {
      attempts++
      if (attempts === 1) throw new Error('sidebar not ready yet')
    },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ attached: true, attachSeq: 12345, url: 'http://127.0.0.1:5555/dsh-live-html/page' }),
    }),
  })
  assert.equal(c.intervals.length, 1, 'one polling interval registered')

  c.intervals[0].fn()
  await flush()
  assert.equal(callsLength(c), 1, 'first attempt reached openTab')

  // Next poll tick must retry the same token because opening the tab failed.
  c.intervals[0].fn()
  await flush()
  assert.equal(callsLength(c), 2, 'failed openTab must be retried on the next poll instead of being marked as opened')
  assert.equal(c.store.get('__dsh_live_html_opened__'), '12345|http://127.0.0.1:5555/dsh-live-html/page')
})

function callsLength(c) { return c.calls.length }

test('client stops polling and ignores in-flight responses after dispose', async () => {
  let resolveFetch
  const c = bootClient({
    fetchImpl: () => new Promise((resolve) => { resolveFetch = resolve }),
  })
  c.intervals[0].fn()
  await flush()
  c.dispose()
  resolveFetch({ ok: true, json: async () => ({ attached: true, attachSeq: 99, url: 'http://127.0.0.1:5555/dsh-live-html/page' }) })
  await flush()
  await flush()
  assert.equal(c.calls.length, 0, 'disposed client must not open a tab from a late response')
  assert.equal(c.cleared.length, 1, 'dispose clears the polling interval')
})
