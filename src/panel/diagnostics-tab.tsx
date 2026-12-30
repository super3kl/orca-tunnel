/**
 * Tab 4: One-Click Diagnostics (compact 2x2 grid) & Read-Only Redacted Logs.
 */
import {
  Badge,
  Box,
  Button,
  Callout,
  CodeView,
  Grid,
  Row,
  Spinner,
  Stack,
  Text,
  read
} from 'orca'
import { formatLocalizedError, t, type Locale } from '../i18n.ts'
import {
  clearLogs,
  diagnoseLoading,
  diagnoseResult,
  formatLogsText,
  lastErrorCode,
  logEntries,
  refreshLogs,
  runDiagnose
} from './state.ts'

function diagnoseTone(
  s: 'ok' | 'warn' | 'fail' | 'skip'
): 'success' | 'warning' | 'danger' | 'neutral' {
  switch (s) {
    case 'ok':
      return 'success'
    case 'warn':
      return 'warning'
    case 'fail':
      return 'danger'
    default:
      return 'neutral'
  }
}

export function DiagnosticsTab({ locale }: { locale: Locale }) {
  const result = read(diagnoseResult)
  const busy = read(diagnoseLoading)
  const showPmtuHint = read(lastErrorCode) === 'bridge.hintPmtuBlackhole'
  const logs = formatLogsText(read(logEntries), locale)

  return (
    <Stack gap="sm">
      <Box background="card" border radius="md" padding="sm" gap="sm">
        <Row justify="between" align="center" wrap gap="xs">
          <Stack gap="none">
            <Text size="sm" weight="semibold">
              {t(locale, 'card.diagnose.title')}
            </Text>
            <Text size="xs" muted>
              {t(locale, 'card.diagnose.desc')}
            </Text>
          </Stack>
          <Button
            size="sm"
            variant="solid"
            icon="activity"
            disabled={busy}
            onPress={() => void runDiagnose()}
          >
            {busy ? t(locale, 'diagnose.running') : t(locale, 'diagnose.run')}
          </Button>
        </Row>

        {showPmtuHint ? (
          <Callout tone="warning" title={t(locale, 'diagnose.pmtuTitle')} icon="warning">
            <Text size="xs">{t(locale, 'diagnose.pmtuHint')}</Text>
          </Callout>
        ) : null}

        {busy && !result ? (
          <Spinner label={t(locale, 'diagnose.running')} />
        ) : result ? (
          <Grid minItemWidth="sm" gap="xs">
            {result.items.map((item) => {
              const titleKey =
                item.id === 'config'
                  ? 'diagnose.item.config'
                  : item.id === 'health'
                    ? 'diagnose.item.health'
                    : item.id === 'auth'
                      ? 'diagnose.item.auth'
                      : 'diagnose.item.localOrca'
              const msg =
                formatLocalizedError(
                  locale,
                  item.messageCode,
                  item.messageParams ?? null,
                  null,
                  item.detail ?? null
                ) ?? t(locale, item.messageCode, item.messageParams)
              const borderTone =
                item.status === 'fail' ? 'danger' : item.status === 'warn' ? 'warning' : true
              return (
                <Box
                  key={item.id}
                  border={borderTone}
                  background="muted"
                  padding="xs"
                  radius="md"
                  gap="xs"
                >
                  <Row justify="between" align="center" wrap gap="xs">
                    <Text size="xs" weight="semibold">
                      {t(locale, titleKey)}
                    </Text>
                    <Row gap="xs" align="center">
                      {item.latencyMs != null ? (
                        <Text size="xs" muted>
                          {`${Math.round(item.latencyMs)}ms`}
                        </Text>
                      ) : null}
                      <Badge tone={diagnoseTone(item.status)}>
                        {t(
                          locale,
                          item.status === 'ok'
                            ? 'diagnose.status.ok'
                            : item.status === 'warn'
                              ? 'diagnose.status.warn'
                              : item.status === 'fail'
                                ? 'diagnose.status.fail'
                                : 'diagnose.status.skip'
                        )}
                      </Badge>
                    </Row>
                  </Row>
                  <Text size="xs">{msg}</Text>
                </Box>
              )
            })}
          </Grid>
        ) : (
          <Text size="xs" muted>
            {t(locale, 'diagnose.idleHint')}
          </Text>
        )}
      </Box>

      <Box background="card" border radius="md" padding="sm" gap="xs">
        <Row justify="between" align="center" wrap gap="xs">
          <Row gap="xs" align="center" wrap>
            <Text size="sm" weight="semibold">
              {t(locale, 'card.logs.title')}
            </Text>
            <Text size="xs" muted>
              {t(locale, 'card.logs.desc')}
            </Text>
          </Row>
          <Row gap="xs" align="center">
            <Button
              size="xs"
              variant="outline"
              icon="refresh"
              onPress={() => void refreshLogs()}
            >
              {t(locale, 'logs.refresh')}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              icon="delete"
              onPress={() => void clearLogs()}
            >
              {t(locale, 'logs.clear')}
            </Button>
          </Row>
        </Row>
        <CodeView
          label={t(locale, 'logs.label')}
          code={logs || t(locale, 'logs.empty')}
          wrap
          maxHeight="md"
        />
      </Box>
    </Stack>
  )
}
