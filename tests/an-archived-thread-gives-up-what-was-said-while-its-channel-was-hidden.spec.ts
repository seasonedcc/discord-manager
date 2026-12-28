import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { feed } from './seed/feed'
import { test } from './spec'

type CatchUp = {
  messages: { content: string }[]
}

test('an archived thread gives up what was said while its channel was hidden, as soon as somebody posts in it', async () => {
  const { clock, members } = fixtures()
  const session = await openMcpSession()
  const channel = await feed.observeChannel({ name: `hiring-${randomUUID()}` })
  const thread = await feed.observeChannel({
    isThread: true,
    name: `designer-role-${randomUUID()}`,
  })
  const inDiscord = feed.scriptChannel({
    discordChannelId: channel.discordChannelId,
    holdsMessages: true,
    name: channel.name,
  })
  const readThread = async () => {
    const { messages } = await session.call<CatchUp>('messages_catch_up', {
      channelId: thread.id,
      since: clock.anchor,
    })

    return messages.map(({ content }) => content)
  }

  const said = await feed.postMessage({
    author: members.priya,
    channel: thread,
    content: `Three candidates made the shortlist. — ${randomUUID()}`,
    discordCreatedAt: clock.at(26),
  })

  await feed.archiveThread(thread)
  await feed.backfillChannel({ channel: thread, history: [] })
  await feed.hideFromTheBot(inDiscord)

  const missed = feed.draftHistory({
    author: members.omar,
    content: `One of them withdrew. — ${randomUUID()}`,
    discordCreatedAt: clock.at(27),
  })
  const walk = { channel: thread, history: [missed] }

  await feed.showToTheBot(inDiscord)

  assert.equal(await feed.backfillWhatIsMissingFrom(walk), undefined)
  assert.deepEqual(await readThread(), [said.content])

  const next = await feed.postMessage({
    author: members.priya,
    channel: thread,
    content: `Then we interview the other two. — ${randomUUID()}`,
    discordCreatedAt: clock.at(28),
  })

  await feed.backfillWhatIsMissingFrom(walk)

  assert.deepEqual(await readThread(), [
    said.content,
    missed.content,
    next.content,
  ])
  assert.equal(await feed.backfillWhatIsMissingFrom(walk), undefined)

  await feed.loseChannel(thread)
  await feed.loseChannel(channel)
})
