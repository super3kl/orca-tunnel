import { defineCheck } from 'orca/testing'
import { PLUGIN_VERSION, type UpdateView } from './protocol.ts'

const NOW = 1_765_000_000_000

export const github: UpdateView = {
  currentVersion: PLUGIN_VERSION, latestVersion: '0.3.3', source: 'github',
  versions: [
    { version: '0.3.3', kind: 'release', summary: 'Sample release notes' },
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
      'orcaTunnel.getUpdates': { ...github, checkUpdates: true, ignoredVersion: '0.3.3' },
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
        pairingUrl:
          'orca://pair?code=eyJ2IjoyLCJlbmRwb2ludCI6IndzczovL29yY2EuZXhhbXBsZS5jb20vcy9kZXNrLTEiLCJkZXZpY2VUb2tlbiI6ImRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkZGRkIiwiHB1ibGljS2V5QjY0IjoicCIsInNjb3BlIjoibW9iaWxlIn0',
        endpoint: 'wss://orca.example.com/s/desk-1'
      }
    }
  },
  offline: {
    requests: {
      'orcaTunnel.getUpdates': {
        ...github, source: 'fleet', latestVersion: '0.3.4', stale: true, errorCode: 'updates.timeout'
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
  }
})
