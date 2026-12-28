import assert from 'node:assert/strict'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'

type ChannelList = {
  channels: { channelId: string }[]
}

type IngestionStatus = {
  ingestion: {
    backfill: {
      channels: { failed: number; unavailable: number }
      failedChannelNames: string[]
      unavailableChannelNames: string[]
    }
  }
}

test('a channel the bot may not read is unavailable and not a failure', async () => {
  const { leadership, refused } = fixtures().keptFromTheBot
  const session = await openMcpSession()

  assert.equal(refused.outcome, 'refused')

  const { ingestion } = await session.call<IngestionStatus>('ingestion_status')
  const { channels, failedChannelNames, unavailableChannelNames } =
    ingestion.backfill

  assert.equal(
    unavailableChannelNames.filter((name) => name === leadership.name).length,
    1
  )
  assert.equal(channels.unavailable, unavailableChannelNames.length)
  assert.equal(
    failedChannelNames.filter((name) => name === leadership.name).length,
    0
  )
  assert.equal(channels.failed, failedChannelNames.length)

  const list = await session.call<ChannelList>('channels_list')

  assert.equal(
    list.channels.filter(({ channelId }) => channelId === leadership.id).length,
    1
  )
})
