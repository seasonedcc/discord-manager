import assert from 'node:assert/strict'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'

type Digest = {
  messages: { content: string }[]
}

type IngestionStatus = {
  ingestion: { backfill: { unavailableChannelNames: string[] } }
}

test('history the bot was not allowed to read arrives once it is', async () => {
  const { clock, lateHistory } = fixtures()
  const { granted, hiring, live, refused } = lateHistory
  const session = await openMcpSession()

  assert.equal(refused.outcome, 'refused')
  assert.equal(granted.outcome, 'completed')

  const digest = await session.call<Digest>('messages_catch_up', {
    channelId: hiring.id,
    since: clock.anchor,
  })

  assert.deepEqual(
    digest.messages.map(({ content }) => content),
    [...granted.messages.map(({ content }) => content), live.content]
  )

  const { ingestion } = await session.call<IngestionStatus>('ingestion_status')

  assert.equal(
    ingestion.backfill.unavailableChannelNames.filter(
      (name) => name === hiring.name
    ).length,
    0
  )
})
