import { fromSuccess } from 'composable-functions'
import { ownerContext } from '~/business/auth.server'
import { configuredGuild } from '~/test/fixtures'
import { db, describe, expect, it } from '~/test/prelude'
import { atADistinctInstant } from '~/test/store-clock'
import {
  recordGatewayConnection,
  recordGatewayDisconnection,
} from './ingestion.server'

describe('recordGatewayDisconnection', () => {
  it('records one drop for a bot that has never connected, and the next one once it has', async () => {
    await configuredGuild()

    const connect = () =>
      atADistinctInstant(() =>
        fromSuccess(recordGatewayConnection)({}, ownerContext())
      )
    const loseTheLink = async () => {
      const { outcome } = await atADistinctInstant(() =>
        fromSuccess(recordGatewayDisconnection)({}, ownerContext())
      )

      return outcome
    }

    expect(
      await db().selectFrom('gatewayConnections').select('id').execute()
    ).toEqual([])
    expect([await loseTheLink(), await loseTheLink()]).toEqual([
      'recorded',
      'skipped',
    ])

    await connect()

    expect([await loseTheLink(), await loseTheLink()]).toEqual([
      'recorded',
      'skipped',
    ])
  })
})
