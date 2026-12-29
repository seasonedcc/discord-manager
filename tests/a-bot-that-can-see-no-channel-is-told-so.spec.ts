import assert from 'node:assert/strict'
import * as path from 'node:path'
import { openMcpSession, serverEnvironment } from './mcp-client'
import { test } from './spec'
import { buildFreshStore, buildStoreOfABotThatSeesNoChannel } from './store'

type IngestionStatus = {
  ingestion: {
    backfill: { nextAction: string; status: string; summary: string }
  }
}

async function readBackfillOf(
  storeName: string,
  build: (databasePath: string) => void
) {
  const databasePath = path.join(
    path.dirname(serverEnvironment.DATABASE_PATH),
    storeName
  )

  build(databasePath)

  const session = await openMcpSession({ DATABASE_PATH: databasePath })
  const { channels } = await session.call<{ channels: unknown[] }>(
    'channels_list'
  )
  const { ingestion } = await session.call<IngestionStatus>('ingestion_status')

  assert.deepEqual(channels, [])

  return ingestion.backfill
}

test('a bot that can see no channel is told so', async () => {
  const notStarted = await readBackfillOf('e2e-not-started.db', buildFreshStore)
  const seesNothing = await readBackfillOf(
    'e2e-sees-no-channel.db',
    buildStoreOfABotThatSeesNoChannel
  )

  assert.equal(notStarted.status, 'never')
  assert.equal(seesNothing.status, 'nothingReadable')
  assert.match(
    seesNothing.summary,
    /Discord did not let it read the history of a single channel or thread/
  )
  assert.match(
    seesNothing.nextAction,
    /^Ask a server admin to give the bot View Channel and Read Message History/
  )
})
