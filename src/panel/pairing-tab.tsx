/**
 * Tab 2: Cross-network Pairing (Desktop, Mobile with side-by-side QR, and collapsible manual convert).
 * Strictly preserves 4-module quiet zone, dark-theme polarity inversion, QR_NODE_BUDGET guard,
 * and render-time clock-jump expiry hiding.
 */
import {
  Box,
  Button,
  Callout,
  Code,
  Collapsible,
  RelativeTime,
  Row,
  Stack,
  Text,
  Textarea,
  read,
  set
} from 'orca'
import { t, type Locale } from '../i18n.ts'
import { PAIRING_URL_DISPLAY_MAX, type QrRun } from '../protocol.ts'
import { QR_MODULE_PX } from '../qr.ts'
import {
  clearPairingFromPanel,
  generatePairing,
  isPairingExpired,
  observePanelVisibility,
  pairingBusy,
  pairingExpiresAt,
  pairingInput,
  pairingManualOpen,
  pairingOutput,
  pairingQrDim,
  pairingQrError,
  pairingQrRows,
  prepareDisplayQrRows,
  pruneExpiredPairing,
  rewriteManualPairing,
  scheduleExpiredPairingPrune
} from './state.ts'

export function PairingQr({ rows, dim, locale }: { rows: QrRun[][]; dim: number; locale: Locale }) {
  const { drawn, fitsBudget } = prepareDisplayQrRows(rows)
  if (!fitsBudget) {
    return (
      <Callout tone="warning" title={t(locale, 'pairing.qrBudgetTitle')}>
        <Text size="xs">{t(locale, 'pairing.qrBudget')}</Text>
      </Callout>
    )
  }
  const totalPx = dim * QR_MODULE_PX
  return (
    <Box
      key="pairing-qr"
      background="card"
      shrink={false}
      width={totalPx}
      height={totalPx}
      gap="none"
    >
      {drawn.map((row, y) => (
        <Box key={`qr-row-${y}`} direction="row" height={QR_MODULE_PX} gap="none">
          {row.map((run, i) =>
            run.dark ? (
              <Box
                key={`qr-${y}-${i}`}
                width={QR_MODULE_PX * run.len}
                height={QR_MODULE_PX}
                border="accent"
              >
                <Box height={2} border="accent" />
              </Box>
            ) : (
              <Box
                key={`qr-${y}-${i}`}
                width={QR_MODULE_PX * run.len}
                height={QR_MODULE_PX}
              />
            )
          )}
        </Box>
      ))}
    </Box>
  )
}

export function PairingTab({ locale }: { locale: Locale }) {
  observePanelVisibility()
  const expired = isPairingExpired()
  if (expired) {
    scheduleExpiredPairingPrune()
  }
  const output = expired ? '' : read(pairingOutput)
  const qrRows = expired ? null : read(pairingQrRows)
  const qrDim = expired ? 0 : read(pairingQrDim)
  const qrErr = expired ? null : read(pairingQrError)
  const expiresAt = expired ? null : read(pairingExpiresAt)
  const manualInput = expired ? '' : read(pairingInput)
  const busy = read(pairingBusy)
  const qrState = qrRows && qrDim > 0 ? prepareDisplayQrRows(qrRows) : null

  return (
    <Stack gap="sm">
      <Box background="card" border radius="md" padding="sm" gap="sm">
        <Row justify="between" align="center" wrap gap="xs">
          <Stack gap="none">
            <Text size="sm" weight="semibold">
              {t(locale, 'card.pairing.title')}
            </Text>
            <Text size="xs" muted>
              {t(locale, 'card.pairing.desc')}
            </Text>
          </Stack>
          <Row gap="xs" wrap align="center">
            <Button
              size="sm"
              variant="solid"
              icon="rocket"
              disabled={busy}
              onPress={() => generatePairing('mobile')}
            >
              {t(locale, 'pairing.genMobile')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              icon="link"
              disabled={busy}
              onPress={() => generatePairing('desktop')}
            >
              {t(locale, 'pairing.genDesktop')}
            </Button>
            {output ? (
              <Button
                size="sm"
                variant="ghost"
                tone="danger"
                icon="delete"
                onPress={() => clearPairingFromPanel()}
              >
                {t(locale, 'pairing.clear')}
              </Button>
            ) : null}
          </Row>
        </Row>

        {output ? (
          qrState && qrRows && qrState.fitsBudget ? (
            <Box direction="row" gap="md" align="start" wrap>
              <Box
                shrink={false}
                background="card"
                border
                radius="md"
                padding="xs"
                align="center"
                gap="xs"
              >
                <Text size="xs" muted>
                  {t(locale, 'pairing.qrLabel')}
                </Text>
                <PairingQr rows={qrRows} dim={qrDim} locale={locale} />
              </Box>
              <Box grow minWidth={200} gap="xs">
                <Row justify="between" align="center" wrap gap="xs">
                  <Text size="xs" weight="semibold">
                    {t(locale, 'pairing.outputLabel')}
                  </Text>
                  {expiresAt != null ? (
                    <Row gap="xs" align="center">
                      <Text size="xs" muted>
                        {t(locale, 'pairing.expires')}
                      </Text>
                      <RelativeTime at={expiresAt} format="short" tone="accent" />
                    </Row>
                  ) : null}
                </Row>
                <Code block>{output}</Code>
                <Text size="xs" muted>
                  {t(locale, 'pairing.copyHint')}
                </Text>
              </Box>
            </Box>
          ) : (
            <Stack gap="xs">
              <Row justify="between" align="center" wrap gap="xs">
                <Text size="xs" weight="semibold">
                  {t(locale, 'pairing.outputLabel')}
                </Text>
                {expiresAt != null ? (
                  <Row gap="xs" align="center">
                    <Text size="xs" muted>
                      {t(locale, 'pairing.expires')}
                    </Text>
                    <RelativeTime at={expiresAt} format="short" tone="accent" />
                  </Row>
                ) : null}
              </Row>
              <Code block>{output}</Code>
              <Text size="xs" muted>
                {t(locale, 'pairing.copyHint')}
              </Text>
              {qrState && !qrState.fitsBudget ? (
                <Callout tone="warning" title={t(locale, 'pairing.qrBudgetTitle')}>
                  <Text size="xs">{t(locale, 'pairing.qrBudget')}</Text>
                </Callout>
              ) : qrErr ? (
                <Callout tone="warning" title={t(locale, 'pairing.qrTooLarge')}>
                  <Text size="xs">{t(locale, qrErr)}</Text>
                </Callout>
              ) : null}
            </Stack>
          )
        ) : (
          <Box background="muted" radius="md" padding="sm">
            <Text size="xs" muted>
              {t(locale, 'pairing.qrEmpty')}
            </Text>
          </Box>
        )}

        <Collapsible
          title={t(locale, 'pairing.manualToggle')}
          open={read(pairingManualOpen)}
          onChange={(open) => set(pairingManualOpen, open)}
        >
          <Stack gap="xs">
            <Textarea
              label={t(locale, 'pairing.inputLabel')}
              rows={3}
              maxLength={PAIRING_URL_DISPLAY_MAX}
              value={manualInput}
              onChange={(v) => {
                pruneExpiredPairing()
                set(pairingInput, v)
              }}
            />
            <Row justify="start">
              <Button size="sm" variant="outline" disabled={busy} onPress={() => rewriteManualPairing()}>
                {t(locale, 'pairing.rewrite')}
              </Button>
            </Row>
          </Stack>
        </Collapsible>
      </Box>
    </Stack>
  )
}
