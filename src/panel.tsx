/**
 * Orca Components sidebar panel — single-screen tabbed layout.
 * Pure atoms — no React hooks/DOM, no direct network.
 * Live status pushes update status atoms ONLY and NEVER overwrite unsaved form drafts.
 * Fleet auto-refresh uses a panel-lifetime timer cleared on unmount.
 */
import { Spinner, Stack, Tab, Tabs, read } from 'orca'
import { t } from './i18n.ts'
import { DiagnosticsTab } from './panel/diagnostics-tab.tsx'
import { HeroBar, StatusBanners } from './panel/hero.tsx'
import { OverviewTab } from './panel/overview-tab.tsx'
import { PairingTab } from './panel/pairing-tab.tsx'
import { SettingsTab } from './panel/settings-tab.tsx'
import {
  activeTab,
  currentLocale,
  loading,
  selectTab,
  setup,
  type PanelTab
} from './panel/state.ts'

export { setup }

export default function Panel() {
  const locale = currentLocale()

  if (read(loading)) {
    return (
      <Stack gap="sm">
        <Spinner label={t(locale, 'app.loading')} />
      </Stack>
    )
  }

  const tab = read(activeTab)

  return (
    <Stack gap="sm">
      <HeroBar locale={locale} />
      <StatusBanners locale={locale} />
      <Tabs
        label={t(locale, 'tabs.label')}
        value={tab}
        onChange={(v) => selectTab(v as PanelTab)}
      >
        <Tab value="overview" label={t(locale, 'tabs.overview')} icon="cloud">
          {tab === 'overview' ? <OverviewTab locale={locale} /> : null}
        </Tab>
        <Tab value="pairing" label={t(locale, 'tabs.pairing')} icon="link">
          {tab === 'pairing' ? <PairingTab locale={locale} /> : null}
        </Tab>
        <Tab value="settings" label={t(locale, 'tabs.settings')} icon="settings">
          {tab === 'settings' ? <SettingsTab locale={locale} /> : null}
        </Tab>
        <Tab value="diagnostics" label={t(locale, 'tabs.diagnostics')} icon="activity">
          {tab === 'diagnostics' ? <DiagnosticsTab locale={locale} /> : null}
        </Tab>
      </Tabs>
    </Stack>
  )
}
