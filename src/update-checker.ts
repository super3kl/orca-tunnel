import {
  compareVersions, GITHUB_REPO, isStableVersion, PLUGIN_VERSION,
  type FleetResult, type MessageKey, type UpdatePrefs, type UpdateVersion, type UpdateView
} from './protocol.ts'

export const UPDATE_TTL = 24 * 60 * 60 * 1000
// Four missed 15-second polls make the inferred target unreliable.
const FLEET_TTL = 60_000
const BODY_LIMIT = 1024 * 1024
const ENDPOINTS = ['releases', 'tags'] as const
type Endpoint = typeof ENDPOINTS[number]
const EXCLUSION_LIMIT = 512
type CacheItem = { version: string; summary?: string; excluded?: true }
type Page = { items: CacheItem[]; published: string[] }
export type EndpointCache = { etag?: string; checkedAt: number; items: CacheItem[] }
export type UpdateStore = UpdatePrefs & Partial<Record<Endpoint, EndpointCache>> & {
  retryAt?: number
  /** Canonical versions denied by any previous Releases page. */
  excludedVersions?: string[]
  /** On overflow, require an explicitly published release rather than evicting exclusions. */
  releaseOnly?: true
}

type CheckOptions = {
  fetch?: typeof globalThis.fetch
  now?: () => number
  signal?: AbortSignal
  manual?: boolean
}

function cleanSummary(body: unknown): string {
  if (typeof body !== 'string') return ''
  // Limit work even on malformed markup. Display only as Text, never Markdown.
  const plain = body.slice(0, 4096)
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<[^>]*(?:>|$)|>/g, ' ')
    .replace(/\s+/g, ' ').trim()
  return Array.from(plain).slice(0, 300).join('').trimEnd()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

function parseItems(endpoint: Endpoint, raw: unknown): Page | null {
  if (!Array.isArray(raw) || raw.length > 30) return null
  const items: CacheItem[] = []
  const published: string[] = []
  for (const row of raw) {
    if (!isRecord(row)) return null
    const tag = endpoint === 'releases' ? row.tag_name : row.name
    if (typeof tag !== 'string' || !tag) return null
    if (endpoint === 'releases' && (
      ('draft' in row && typeof row.draft !== 'boolean') ||
      ('prerelease' in row && typeof row.prerelease !== 'boolean') ||
      (row.body != null && typeof row.body !== 'string')
    )) return null
    if (tag.length > 32 || !tag.startsWith('v')) continue
    const version = tag.slice(1)
    if (!isStableVersion(version)) continue
    if (endpoint === 'tags') items.push({ version })
    else if (row.draft || row.prerelease) items.push({ version, excluded: true })
    else {
      items.push({ version, summary: cleanSummary(row.body) })
      if (row.draft === false && row.prerelease === false) published.push(version)
    }
  }
  return { items, published }
}

// A page omission (including a full 30-row page) is not evidence of publication.
// Only an explicit stable Release can lift a denial. Conflicting rows fail closed.
function retainExclusions(store: UpdateStore, published?: string[]) {
  const denied = new Set(store.excludedVersions)
  for (const version of published ?? []) denied.delete(version)
  const cache = store.releases
  for (const item of cache?.items ?? []) {
    if (item.excluded) denied.add(item.version)
  }
  const overflow = denied.size > EXCLUSION_LIMIT
  if (overflow) store.releaseOnly = true
  if (cache) {
    // A restored or revalidated release-only cache was filtered on its original 200.
    const requireProof = store.releaseOnly && (overflow || published !== undefined)
    cache.items = cache.items.filter(item => !denied.has(item.version) &&
      (!requireProof || published?.includes(item.version)))
  }
  if (denied.size && !store.releaseOnly) store.excludedVersions = [...denied]
  else delete store.excludedVersions
}

function validEtag(value: unknown): value is string {
  return typeof value === 'string' && /^(?:W\/)?"[!#-~]{1,200}"$/.test(value)
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15
}

