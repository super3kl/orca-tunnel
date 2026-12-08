/**
 * Orca trusted-worker entry: secrets, storage, settings, status bar, commands, RPCs.
 */
import { execFile } from 'node:child_process'
import { hostname } from 'node:os'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { BridgeClient } from './bridge-client.ts'
import { redactSecrets, rewritePairingEndpoint } from './pairing.ts'
import {
  clientEndpointFor,
  normalizeConfig,
  SECRET_KEYS,
  statusLabel,
  STORAGE_KEYS,
  suggestServerId,
  type BridgeState,
  type RelayConfig
} from './protocol.ts'
import { validateToken } from './wire.mjs'

const execFileAsync = promisify(execFile)

const DEFAULT_PLUGIN_KEY = 'local.orca-tunnel'
const CLI_TIMEOUT_MS = 10_000
const CLI_MAX_BUFFER = 2 * 1024 * 1024

export type RunOrcaCli = (args: readonly string[]) => Promise<{ stdout: string; stderr: string }>

export type WorkerOptions = {
  /** Override for `orca` CLI invocations (unit tests). */
  runOrcaCli?: RunOrcaCli
}

let orcaRef: OrcaWorkerApi | null = null
let bridge: BridgeClient | null = null
let config: RelayConfig = normalizeConfig({}, suggestServerId(hostname()))
let token = ''
let disposed = false
let activationGen = 0
let lastState: BridgeState | null = null
let cachedPluginKey: string | null = null
let workerOptions: WorkerOptions = {}

/** Inject CLI / test doubles before `activate` / `mountWorker`. Cleared by `deactivate`. */
export function setWorkerOptions(options: WorkerOptions = {}): void {
  workerOptions = options
  cachedPluginKey = null
}

function publish(state: BridgeState): void {
  lastState = state
  orcaRef?.panels.post('orcaTunnel.state', state)
  void updateStatusBar(state)
}

function statusBarTooltip(state: BridgeState): string {
  const label = statusLabel(state.status)
  const head =
    state.status === 'connected' && state.latencyMs != null
      ? `Orca Tunnel: ${label} (${Math.round(state.latencyMs)}ms)`
      : `Orca Tunnel: ${label}`
  return `${head} — Click to open status panel`
}

function formatStatusSummary(
  state: BridgeState,
  opts?: { includeSessions?: boolean; workspaceNote?: boolean }
): string {
  const parts: string[] = []
  const label = statusLabel(state.status)
  if (state.status === 'connected' && state.latencyMs != null) {
    parts.push(`Orca Tunnel: ${label} (${Math.round(state.latencyMs)}ms)`)
  } else {
    parts.push(`Orca Tunnel: ${label}`)
  }
  if (state.clientEndpoint) parts.push(state.clientEndpoint)
  if (opts?.includeSessions) {
    const n = state.activeSessions
    parts.push(`${n} active session${n === 1 ? '' : 's'}`)
  }
  let text = parts.join(' · ')
  if (opts?.workspaceNote) {
    text += ' — Switch to a workspace to view the full panel'
  }
  return text
}

async function updateStatusBar(state: BridgeState): Promise<void> {
  if (!orcaRef) return
  let text = 'Orca Tunnel: Off'
  let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
  switch (state.status) {
    case 'connected':
      text =
        state.latencyMs != null
          ? `Orca Tunnel: Connected ${Math.round(state.latencyMs)}ms`
          : 'Orca Tunnel: Connected'
      tone = 'success'
      break
    case 'starting':
      text = 'Orca Tunnel: Starting'
      tone = 'accent'
      break
    case 'reconnecting':
      text = 'Orca Tunnel: Reconnecting'
      tone = 'warning'
      break
    case 'error':
      text = 'Orca Tunnel: Error'
      tone = 'danger'
      break
    default:
      text = 'Orca Tunnel: Off'
      tone = 'neutral'
  }
  try {
    await orcaRef.host.call('statusBar.update', {
      id: 'orca-tunnel',
      text,
      tone,
      tooltip: statusBarTooltip(state),
      icon: 'plug'
    })
  } catch {
    // Status bar may be unavailable in tests / non-desktop.
  }
}

function ensureBridge(): BridgeClient {
  if (!bridge) {
    bridge = new BridgeClient({
      config,
      token,
      onStateChange: (state) => publish(state)
    })
  } else {
    bridge.updateConfig(config)
    bridge.setToken(token)
  }
  return bridge
}

