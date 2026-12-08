import { defineCheck } from 'orca/testing'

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
        heartbeatIntervalMs: 20_000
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
    }
  }
})