function restoreCache(endpoint: Endpoint, raw: unknown, now: number): EndpointCache | undefined {
  if (!isRecord(raw) || Object.keys(raw).some(k => !['checkedAt', 'etag', 'items'].includes(k))) return
  const { checkedAt, etag, items } = raw
  if (!timestamp(checkedAt) || checkedAt > now || !Array.isArray(items) || items.length > 30) return
  const restored: EndpointCache = { checkedAt, items: [] }
  if ('etag' in raw) {
    if (!validEtag(etag)) return
    restored.etag = etag
  }
  const keys = endpoint === 'tags' ? ['version'] : ['version', 'summary', 'excluded']
  for (const item of items) {
    if (!isRecord(item) || Object.keys(item).some(k => !keys.includes(k)) || !isStableVersion(item.version)) return
    const entry: CacheItem = { version: item.version }
    if ('excluded' in item) {
      if (item.excluded !== true || 'summary' in item) return
      entry.excluded = true
    } else if ('summary' in item) {
      if (typeof item.summary !== 'string' || item.summary.length > 600 || cleanSummary(item.summary) !== item.summary) return
      entry.summary = item.summary
    }
    restored.items.push(entry)
  }
  return restored
}

export function restoreUpdates(raw: unknown, now = Date.now()): UpdateStore {
  const off = { checkUpdates: false, ignoredVersion: null }
  const keys = ['checkUpdates', 'ignoredVersion', 'retryAt', 'excludedVersions', 'releaseOnly', ...ENDPOINTS]
  if (!isRecord(raw) || Object.keys(raw).some(k => !keys.includes(k)) ||
      !Object.hasOwn(raw, 'checkUpdates') || !Object.hasOwn(raw, 'ignoredVersion') ||
      typeof raw.checkUpdates !== 'boolean' ||
      (raw.ignoredVersion !== null && !isStableVersion(raw.ignoredVersion))) return off
  const store: UpdateStore = { checkUpdates: raw.checkUpdates, ignoredVersion: null }
  if (raw.ignoredVersion && compareVersions(raw.ignoredVersion, PLUGIN_VERSION) === 1) {
    store.ignoredVersion = raw.ignoredVersion
  }
  if ('retryAt' in raw) {
    if (!timestamp(raw.retryAt)) return off
    if (raw.retryAt > now) store.retryAt = raw.retryAt
  }
  if ('excludedVersions' in raw) {
    const denied = raw.excludedVersions
    if (!Array.isArray(denied) || denied.length > EXCLUSION_LIMIT || !Array.from(denied).every(isStableVersion) ||
        new Set(denied).size !== denied.length) return off
    store.excludedVersions = denied
  }
  if ('releaseOnly' in raw) {
    if (raw.releaseOnly !== true || store.excludedVersions) return off
    store.releaseOnly = true
  }
  for (const key of ENDPOINTS) {
    if (!(key in raw)) continue
    const cache = restoreCache(key, raw[key], now)
    if (!cache) return off
    store[key] = cache
  }
  // Also migrate valid excluded markers from earlier v1 endpoint caches.
  retainExclusions(store)
  return store
}

function lastCheck(store: UpdateStore): number | null {
  const last = Math.max(store.tags?.checkedAt ?? -1, store.releases?.checkedAt ?? -1)
  return last < 0 ? null : last
}

export function nextCheckAt(store: UpdateStore): number {
  const last = lastCheck(store)
  return Math.max(store.retryAt ?? 0, last == null ? 0 : last + UPDATE_TTL)
}

function githubVersions(store: UpdateStore, since: number): UpdateVersion[] {
  const denied = new Set(store.excludedVersions)
  for (const item of store.releases?.items ?? []) {
    if (item.excluded) denied.add(item.version)
  }
  const found = new Map<string, UpdateVersion>()
  for (const endpoint of ENDPOINTS) {
    const cache = store[endpoint]
    if (!cache || cache.checkedAt <= since || (store.releaseOnly && endpoint === 'tags')) continue
    for (const { version, summary } of cache.items) {
      if (found.has(version) || denied.has(version)) continue
      found.set(version, endpoint === 'tags' ? { version, kind: 'tag' } :
        { version, kind: 'release', ...(summary ? { summary } : {}) })
    }
  }
  return [...found.values()].sort((a, b) => compareVersions(b.version, a.version)!).slice(0, 6)
}

