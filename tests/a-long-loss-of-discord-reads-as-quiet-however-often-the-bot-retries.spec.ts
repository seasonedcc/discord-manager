import assert from 'node:assert/strict'
import * as path from 'node:path'
import { openMcpSession, serverEnvironment } from './mcp-client'
import { test } from './spec'
import { buildStoreOfABotStillRetrying } from './store'

type IngestionStatus = {
  ingestion: {
    gateway: {
      activity: string
      lastAliveAt: string
      lastDisconnectedAt: string
      nextAction: string
      summary: string
    }
  }
}

async function readGatewayAfter(minutesSinceItWasOnDiscord: number) {
  const databasePath = path.join(
    path.dirname(serverEnvironment.DATABASE_PATH),
    `e2e-off-discord-for-${minutesSinceItWasOnDiscord}-minutes.db`
  )

  buildStoreOfABotStillRetrying(databasePath, { minutesSinceItWasOnDiscord })

  const session = await openMcpSession({ DATABASE_PATH: databasePath })
  const { ingestion } = await session.call<IngestionStatus>('ingestion_status')

  return ingestion.gateway
}

test('a long loss of Discord reads as quiet however often the bot retries', async () => {
  const shortDrop = await readGatewayAfter(4)
  const longLoss = await readGatewayAfter(6)

  assert.equal(shortDrop.activity, 'receiving')

  assert.equal(longLoss.activity, 'quiet')
  assert.ok(longLoss.lastDisconnectedAt > longLoss.lastAliveAt)
  assert.equal(
    longLoss.summary,
    'The bot was last seen on Discord more than five minutes ago.'
  )
  assert.equal(
    longLoss.nextAction,
    'Check that the ingest daemon is still running, and start it again with pnpm run ingest if it is not. If it is, leave it running while its machine cannot reach Discord or Discord has an outage: it keeps trying and comes back on its own. If Discord can be reached, restart it: a bot Discord turned away stays off, and the restart prints why.'
  )
})
