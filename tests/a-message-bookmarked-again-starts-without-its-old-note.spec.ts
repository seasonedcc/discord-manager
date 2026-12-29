import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { waitForTheStoreClockToTick } from './seed/clock'
import { feed } from './seed/feed'
import { test } from './spec'

type BookmarkList = {
  bookmarks: { messageId: string; note: string | null }[]
}

test('a message bookmarked again starts without its old note', async () => {
  const { channels, clock, members, owner } = fixtures()
  const session = await openMcpSession()

  const message = await feed.postMessage({
    author: members.priya,
    channel: channels.engineering,
    content: `Same as last time, please — ${randomUUID()}`,
    discordCreatedAt: clock.at(30),
  })
  const bookmarkReaction = { emoji: '🔖', message, reactor: owner }

  async function noteOnTheBookmark() {
    const { bookmarks } = await session.call<BookmarkList>('bookmarks_list')
    const listed = bookmarks.filter(({ messageId }) => messageId === message.id)

    assert.equal(listed.length, 1)

    return listed[0].note
  }

  await feed.reactToMessage(bookmarkReaction)

  assert.equal(await noteOnTheBookmark(), null)

  const note = 'Priya wants the March invoice split the way February was.'

  await session.call('bookmarks_set_note', { messageId: message.id, note })
  await feed.reactToMessage(bookmarkReaction)

  assert.equal(await noteOnTheBookmark(), note)

  await session.call('bookmarks_resolve', { messageId: message.id })
  await waitForTheStoreClockToTick()
  await feed.reactToMessage(bookmarkReaction)

  assert.equal(await noteOnTheBookmark(), null)

  await session.call('bookmarks_set_note', { messageId: message.id, note })
  await waitForTheStoreClockToTick()
  await feed.undoReaction(bookmarkReaction)
  await feed.reactToMessage(bookmarkReaction)

  assert.equal(await noteOnTheBookmark(), null)
})
