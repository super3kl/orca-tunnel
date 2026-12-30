import { defineCheck } from 'orca/testing'
import { PLUGIN_VERSION, type UpdateView } from './protocol.ts'
import { encodeQrRuns } from './qr.ts'

const NOW = 1_765_000_000_000
const MOBILE_PAIRING_URL = `orca://pair?code=${'A'.repeat(364 - 'orca://pair?code='.length)}`
const MOBILE_QR = encodeQrRuns(MOBILE_PAIRING_URL, { ecc: 'L' })
if (!MOBILE_QR.ok) {
  throw new Error('mobileQr fixture failed to encode a 364-character pairing URL')
}
const MOBILE_QR_EXPIRES_AT = Date.now() + 10 * 60 * 1000

export const github: UpdateView = {
  currentVersion: PLUGIN_VERSION, latestVersion: '0.3.8', source: 'github',
  versions: [
    { version: '0.3.8', kind: 'release', summary: 'Sample release notes' },
    { version: '0.3.7', kind: 'release' },
    { version: '0.3.4', kind: 'release' },
    { version: '0.3.3', kind: 'release' },
    { version: '0.3.1', kind: 'tag' },
    { version: '0.3.0', kind: 'release' }
  ],
  checkUpdates: false, ignoredVersion: null, checking: false, stale: false, checkedAt: NOW
}