export function updateView(
  store: UpdateStore, fleet: FleetResult | null, now = Date.now(), checking = false, errorCode?: MessageKey
): UpdateView {
  const versions = githubVersions(store, now - UPDATE_TTL)
  const view: UpdateView = {
    currentVersion: PLUGIN_VERSION, checkUpdates: store.checkUpdates, ignoredVersion: store.ignoredVersion,
    checkedAt: lastCheck(store), checking, stale: false, versions,
    source: 'unavailable', latestVersion: null
  }
  if (errorCode) view.errorCode = errorCode
  if (store.retryAt && store.retryAt > now) {
    view.retryAt = store.retryAt
    view.errorCode = 'updates.rateLimited'
  }
  if (versions.length) {
    view.source = 'github'
    view.latestVersion = versions[0]!.version
    view.expiresAt = Math.min(...ENDPOINTS.map(k => (store[k]?.checkedAt ?? -Infinity) + UPDATE_TTL)
      .filter(expiry => expiry > now))
  } else {
    view.versions = githubVersions(store, -1)
    view.stale = view.versions.length > 0
    if (fleet?.ok && fleet.fetchedAt <= now && now - fleet.fetchedAt < FLEET_TTL) {
      for (const node of fleet.servers) {
        const value = node.meta?.version
        if (!isStableVersion(value)) continue
        if (!view.latestVersion || compareVersions(value, view.latestVersion) === 1) {
          view.latestVersion = value
          view.source = 'fleet'
          view.expiresAt = fleet.fetchedAt + FLEET_TTL
        }
      }
    }
  }
  return view
}

function retryTime(headers: Headers, now: number): number {
  const value = headers.get('retry-after')?.trim() ?? ''
  const retry = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value)
  if (timestamp(retry) && retry > now) return retry
  const reset = Number(headers.get('x-ratelimit-reset')) * 1000
  return timestamp(reset) && reset > now ? reset : now + 60 * 60 * 1000
}

async function readItems(response: Response, endpoint: Endpoint, signal: AbortSignal) {
  if (!response.body || Number(response.headers.get('content-length')) > BODY_LIMIT) return null
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let text = ''
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) return parseItems(endpoint, JSON.parse(text + decoder.decode()))
      bytes += value.byteLength
      if (bytes > BODY_LIMIT) return null
      text += decoder.decode(value, { stream: true })
    }
    return null
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

// Deliberately no relay configuration or authenticated client in this API.
async function requestEndpoint(
  endpoint: Endpoint, cache: EndpointCache | undefined,
  { fetch = globalThis.fetch, signal, now = Date.now }: CheckOptions
): Promise<{ cache?: EndpointCache; published?: string[]; invalidate?: true; retryAt?: number; errorCode?: MessageKey }> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, 8000)
  let response: Response | undefined
  try {
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json' }
    if (cache?.etag) headers['If-None-Match'] = cache.etag
    response = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/${endpoint}?per_page=30`, {
      method: 'GET', headers, credentials: 'omit', redirect: 'manual', signal: controller.signal
    })
    controller.signal.throwIfAborted()
    if (response.status === 403 || response.status === 429) {
      return { retryAt: retryTime(response.headers, now()) }
    }
    const etag = response.headers.get('etag')
    if (response.status === 304) {
      if (!cache?.etag || (etag !== null && etag !== cache.etag)) {
        return { invalidate: true, errorCode: 'updates.failed' }
      }
      return { cache: { ...cache, checkedAt: now() } }
    }
    if (response.status !== 200) return { errorCode: 'updates.failed' }
    const page = await readItems(response, endpoint, controller.signal)
    controller.signal.throwIfAborted()
    if (!page) return { errorCode: 'updates.failed' }
    return {
      cache: { checkedAt: now(), items: page.items, ...(validEtag(etag) ? { etag } : {}) },
      published: page.published
    }
  } catch {
    return { errorCode: controller.signal.aborted ? 'updates.timeout' : 'updates.failed' }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {})
    controller.abort()
  }
}

export async function checkForUpdates(
  previous: UpdateStore, options: CheckOptions = {}
): Promise<{ store: UpdateStore; errorCode?: MessageKey }> {
  const now = options.now ?? Date.now
  const store = restoreUpdates(previous, now())
  if (store.retryAt || (!options.manual && (!store.checkUpdates || now() < nextCheckAt(store)))) {
    return { store }
  }
  let errorCode: MessageKey | undefined
  let success = false
  for (const endpoint of ENDPOINTS) {
    if (options.signal?.aborted) break
    const response = await requestEndpoint(endpoint, store[endpoint], options)
    if (response.retryAt) {
      store.retryAt = response.retryAt
      break
    }
    if (response.invalidate) delete store[endpoint]
    if (response.cache) {
      store[endpoint] = response.cache
      if (endpoint === 'releases') retainExclusions(store, response.published)
      success = true
    } else errorCode ??= response.errorCode
  }
  return success || !errorCode ? { store } : { store, errorCode }
}
