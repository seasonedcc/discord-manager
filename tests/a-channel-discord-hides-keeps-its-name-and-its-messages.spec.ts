import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { feed } from './seed/feed'
import { test } from './spec'

type IngestionStatus = {
  ingestion: { backfill: { unavailableChannelNames: string[] } }
}

type ChannelList = {
  channels: { channelId: string; name: string; topic?: string }[]
}

type CatchUp = {
  messages: { channelName: string; content: string; messageId: string }[]
}

test('a channel Discord hides keeps its name and its messages', async () => {
  const { clock, members } = fixtures()
  const session = await openMcpSession()
  const channel = await feed.observeChannel({
    name: `salaries-${randomUUID()}`,
    topic: 'Pay bands and reviews',
  })
  const inDiscord = feed.scriptChannel({
    discordChannelId: channel.discordChannelId,
    holdsMessages: true,
    name: channel.name,
  })
  const said = await feed.postMessage({
    author: members.priya,
    channel,
    content: `The new bands are out. — ${randomUUID()}`,
    discordCreatedAt: clock.at(26),
  })
  const readChannel = async () => {
    const { ingestion } =
      await session.call<IngestionStatus>('ingestion_status')
    const { channels } = await session.call<ChannelList>('channels_list')
    const { messages } = await session.call<CatchUp>('messages_catch_up', {
      channelId: channel.id,
      since: clock.anchor,
    })

    return {
      listed: channels
        .filter(({ channelId }) => channelId === channel.id)
        .map(({ name, topic }) => ({ name, topic })),
      messages: messages.map(({ channelName, messageId }) => ({
        channelName,
        messageId,
      })),
      unavailable: ingestion.backfill.unavailableChannelNames.includes(
        channel.name
      ),
    }
  }

  await feed.backfillChannel({ channel, history: [] })

  const readable = await readChannel()

  assert.deepEqual(readable, {
    listed: [{ name: channel.name, topic: channel.topic }],
    messages: [{ channelName: channel.name, messageId: said.id }],
    unavailable: false,
  })

  await feed.hideFromTheBot(inDiscord)

  assert.deepEqual(await readChannel(), { ...readable, unavailable: true })

  const missed = feed.draftHistory({
    author: members.omar,
    content: `Corrected the last row. — ${randomUUID()}`,
    discordCreatedAt: clock.at(27),
  })

  await feed.showToTheBot(inDiscord)

  const next = await feed.postMessage({
    author: members.priya,
    channel,
    content: `Thanks, that reads right. — ${randomUUID()}`,
    discordCreatedAt: clock.at(28),
  })

  await feed.backfillChannel({ channel, history: [missed] })

  const { messages: caughtUp } = await session.call<CatchUp>(
    'messages_catch_up',
    { channelId: channel.id, since: clock.anchor }
  )

  assert.deepEqual(
    caughtUp.map(({ content }) => content),
    [said.content, missed.content, next.content]
  )
  assert.equal((await readChannel()).unavailable, false)

  await feed.loseChannel(channel)
})