export default defineCheck({
  fresh: {},
  configured: {
    storage: {
      'orcaTunnel.config': {
        relayHost: 'orca.example.com',
        serverId: 'desk-1',
        localOrcaPort: 6768,
        localOrcaPath: '/',
        autoConnect: false,
        heartbeatIntervalMs: 20_000,
        locale: 'en'
      }
    },
    secrets: {
      'orcaTunnel.token': 'configured-token-0123456789'
    },
    settings: {
      relayHost: 'orca.example.com',
      serverId: 'desk-1',
      localOrcaPort: 6768,
      autoConnect: false
    },
    requests: {
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': {
        ok: true as const,
        serverTime: NOW,
        uptimeMs: 7_500_000,
        fetchedAt: NOW,
        servers: [
          {
            serverId: 'desk-1',
            connectedAt: NOW - 600_000,
            lastSeenAt: NOW - 5_000,
            activeSessions: 2,
            endpoint: 'wss://orca.example.com/s/desk-1',
            meta: { platform: 'darwin', version: '0.3.0', mode: 'plugin' }
          },
          {
            serverId: 'workstation-2',
            connectedAt: NOW - 3_600_000,
            lastSeenAt: NOW - 2_000,
            activeSessions: 0,
            endpoint: 'wss://orca.example.com/s/workstation-2',
            meta: { platform: 'linux', version: '0.3.0', mode: 'headless' }
          }
        ]
      },
      'orcaTunnel.diagnose': {
        ok: true,
        checkedAt: NOW,
        pluginVersion: '0.3.0',
        items: [
          { id: 'config', status: 'ok', messageCode: 'diagnose.configOk' },
          {
            id: 'health',
            status: 'ok',
            messageCode: 'diagnose.healthOk',
            messageParams: { remote: '0.3.0', local: '0.3.0' },
            latencyMs: 12,
            remoteVersion: '0.3.0'
          },
          { id: 'auth', status: 'ok', messageCode: 'diagnose.authOk' },
          {
            id: 'localOrca',
            status: 'ok',
            messageCode: 'diagnose.localOk',
            messageParams: { port: 6768 }
          }
        ]
      }
    }
  },
  zhCN: {
    storage: {
      'orcaTunnel.config': {
        relayHost: 'orca.example.com',
        serverId: 'desk-1',
        localOrcaPort: 6768,
        localOrcaPath: '/',
        autoConnect: false,
        heartbeatIntervalMs: 20_000,
        locale: 'zh-CN'
      }
    },
    secrets: {
      'orcaTunnel.token': 'configured-token-0123456789'
    },
    settings: {
      relayHost: 'orca.example.com',
      serverId: 'desk-1',
      localOrcaPort: 6768,
      autoConnect: false
    },
    requests: {
      'orcaTunnel.getUpdates': { ...github, checkUpdates: true, ignoredVersion: '0.3.8' },
      'orcaTunnel.fetchFleet': {
        ok: true as const,
        serverTime: NOW,
        uptimeMs: 7_500_000,
        fetchedAt: NOW,
        servers: [
          {
            serverId: 'desk-1',
            connectedAt: NOW - 600_000,
            lastSeenAt: NOW - 5_000,
            activeSessions: 1,
            endpoint: 'wss://orca.example.com/s/desk-1',
            meta: { platform: 'darwin', version: '0.3.0', mode: 'plugin' }
          },
          {
            serverId: 'workstation-2',
            connectedAt: NOW - 3_600_000,
            lastSeenAt: NOW - 2_000,
            activeSessions: 0,
            endpoint: 'wss://orca.example.com/s/workstation-2',
            meta: { platform: 'linux', version: '0.3.0', mode: 'headless' }
          }
        ]
      },
      'orcaTunnel.diagnose': {
        ok: true,
        checkedAt: NOW,
        pluginVersion: '0.3.0',
        items: [
          { id: 'config', status: 'ok', messageCode: 'diagnose.configOk' },
          {
            id: 'health',
            status: 'warn',
            messageCode: 'diagnose.healthVersionLow',
            messageParams: { remote: '0.2.0', local: '0.3.0' },
            latencyMs: 18,
            remoteVersion: '0.2.0'
          },
          { id: 'auth', status: 'ok', messageCode: 'diagnose.authOk' },
          {
            id: 'localOrca',
            status: 'warn',
            messageCode: 'diagnose.localUnreachable',
            messageParams: { port: 6768 }
          }
        ]
      }
    }
  },
  mobileQr: {
    persisted: {
      plugin: {
        'orcaTunnel.activeTab': 'pairing'
      }
    },
    storage: {
      'orcaTunnel.config': {
        relayHost: 'orca.example.com',
        serverId: 'desk-1',
        localOrcaPort: 6768,
        localOrcaPath: '/',
        autoConnect: false,
        heartbeatIntervalMs: 20_000,
        locale: 'en'
      }
    },
    secrets: {
      'orcaTunnel.token': 'configured-token-0123456789'
    },
    settings: {
      relayHost: 'orca.example.com',
      serverId: 'desk-1',
      localOrcaPort: 6768,
      autoConnect: false
    },
    requests: {
      'orcaTunnel.fetchFleet': {
        ok: true as const,
        serverTime: NOW,
        uptimeMs: 1_000_000,
        fetchedAt: NOW,
        servers: []
      },
      'orcaTunnel.generatePairing': {
        ok: true as const,
        pairingUrl: MOBILE_PAIRING_URL,
        endpoint: 'wss://orca.example.com/s/desk-1',
        expiresAt: MOBILE_QR_EXPIRES_AT,
        qrRows: MOBILE_QR.rows,
        qrDim: MOBILE_QR.dim,
        qrVersion: MOBILE_QR.version
      },
      'orcaTunnel.getLatestPairing': {
        ok: true as const,
        pairing: {
          mode: 'mobile' as const,
          pairingUrl: MOBILE_PAIRING_URL,
          endpoint: 'wss://orca.example.com/s/desk-1',
          qrRows: MOBILE_QR.rows,
          qrDim: MOBILE_QR.dim,
          qrVersion: MOBILE_QR.version,
          createdAt: Date.now(),
          expiresAt: MOBILE_QR_EXPIRES_AT
        }
      }
    }
  },
  offline: {
    requests: {
      'orcaTunnel.getUpdates': {
        ...github, source: 'fleet', latestVersion: '0.3.8', stale: true, errorCode: 'updates.timeout'
      }
    }
  },
  legacyServer: {
    storage: {
      'orcaTunnel.config': {
        relayHost: 'orca.example.com',
        serverId: 'desk-1',
        localOrcaPort: 6768,
        localOrcaPath: '/',
        autoConnect: false,
        heartbeatIntervalMs: 20_000,
        locale: 'zh-CN'
      }
    },
    secrets: {
      'orcaTunnel.token': 'configured-token-0123456789'
    },
    settings: {
      relayHost: 'orca.example.com',
      serverId: 'desk-1',
      localOrcaPort: 6768,
      autoConnect: false
    },
    requests: {
      'orcaTunnel.fetchFleet': {
        ok: false as const,
        error: '服务端版本较旧（v0.1），升级 VPS 中转服务至 v0.2+ 后可查看多机在线总览。现有隧道桥接不受影响。',
        fetchedAt: NOW,
        serverUpgradeRequired: true,
        statusCode: 404
      }
    }
  },
  settings: {
    persisted: {
      plugin: {
        'orcaTunnel.activeTab': 'settings'
      }
    },
    storage: {
      'orcaTunnel.config': {
        relayHost: 'orca.example.com',
        serverId: 'desk-1',
        localOrcaPort: 6768,
        localOrcaPath: '/',
        autoConnect: false,
        heartbeatIntervalMs: 20_000,
        locale: 'en'
      }
    },
    secrets: {
      'orcaTunnel.token': 'configured-token-0123456789'
    },
    settings: {
      relayHost: 'orca.example.com',
      serverId: 'desk-1',
      localOrcaPort: 6768,
      autoConnect: false
    },
    requests: {
      'orcaTunnel.getUpdates': github
    }
  },
  diagnostics: {
    persisted: {
      plugin: {
        'orcaTunnel.activeTab': 'diagnostics'
      }
    },
    storage: {
      'orcaTunnel.config': {
        relayHost: 'orca.example.com',
        serverId: 'desk-1',
        localOrcaPort: 6768,
        localOrcaPath: '/',
        autoConnect: false,
        heartbeatIntervalMs: 20_000,
        locale: 'zh-CN'
      }
    },
    secrets: {
      'orcaTunnel.token': 'configured-token-0123456789'
    },
    settings: {
      relayHost: 'orca.example.com',
      serverId: 'desk-1',
      localOrcaPort: 6768,
      autoConnect: false
    },
    requests: {
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.diagnose': {
        ok: true,
        checkedAt: NOW,
        pluginVersion: PLUGIN_VERSION,
        items: [
          { id: 'config', status: 'ok', messageCode: 'diagnose.configOk' },
          {
            id: 'health',
            status: 'ok',
            messageCode: 'diagnose.healthOk',
            messageParams: { remote: PLUGIN_VERSION, local: PLUGIN_VERSION },
            latencyMs: 14,
            remoteVersion: PLUGIN_VERSION
          },
          { id: 'auth', status: 'ok', messageCode: 'diagnose.authOk' },
          {
            id: 'localOrca',
            status: 'ok',
            messageCode: 'diagnose.localOk',
            messageParams: { port: 6768 }
          }
        ]
      }
    }
  }
})