function currentState(): BridgeState {
  if (bridge) return bridge.getState()
  return (
    lastState ?? {
      status: 'stopped',
      config: { ...config },
      hasToken: token.length > 0,
      latencyMs: null,
      connectedAt: null,
      activeSessions: 0,
      lastError: null,
      clientEndpoint: clientEndpointFor(config),
      logs: []
    }
  )
}

async function loadPersistedSnapshot(orca: OrcaWorkerApi): Promise<{
  config: RelayConfig
  token: string
}> {
  const suggested = suggestServerId(hostname())
  let nextConfig = normalizeConfig({}, suggested)

  const stored = await orca.storage.get(STORAGE_KEYS.config)
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    nextConfig = normalizeConfig(stored as Partial<RelayConfig>, suggested)
  }

  try {
    const settings = await orca.settings.get()
    const patch: Partial<RelayConfig> = {}
    if (typeof settings.relayHost === 'string' && settings.relayHost.trim()) {
      patch.relayHost = settings.relayHost.trim()
    }
    if (typeof settings.serverId === 'string' && settings.serverId.trim()) {
      patch.serverId = settings.serverId.trim()
    }
    if (typeof settings.localOrcaPort === 'number') {
      patch.localOrcaPort = settings.localOrcaPort
    }
    if (typeof settings.autoConnect === 'boolean') {
      patch.autoConnect = settings.autoConnect
    }
    if (Object.keys(patch).length > 0) {
      nextConfig = normalizeConfig({ ...nextConfig, ...patch }, nextConfig.serverId)
    }
  } catch {
    // settings may be unavailable
  }

  const secret = await orca.secrets.get(SECRET_KEYS.token)
  return {
    config: nextConfig,
    token: typeof secret === 'string' ? secret : ''
  }
}

async function persistConfig(orca: OrcaWorkerApi): Promise<void> {
  const toStore: RelayConfig = { ...config }
  await orca.storage.set(STORAGE_KEYS.config, toStore)
  try {
    await orca.settings.set('relayHost', config.relayHost)
    await orca.settings.set('serverId', config.serverId)
    await orca.settings.set('localOrcaPort', config.localOrcaPort)
    await orca.settings.set('autoConnect', config.autoConnect)
  } catch {
    // ignore settings write failures in tests
  }
}

/** Exact argv for Orca 1.4.295: Desktop = `pair --json`, Mobile = `pair --mobile --json`. */
export function orcaPairArgs(platform: 'desktop' | 'mobile'): string[] {
  return platform === 'mobile' ? ['pair', '--mobile', '--json'] : ['pair', '--json']
}

/** Run `orca` with argv; returns stdout even when the CLI exits non-zero with JSON on stdout. */
export async function runOrcaCli(
  args: readonly string[],
  opts?: { timeout?: number; maxBuffer?: number }
): Promise<{ stdout: string; stderr: string }> {
  const cli = process.env.ORCA_CLI_COMMAND || 'orca'
  try {
    const { stdout, stderr } = await execFileAsync(cli, [...args], {
      encoding: 'utf8',
      timeout: opts?.timeout ?? CLI_TIMEOUT_MS,
      maxBuffer: opts?.maxBuffer ?? CLI_MAX_BUFFER,
      shell: false
    })
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
    if (typeof e.stdout === 'string') {
      return { stdout: e.stdout, stderr: String(e.stderr ?? '') }
    }
    throw err
  }
}

function activeRunOrcaCli(): RunOrcaCli {
  return workerOptions.runOrcaCli ?? runOrcaCli
}

async function runOrcaPair(platform: 'desktop' | 'mobile'): Promise<string> {
  const args = orcaPairArgs(platform)
  const { stdout } = workerOptions.runOrcaCli
    ? await workerOptions.runOrcaCli(args)
    : await runOrcaCli(args, { timeout: 15_000, maxBuffer: 1024 * 1024 })
  const parsed = JSON.parse(stdout) as { result?: { pairingUrl?: string }; pairingUrl?: string }
  const url = parsed.result?.pairingUrl ?? parsed.pairingUrl
  if (typeof url !== 'string' || !url) {
    throw new Error('orca pair did not return pairingUrl')
  }
  return url
}

function commandStatusText(): string {
  return statusLabel(currentState().status)
}

