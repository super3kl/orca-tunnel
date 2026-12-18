import assert from 'node:assert/strict'
import { test } from 'node:test'
import { versionLink, type FleetSnapshot } from './protocol.ts'
import { checkForUpdates, nextCheckAt, restoreUpdates, UPDATE_TTL, updateView } from './update-checker.ts'

const NOW = 1_760_000_000_000
const now = () => NOW
const off = restoreUpdates(null)
const manual = { manual: true, now }
const releases = 'https://api.github.com/repos/super3kl/orca-tunnel/releases?per_page=30'
const tags = 'https://api.github.com/repos/super3kl/orca-tunnel/tags?per_page=30'
const offline = async () => { throw new Error('offline') }

test('strict stable tags, numeric order, six unique versions, release precedence and fixed links', async () => {
  const bad = ['main', '0.4.0', 'V0.4.0', 'vv0.4.0', 'v01.0.0', 'v1.01.0', 'v1.0.01',
    'v1.0.1-rc.1', 'v1.2.3+build', 'v1.2.3\n', 'v1.2.3\0', 'v1.2.3 ', 'v1.2.3;id', `v${'9'.repeat(28)}.0.0`]
  const { store } = await checkForUpdates(off, { ...manual, fetch: async url =>
    String(url) === releases ? Response.json([
      { tag_name: 'v9.0.0', draft: true }, { tag_name: 'v8.0.0', prerelease: true },
      { tag_name: 'v0.3.10', body: 'notes', html_url: 'https://example.com' },
      ...bad.map(tag_name => ({ tag_name }))
    ]) : Response.json([...bad, 'v9.0.0', 'v8.0.0', 'v0.3.10', 'v0.3.9', 'v0.3.9', 'v0.3.1',
      'v0.3.2', 'v0.3.8', 'v0.3.7', 'v0.3.6', 'v0.3.5'].map(name => ({ name }))) })
  const view = updateView(store, null, NOW)
  assert.equal(view.source, 'github')
  assert.equal(view.latestVersion, '0.3.10')
  assert.deepEqual(view.versions.map(i => i.version), ['0.3.10', '0.3.9', '0.3.8', '0.3.7', '0.3.6', '0.3.5'])
  assert.deepEqual(view.versions[0], { version: '0.3.10', kind: 'release', summary: 'notes' })
  assert.equal(versionLink(view.versions[0]!), 'https://github.com/super3kl/orca-tunnel/releases/tag/v0.3.10')
  assert.equal(versionLink(view.versions[1]!), 'https://github.com/super3kl/orca-tunnel/tree/v0.3.9')
  assert.equal(versionLink({ version: '1.2.3/other', kind: 'tag' }), undefined)
})

test('summary is bounded plain text and fetched tags cannot revive known exclusions', async () => {
  const body = '<b>Hello</b>\n\0<script async>alert(1)</script><style>hidden</style>\u202e' + '字'.repeat(500)
  const result = await checkForUpdates(off, { ...manual, fetch: async url =>
    String(url) === releases ? Response.json([{ tag_name: 'v1.0.0', body }, { tag_name: 'v2.0.0', draft: true }]) : offline() })
  const summary = result.store.releases!.items[0]!.summary!
  assert.equal(summary.length, 300)
  assert.match(summary, /^Hello 字+$/)
  const later = NOW + UPDATE_TTL
  const { store } = await checkForUpdates(result.store, { manual: true, now: () => later, fetch: async url =>
    String(url) === releases ? offline() : Response.json([{ name: 'v2.0.0' }, { name: 'v0.3.1' }]) })
  assert.deepEqual(updateView(store, null, later).versions, [{ version: '0.3.1', kind: 'tag' }])
})

