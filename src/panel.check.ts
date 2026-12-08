import { defineCheck } from 'orca/testing'

const NOW = 1_765_000_000_000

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
            endpoint: 'wss://orca.example.com/s/desk-1'
          },
          {
            serverId: 'workstation-2',
            connectedAt: NOW - 3_600_000,
            lastSeenAt: NOW - 2_000,
            activeSessions: 0,
            endpoint: 'wss://orca.example.com/s/workstation-2'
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
            endpoint: 'wss://orca.example.com/s/desk-1'
          },
          {
            serverId: 'workstation-2',
            connectedAt: NOW - 3_600_000,
            lastSeenAt: NOW - 2_000,
            activeSessions: 0,
            endpoint: 'wss://orca.example.com/s/workstation-2'
          }
        ]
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
