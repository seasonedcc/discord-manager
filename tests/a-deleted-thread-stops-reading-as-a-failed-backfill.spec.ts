import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { feed } from './seed/feed'
import { test } from './spec'

type IngestionStatus = {
  ingestion: {
    backfill: {
      channels: { failed: number }
      failedChannelNames: string[]
      nextAction: string
      status: string
    }
  }
}

type ChannelList = { channels: { channelId: string }[] }

type CatchUp = { messages: { content: string; messageId: string }[] }

test('a deleted thread stops reading as a failed backfill', async () => {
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

  const healthy = await readBackfill()

  assert.equal(healthy.channels.failed, 0)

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

  const unreadable = await readBackfill()

  assert.equal(unreadable.status, 'failed')
  assert.equal(unreadable.channels.failed, 1)
  assert.deepEqual(unreadable.failedChannelNames, [thread.name])
  assert.match(unreadable.nextAction, /View Channel/)
  assert.equal(await isListed(thread.id), true)

  await feed.lookUpRefusedThreads({ deleted: [thread] })

  assert.deepEqual(await readBackfill(), healthy)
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