test('no automatic request by default; independent credential-free GET, TTL, manual bypass and ETag revalidation', async () => {
  const seen: Array<[string, RequestInit | undefined]> = []
  let clock = NOW
  const opts = { now: () => clock, fetch: async (url: unknown, init?: RequestInit) => {
    seen.push([String(url), init])
    if (clock !== NOW) return new Response(null, { status: 304 })
    return String(url) === releases
      ? Response.json([{ tag_name: 'v1.0.0' }], { headers: { ETag: 'W/"rel"' } })
      : Response.json([{ name: 'v1.0.1' }], { headers: { ETag: '"tag"' } })
  } }
  for (const raw of [null, [], '{', {}, { checkUpdates: 'true' }, { checkUpdates: 1 }]) {
    await checkForUpdates(restoreUpdates(raw), opts)
  }
  assert.equal(seen.length, 0)
  const first = await checkForUpdates({ ...off, checkUpdates: true }, opts)
  assert.deepEqual(seen.map(s => s[0]), [releases, tags])
  for (const [, init] of seen) {
    assert.deepEqual(init, { method: 'GET', headers: { Accept: 'application/vnd.github+json' },
      redirect: 'manual', credentials: 'omit', signal: init?.signal })
    assert.doesNotMatch(JSON.stringify(init), /authorization|bearer|cookie|hostname|serverId|pairing|token/i)
  }
  clock += UPDATE_TTL - 1
  await checkForUpdates(first.store, opts)
  assert.equal(seen.length, 2)
  const second = await checkForUpdates(first.store, { ...opts, manual: true })
  assert.deepEqual(seen.slice(2).map(([, init]) => new Headers(init?.headers).get('if-none-match')), ['W/"rel"', '"tag"'])
  assert.equal(second.store.releases?.checkedAt, clock)
  assert.equal(second.store.tags?.checkedAt, clock)
  assert.equal(nextCheckAt(second.store), clock + UPDATE_TTL)
  clock += UPDATE_TTL
  assert.equal(updateView(second.store, null, clock).source, 'unavailable')
  const third = await checkForUpdates(second.store, opts)
  assert.equal(seen.length, 6)
  assert.equal(updateView(third.store, null, clock).latestVersion, '1.0.1')
})

test('unsolicited 304 or invalid stored cache cannot establish a release', async () => {
  const previous = { ...off, releases: { checkedAt: NOW, etag: '"a"', items: [{ version: '1.2.3;id' }] } }
  const { store } = await checkForUpdates(previous, { ...manual, fetch: async () => new Response(null, { status: 304 }) })
  assert.deepEqual(store, off)
})

test('P1-2: a single malformed field invalidates the whole opt-in and cache', async () => {
  const cache = { checkedAt: NOW - UPDATE_TTL, etag: '"ok"', items: [{ version: '0.3.9' }] }
  const optedIn = { checkUpdates: true, ignoredVersion: '0.3.9', releases: cache }
  let calls = 0
  for (const malformed of [
    { checkUpdates: true }, { ...optedIn, extra: 1 }, { ...optedIn, ignoredVersion: 1 },
    { ...optedIn, retryAt: -1 }, { ...optedIn, tags: 'not a cache' },
    { ...optedIn, tags: { ...cache, items: [null] } },
    { ...optedIn, releases: { ...cache, etag: 'not quoted' } },
    { ...optedIn, releases: { ...cache, checkedAt: NOW + 1 } },
    { ...optedIn, releases: { ...cache, items: [{ version: '1.0.0', excluded: 'true' }] } },
    { ...optedIn, releases: { ...cache, items: [{ version: '1.0.0', summary: {} }] } },
    { ...optedIn, excludedVersions: ['1.0.0', '1.0.0'] }, { ...optedIn, releaseOnly: 'false' }
  ]) {
    const restored = restoreUpdates(malformed, NOW)
    assert.deepEqual(restored, off)
    await checkForUpdates(restored, { now, fetch: async () => { calls++; return Response.json([]) } })
  }
  assert.equal(calls, 0)
})

