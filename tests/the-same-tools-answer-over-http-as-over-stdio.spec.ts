import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openHttpMcpSession, openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { feed } from './seed/feed'
import { test } from './spec'

type BookmarkList = {
  bookmarks: { content: string; messageId: string; reasonName: string }[]
}

type ChannelList = {
  channels: { channelId: string; name: string }[]
}

type ReasonList = {
  reasons: { name: string; reasonId: string }[]
}

test('the same tools answer over HTTP as over stdio', async () => {
  const { channels, clock, members } = fixtures()
  const local = await openMcpSession()
  const remote = await openHttpMcpSession()

  const tools = await remote.listTools()
  const hintOf = (toolName: string) =>
    tools.find(({ name }) => name === toolName)?.annotations?.readOnlyHint

  assert.deepEqual(tools, await local.listTools())
  assert.equal(hintOf('channels_list'), true)
  assert.equal(hintOf('bookmarks_add'), false)

  const seen = await remote.call<ChannelList>('channels_list')

  assert.ok(
    seen.channels.some(({ channelId }) => channelId === channels.engineering.id)
  )
  assert.deepEqual(seen, await local.call<ChannelList>('channels_list'))

  const message = await feed.postMessage({
    author: members.maya,
    channel: channels.engineering,
    content: `Release checklist worth keeping — ${randomUUID()}`,
    discordCreatedAt: clock.at(30),
  })
  const { reasons } = await remote.call<ReasonList>('bookmark_reasons_list')
  const reference = reasons.find(({ name }) => name === 'Reference')

  assert.ok(reference, 'the shipped Reference reason is missing')

  await remote.call('bookmarks_add', {
    messageLink: message.jumpUrl,
    reasonId: reference.reasonId,
  })

  for (const session of [remote, local]) {
    const { bookmarks } = await session.call<BookmarkList>('bookmarks_list')
    const kept = bookmarks.filter(({ messageId }) => messageId === message.id)

    assert.equal(kept.length, 1)
    assert.equal(kept[0].content, message.content)
    assert.equal(kept[0].reasonName, 'Reference')
  }

  const refusal = await remote.callExpectingRefusal('bookmarks_add', {
    messageLink: 'not a message link',
    reasonId: reference.reasonId,
  })

  assert.deepEqual(refusal.errors[0].path, ['messageLink'])
})