type PluginListEntry = { pluginKey?: unknown; status?: unknown }

function pickOrcaTunnelPluginKey(plugins: PluginListEntry[]): string | null {
  const matches = plugins.filter(
    (p) => typeof p.pluginKey === 'string' && p.pluginKey.endsWith('.orca-tunnel')
  )
  if (matches.length === 0) return null
  const running = matches.find((p) => p.status === 'running')
  const chosen = running ?? matches[0]
  return typeof chosen.pluginKey === 'string' ? chosen.pluginKey : null
}

async function resolvePluginKey(runCli: RunOrcaCli): Promise<string> {
  if (cachedPluginKey) return cachedPluginKey
  try {
    const { stdout } = await runCli(['plugin', 'list', '--json'])
    const parsed = JSON.parse(stdout) as {
      result?: { plugins?: PluginListEntry[] }
      plugins?: PluginListEntry[]
    }
    const plugins = parsed.result?.plugins ?? parsed.plugins ?? []
    const key = pickOrcaTunnelPluginKey(Array.isArray(plugins) ? plugins : [])
    // Only cache a real match; never permanently cache the local fallback.
    if (key) {
      cachedPluginKey = key
      return key
    }
  } catch {
    // Transient list failure — fall back for this call without caching.
  }
  return DEFAULT_PLUGIN_KEY
}

function isPluginNotFoundCode(code: string): boolean {
  return (
    code === 'plugin_not_found' ||
    code === 'unknown_plugin' ||
    code === 'not_found' ||
    /not[_-]?found|unknown[_-]?plugin/i.test(code)
  )
}

async function notifyStatusSafe(body: string): Promise<void> {
  if (!orcaRef) return
  try {
    await orcaRef.host.call('notifications.show', {
      title: 'Orca Tunnel',
      body
    })
  } catch {
    // notifications:show may be unavailable
  }
}

function recoverableOpenSummary(
  reason: string,
  opts?: { includeSessions?: boolean; workspaceNote?: boolean }
): string {
  const summary = formatStatusSummary(currentState(), opts)
  const redacted = redactSecrets(reason, [token]).replace(/\s+/g, ' ').trim()
  if (!redacted) return summary
  // Keep the reason short so the command result stays scannable.
  const short = redacted.length > 160 ? `${redacted.slice(0, 157)}...` : redacted
  return `${summary} — ${short}`
}

async function openStatusPanel(runCli: RunOrcaCli): Promise<string> {
  const pluginKey = await resolvePluginKey(runCli)
  let parsed: {
    ok?: unknown
    error?: { code?: unknown; message?: unknown }
  }
  try {
    const { stdout } = await runCli([
      'plugin',
      'open',
      pluginKey,
      '--panel',
      'orca-tunnel',
      '--json'
    ])
    parsed = JSON.parse(stdout) as typeof parsed
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const summary = recoverableOpenSummary(msg)
    await notifyStatusSafe(summary)
    return summary
  }

  if (parsed.ok === true) {
    return formatStatusSummary(currentState())
  }

  const code = typeof parsed.error?.code === 'string' ? parsed.error.code : ''
  if (isPluginNotFoundCode(code)) {
    cachedPluginKey = null
  }

  if (code === 'no_workspace') {
    const summary = formatStatusSummary(currentState(), {
      includeSessions: true,
      workspaceNote: true
    })
    await notifyStatusSafe(summary)
    return summary
  }

  const raw =
    typeof parsed.error?.message === 'string' && parsed.error.message
      ? parsed.error.message
      : `plugin open failed${code ? ` (${code})` : ''}`
  const summary = recoverableOpenSummary(raw)
  await notifyStatusSafe(summary)
  return summary
}