test('P1-2: mismatched 304 invalidates cache validators and cannot promote a denied release', async () => {
  const previous = { ...off,
    releases: { checkedAt: NOW - UPDATE_TTL, etag: '"rel"', items: [
      { version: '9.0.0', excluded: true as const }, { version: '0.4.0' }
    ] },
    tags: { checkedAt: NOW - UPDATE_TTL, etag: '"tag"', items: [{ version: '9.0.0' }] }
  }
  const seen: Array<string | null> = []
  const result = await checkForUpdates(previous, { ...manual, fetch: async (_, init) => {
    seen.push(new Headers(init?.headers).get('if-none-match'))
    return new Response(null, { status: 304, headers: { ETag: '"other"' } })
  } })
  assert.deepEqual(seen.slice(), ['"rel"', '"tag"'])
  assert.equal(result.errorCode, 'updates.failed')
  assert.equal(result.store.releases, undefined)
  assert.equal(result.store.tags, undefined)
  assert.equal(updateView(result.store, null, NOW).latestVersion, null)
  const next = await checkForUpdates(result.store, { ...manual, fetch: async (url, init) => {
    seen.push(new Headers(init?.headers).get('if-none-match'))
    return String(url) === releases ? offline() : Response.json([{ name: 'v9.0.0' }])
  } })
  assert.deepEqual(seen.slice(2), [null, null])
  assert.deepEqual(updateView(next.store, null, NOW).versions, [])
  const matched = await checkForUpdates(previous, { ...manual, fetch: async (_, init) => new Response(null, {
    status: 304, headers: { ETag: new Headers(init?.headers).get('if-none-match')! }
  }) })
  assert.deepEqual(updateView(matched.store, null, NOW).versions, [{ version: '0.4.0', kind: 'release' }])
})

test('P1-3: exclusions survive page churn, reloads, malformed pages and ambiguous releases until explicitly published', async () => {
  let store = off
  async function refresh(rows: unknown[]) {
    const result = await checkForUpdates(restoreUpdates(JSON.parse(JSON.stringify(store)), NOW), {
      ...manual, fetch: async url => String(url) === releases ? Response.json(rows) :
        Response.json([{ name: 'v9.0.0' }, { name: 'v8.0.0' }])
    })
    store = result.store
    return updateView(store, null, NOW)
  }
  assert.equal((await refresh([{ tag_name: 'v9.0.0', prerelease: true }, { tag_name: 'v8.0.0', draft: true }])).latestVersion, null)
  const fullPage = Array.from({ length: 30 }, (_, n) => ({ tag_name: `v1.0.${n}` }))
  assert.equal((await refresh(fullPage)).latestVersion, '1.0.29')
  assert.equal((await refresh([null])).latestVersion, '1.0.29')
  assert.equal((await refresh([{ tag_name: 'v9.0.0' }])).latestVersion, null)
  assert.equal((await refresh([])).latestVersion, null)
  const published = await refresh([{ tag_name: 'v9.0.0', draft: false, prerelease: false }])
  assert.deepEqual(published.versions, [{ version: '9.0.0', kind: 'release' }])
  assert.deepEqual((await refresh([])).versions, [{ version: '9.0.0', kind: 'tag' }])
})

test('P1-3: a malformed element rejects the entire Releases or Tags response, including any valid prefix', async () => {
  for (const bad of [null, 'invalid', [], {}, { tag_name: 1, name: 1 }]) {
    const result = await checkForUpdates(off, { ...manual, fetch: async url => Response.json([
      String(url) === releases ? { tag_name: 'v1.0.0' } : { name: 'v2.0.0' }, bad
    ]) })
    assert.equal(result.errorCode, 'updates.failed')
    assert.deepEqual(result.store, off)
  }
})

test('P1-3: bounded exclusion history fails closed instead of evicting an old denied tag', async () => {
  const previous = { ...off, excludedVersions: Array.from({ length: 512 }, (_, i) => `9.1.${i}`) }
  const result = await checkForUpdates(previous, { ...manual, fetch: async url => String(url) === releases
    ? Response.json([{ tag_name: 'v9.2.0', draft: true }, { tag_name: 'v1.0.0', draft: false, prerelease: false }])
    : Response.json([{ name: 'v9.1.0' }, { name: 'v9.2.0' }]) })
  const restored = restoreUpdates(result.store, NOW)
  assert.equal(restored.releaseOnly, true)
  assert.equal(updateView(restored, null, NOW).latestVersion, '1.0.0')
})

