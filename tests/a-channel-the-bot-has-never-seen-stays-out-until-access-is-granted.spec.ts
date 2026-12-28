import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { feed } from './seed/feed'
import { test } from './spec'

type IngestionStatus = {
  ingestion: { backfill: { neverRanChannelCount: number } }
}

type ChannelList = {
  channels: { channelId: string; discordChannelId: string; name: string }[]
}

type CatchUp = { messages: { channelName: string; content: string }[] }

test('a channel the bot has never seen stays out until access is granted', async () => {
  const { clock, members } = fixtures()
  const session = await openMcpSession()
  const secret = feed.scriptChannel({
    holdsMessages: true,
    name: `acquisition-${randomUUID()}`,
  })
  const readStatusAndChannels = async () => {
    const { ingestion } =
      await session.call<IngestionStatus>('ingestion_status')
    const { channels } = await session.call<ChannelList>('channels_list')

    return { backfill: ingestion.backfill, channels }
  }

  const before = await readStatusAndChannels()

  await feed.createInDiscord(feed.hiddenFromTheBot(secret))
  await feed.hideFromTheBot(secret)

  assert.deepEqual(await readStatusAndChannels(), before)

  await feed.showToTheBot(secret)

  const { backfill, channels } = await readStatusAndChannels()
  const [listed, ...others] = channels.filter(
    ({ discordChannelId }) => discordChannelId === secret.id
  )

  assert.equal(
    backfill.neverRanChannelCount,
    before.backfill.neverRanChannelCount + 1
  )
  assert.deepEqual(others, [])
  assert.equal(listed.name, secret.name)

  const channel = {
    discordChannelId: secret.id,
    id: listed.channelId,
    isThread: false,
    name: secret.name,
  }
  const saidBeforeAccess = feed.draftHistory({
    author: members.omar,
    content: `They signed. — ${randomUUID()}`,
    discordCreatedAt: clock.at(26),
  })

  await feed.backfillChannel({ channel, history: [saidBeforeAccess] })

  const { messages } = await session.call<CatchUp>('messages_catch_up', {
    channelId: channel.id,
    since: clock.anchor,
  })

  assert.deepEqual(
    messages.map(({ channelName, content }) => ({ channelName, content })),
    [{ channelName: secret.name, content: saidBeforeAccess.content }]
  )

  await feed.loseChannel(channel)
})