export default async function activate(
  orca: OrcaWorkerApi,
  options?: WorkerOptions
): Promise<void> {
  if (options) {
    workerOptions = { ...workerOptions, ...options }
  }
  const runCli = activeRunOrcaCli()
  orcaRef = orca
  disposed = false
  const gen = ++activationGen

  const loaded = await loadPersistedSnapshot(orca)
  // Fence: deactivate() during pending persistence must leave ZERO registrations / sockets.
  if (disposed || gen !== activationGen) return

  config = loaded.config
  token = loaded.token
  ensureBridge()
  publish(currentState())

  if (disposed || gen !== activationGen) return

  orca.commands.register('orca-tunnel.openPanel', async () => openStatusPanel(runCli))
  orca.commands.register('orca-tunnel.connect', async () => {
    const state = await ensureBridge().connect()
    publish(state)
    return commandStatusText()
  })
  orca.commands.register('orca-tunnel.disconnect', async () => {
    const state = await ensureBridge().disconnect()
    publish(state)
    return commandStatusText()
  })
  orca.commands.register('orca-tunnel.reconnect', async () => {
    const state = await ensureBridge().reconnect()
    publish(state)
    return commandStatusText()
  })

  orca.panels.handle('orcaTunnel.getState', async () => currentState())

  orca.panels.handle('orcaTunnel.saveConfig', async (input) => {
    config = normalizeConfig({ ...config, ...(input ?? {}) }, config.serverId)
    await persistConfig(orca)
    ensureBridge().updateConfig(config)
    const state = currentState()
    publish(state)
    return state
  })

  orca.panels.handle('orcaTunnel.setToken', async ({ token: next }) => {
    if (!validateToken(next)) {
      const err = new Error('Invalid token (16-256 chars of A-Za-z0-9._~-)') as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }
    token = next
    await orca.secrets.set(SECRET_KEYS.token, token)
    ensureBridge().setToken(token)
    const state = currentState()
    publish(state)
    return state
  })

  orca.panels.handle('orcaTunnel.clearToken', async () => {
    token = ''
    await orca.secrets.delete(SECRET_KEYS.token)
    ensureBridge().setToken('')
    const state = currentState()
    publish(state)
    return state
  })

  orca.panels.handle('orcaTunnel.connect', async () => {
    const state = await ensureBridge().connect()
    publish(state)
    return state
  })

  orca.panels.handle('orcaTunnel.disconnect', async () => {
    const state = await ensureBridge().disconnect()
    publish(state)
    return state
  })

  orca.panels.handle('orcaTunnel.reconnect', async () => {
    const state = await ensureBridge().reconnect()
    publish(state)
    return state
  })

  orca.panels.handle('orcaTunnel.ping', async () => {
    ensureBridge().ping()
    // Give a brief moment for pong on a live connection
    await new Promise((r) => setTimeout(r, 50))
    const state = currentState()
    publish(state)
    return state
  })

  orca.panels.handle('orcaTunnel.generatePairing', async (input) => {
    const platform = input?.platform === 'mobile' ? 'mobile' : 'desktop'
    if (!config.relayHost || !config.serverId) {
      return { ok: false as const, error: 'Configure relayHost and serverId first' }
    }
    try {
      const pairingUrl = await runOrcaPair(platform)
      const rewritten = rewritePairingEndpoint(pairingUrl, config.relayHost, config.serverId)
      if (!rewritten.ok) return { ok: false as const, error: rewritten.error }
      return { ok: true as const, pairingUrl: rewritten.pairingUrl, endpoint: rewritten.endpoint }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), [token])
      return { ok: false as const, error: msg }
    }
  })

  orca.panels.handle('orcaTunnel.rewritePairing', async ({ pairing }) => {
    if (!config.relayHost || !config.serverId) {
      return { ok: false as const, error: 'Configure relayHost and serverId first' }
    }
    const rewritten = rewritePairingEndpoint(pairing, config.relayHost, config.serverId)
    if (!rewritten.ok) return { ok: false as const, error: rewritten.error }
    return { ok: true as const, pairingUrl: rewritten.pairingUrl, endpoint: rewritten.endpoint }
  })

  orca.panels.handle('orcaTunnel.clearLogs', async () => {
    ensureBridge().clearLogs()
    const state = currentState()
    publish(state)
    return state
  })

  // Fenced autoConnect: deactivate during activation must not spawn a bridge afterwards.
  if (config.autoConnect && token && config.relayHost) {
    queueMicrotask(() => {
      if (disposed || gen !== activationGen) return
      void ensureBridge()
        .connect()
        .then((state) => {
          if (disposed || gen !== activationGen) return
          publish(state)
        })
        .catch(() => {
          /* logged via bridge */
        })
    })
  }
}

export async function deactivate(): Promise<void> {
  disposed = true
  activationGen++
  if (bridge) {
    await bridge.dispose()
    bridge = null
  }
  orcaRef = null
  lastState = null
  cachedPluginKey = null
  workerOptions = {}
}
