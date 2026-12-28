import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { feed } from './seed/feed'
import { test } from './spec'

type IngestionStatus = {
  ingestion: {
    backfill: {
      channels: { failed: number; unavailable: number }
      unavailableChannelNames: string[]
    }
  }
}

type ChannelList = { channels: { channelId: string }[] }

type CatchUp = { messages: { content: string; messageId: string }[] }

test('a deleted thread stops reading as unavailable', async () => {
  const { clock, members } = fixtures()
  const session = await openMcpSession()
  const readBackfill = async () => {
    const { ingestion } =
      await session.call<IngestionStatus>('ingestion_status')

    return ingestion.backfill
  }
  const isListed = async (channelId: string) => {
    const { channels } = await session.call<ChannelList>('channels_list')

    return channels.some((channel) => channel.channelId === channelId)
  }

  const before = await readBackfill()

  const thread = await feed.observeChannel({
    category: 'Teams',
    isThread: true,
    name: `offsite-plan-${randomUUID()}`,
  })
  const said = await feed.postMessage({
    author: members.priya,
    channel: thread,
    content: `The venue is booked. — ${randomUUID()}`,
    discordCreatedAt: clock.at(26),
  })

  await feed.archiveThread(thread)
  await feed.backfillChannel({
    channel: thread,
    history: [],
    refusedByDiscord: true,
  })
  await feed.lookUpRefusedThreads({ deleted: [] })

  const refused = await readBackfill()

  assert.deepEqual(refused.channels, {
    ...before.channels,
    unavailable: before.channels.unavailable + 1,
  })
  assert.deepEqual(
    refused.unavailableChannelNames.filter((name) => name === thread.name),
    [thread.name]
  )
  assert.equal(await isListed(thread.id), true)

  await feed.lookUpRefusedThreads({ deleted: [thread] })

  assert.deepEqual(await readBackfill(), before)
  assert.equal(await isListed(thread.id), false)

  const { messages } = await session.call<CatchUp>('messages_catch_up', {
    channelId: thread.id,
    since: clock.anchor,
  })

  assert.deepEqual(
    messages.map(({ content, messageId }) => ({ content, messageId })),
    [{ content: said.content, messageId: said.id }]
  )
})