for (const status of [403, 429]) {
  test(`${status} honors Retry-After and skips Tags, even on repeated manual checks`, async () => {
    const seen: string[] = []
    const retry = status === 403 ? '120' : new Date(NOW + 120_000).toUTCString()
    const fetch = async (url: unknown) => {
      seen.push(String(url))
      return new Response(null, { status, headers: { 'Retry-After': retry } })
    }
    const { store } = await checkForUpdates(off, { ...manual, fetch })
    assert.equal(store.retryAt, NOW + 120_000)
    await checkForUpdates(store, { ...manual, fetch })
    assert.deepEqual(seen, [releases])
    await checkForUpdates(store, { ...manual, fetch, now: () => NOW + 120_000 })
    assert.deepEqual(seen, [releases, releases])
  })
}

test('rate limit on Tags retains release results with a fallback backoff', async () => {
  const { store } = await checkForUpdates(off, { ...manual, fetch: async url =>
    String(url) === releases ? Response.json([{ tag_name: 'v0.4.0' }]) : new Response(null, { status: 429 }) })
  const view = updateView(store, null, NOW)
  assert.equal(view.latestVersion, '0.4.0')
  assert.equal(view.errorCode, 'updates.rateLimited')
  assert.ok(view.retryAt! > NOW)
})

test('redirects and oversize content-length or streamed responses are cancelled', async () => {
  for (const mode of ['redirect', 'length', 'chunks']) {
    let cancelled = 0
    let chunks = 0
    const { store } = await checkForUpdates(off, { ...manual, fetch: async () => new Response(new ReadableStream({
      pull(c) { chunks++; c.enqueue(new Uint8Array(65_536)) },
      cancel() { cancelled++ }
    }), mode === 'redirect' ? { status: 302, headers: { Location: 'https://example.com/' } } :
      mode === 'length' ? { headers: { 'content-length': '1048577' } } : {}) })
    assert.equal(cancelled, 2)
    assert.ok(mode === 'chunks' ? chunks >= 34 && chunks <= 36 : chunks <= 2)
    assert.deepEqual(store, off)
  }
})

test('8 second deadline aborts a stalled request and a stalled body', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signals: AbortSignal[] = []
  const result = checkForUpdates(off, { ...manual, fetch: async (url, init) => {
    const signal = init!.signal!
    signals.push(signal)
    if (String(url) === releases) return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    return new Response(new ReadableStream())
  } })
  t.mock.timers.tick(7999)
  assert.equal(signals[0]?.aborted, false)
  t.mock.timers.tick(1)
  await new Promise<void>(r => setImmediate(r))
  assert.equal(signals[0]?.aborted, true)
  assert.equal(signals[1]?.aborted, false)
  t.mock.timers.tick(8000)
  assert.equal((await result).errorCode, 'updates.timeout')
  assert.equal(signals[1]?.aborted, true)
})

test('offline inference uses only fresh successful Fleet snapshots; stale cache is view-only', async () => {
  const fleet: FleetSnapshot = {
    ok: true, serverTime: NOW, fetchedAt: NOW, uptimeMs: 1,
    servers: ['0.3.9', '0.3.10', '99.0.1-rc', '01.2.3', 'v2.3.4', '3.0.0+build'].map((version, i) => ({
      serverId: `node-${i}`, meta: { version }, endpoint: null, activeSessions: 0, connectedAt: NOW, lastSeenAt: NOW
    }))
  }
  const { store } = await checkForUpdates({ ...off,
    tags: { checkedAt: NOW - UPDATE_TTL, items: [{ version: '0.3.1' }] }
  }, { ...manual, fetch: offline })
  const view = updateView(store, fleet, NOW)
  assert.equal(view.source, 'fleet')
  assert.equal(view.latestVersion, '0.3.10')
  assert.equal(view.stale, true)
  assert.deepEqual(view.versions, [{ version: '0.3.1', kind: 'tag' }])
  assert.equal(updateView(store, fleet, NOW + 60_000).source, 'unavailable')
  assert.equal(updateView(store, { ok: false, fetchedAt: NOW, error: '' }, NOW).latestVersion, null)
  assert.equal(updateView(store, null, NOW).latestVersion, null)
})
