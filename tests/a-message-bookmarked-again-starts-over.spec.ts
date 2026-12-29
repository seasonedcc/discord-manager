import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { feed } from './seed/feed'
import { test } from './spec'

type BookmarkList = {
  bookmarks: {
    messageId: string
    note: string | null
    reasonName: string
    snoozedUntil: string | null
  }[]
}

type ReasonList = {
  reasons: { name: string; reasonId: string }[]
}

test('a message bookmarked again starts over', async () => {
  const { channels, clock, members, owner } = fixtures()
  const session = await openMcpSession()

  const message = await feed.postMessage({
    author: members.priya,
    channel: channels.engineering,
    content: `Same as last time, please — ${randomUUID()}`,
    discordCreatedAt: clock.at(30),
  })
  const bookmarkReaction = { emoji: '🔖', message, reactor: owner }

  const { reasons } = await session.call<ReasonList>('bookmark_reasons_list')
  const answerLater = reasons.find(({ name }) => name === 'Answer later')

  assert.ok(answerLater, 'the shipped Answer later reason is missing')

  async function readTheBookmark(input: { includeSnoozed?: boolean } = {}) {
    const { bookmarks } = await session.call<BookmarkList>(
      'bookmarks_list',
      input
    )
    const listed = bookmarks.filter(({ messageId }) => messageId === message.id)

    assert.equal(listed.length, 1)

    const [{ note, reasonName, snoozedUntil }] = listed

    return { note, reasonName, snoozedUntil }
  }

  const triage = {
    note: 'Priya wants the March invoice split the way February was.',
    reasonName: answerLater.name,
    snoozedUntil: '2999-01-01T09:00:00.000Z',
  }

  async function triageTheBookmark() {
    await session.call('bookmarks_set_reason', {
      messageId: message.id,
      reasonId: answerLater?.reasonId,
    })
    await session.call('bookmarks_set_note', {
      messageId: message.id,
      note: triage.note,
    })
    await session.call('bookmarks_snooze', {
      messageId: message.id,
      until: triage.snoozedUntil,
    })
  }

  const startedOver = { note: null, reasonName: 'Inbox', snoozedUntil: null }

  await feed.reactToMessage(bookmarkReaction)

  assert.deepEqual(await readTheBookmark(), startedOver)

  await triageTheBookmark()
  await feed.reactToMessage(bookmarkReaction)

  assert.deepEqual(await readTheBookmark({ includeSnoozed: true }), triage)

  await session.call('bookmarks_resolve', { messageId: message.id })
  await feed.reactToMessage(bookmarkReaction)

  assert.deepEqual(await readTheBookmark(), startedOver)

  await triageTheBookmark()
  await feed.undoReaction(bookmarkReaction)
  await feed.reactToMessage(bookmarkReaction)

  assert.deepEqual(await readTheBookmark(), startedOver)
})
