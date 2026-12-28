import { describe, expect, it } from '~/test/prelude'
import {
  deriveGatewayActivity,
  gatewaySilenceThresholdMinutes,
} from './ingestion.common'

const observedAt = '2026-07-30T12:00:00.000Z'

const silenceThresholdMilliseconds = gatewaySilenceThresholdMinutes * 60_000

function millisecondsBefore(milliseconds: number) {
  return new Date(Date.parse(observedAt) - milliseconds).toISOString()
}

describe('deriveGatewayActivity', () => {
  it('reads as never until the bot has shown any sign of life', () => {
    expect(deriveGatewayActivity({ lastAliveAt: null, observedAt })).toBe(
      'never'
    )
  })

  it('reads as receiving up to the last instant the silence threshold allows', () => {
    expect(
      deriveGatewayActivity({
        lastAliveAt: millisecondsBefore(silenceThresholdMilliseconds),
        observedAt,
      })
    ).toBe('receiving')
  })

  it('reads as quiet the instant the newest sign of life outlasts the silence threshold', () => {
    expect(
      deriveGatewayActivity({
        lastAliveAt: millisecondsBefore(silenceThresholdMilliseconds + 1),
        observedAt,
      })
    ).toBe('quiet')
  })
})
