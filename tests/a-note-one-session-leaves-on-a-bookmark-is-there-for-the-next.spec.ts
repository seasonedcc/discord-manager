import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { waitForTheStoreClockToTick } from './seed/clock'
import { feed } from './seed/feed'
import { test } from './spec'

type NotedBookmark = {
  bookmark: { messageId: string; note: string | null }
}

type BookmarkList = {
  bookmarks: { content: string; messageId: string; note: string | null }[]
}

type ReasonList = {
  reasons: { name: string; reasonId: string }[]
}

test('a note one session leaves on a bookmark is there for the next', async () => {
  const { channels, clock, members } = fixtures()
  const filing = await openMcpSession()

  const message = await feed.postMessage({
    author: members.omar,
    channel: channels.engineering,
    content: `I think we should wait then — ${randomUUID()}`,
    discordCreatedAt: clock.at(30),
  })

  const { reasons } = await filing.call<ReasonList>('bookmark_reasons_list')
  const answerLater = reasons.find(({ name }) => name === 'Answer later')
  const followUp = reasons.find(({ name }) => name === 'Follow up')

  assert.ok(answerLater, 'the shipped Answer later reason is missing')
  assert.ok(followUp, 'the shipped Follow up reason is missing')

  const why =
    'They need your yes or no on moving the launch date. Asked further up in the thread, nobody has answered.'
  const added = await filing.call<NotedBookmark>('bookmarks_add', {
    messageLink: message.jumpUrl,
    note: why,
    reasonId: answerLater.reasonId,
  })

  assert.equal(added.bookmark.messageId, message.id)
  assert.equal(added.bookmark.note, why)

  const triaging = await openMcpSession()

  async function noteReadWhileTriaging() {
    const { bookmarks } = await triaging.call<BookmarkList>('bookmarks_list', {
      includeSnoozed: true,
    })
    const listed = bookmarks.filter(({ messageId }) => messageId === message.id)

    assert.equal(listed.length, 1)
    assert.equal(listed[0].content, message.content)

    return listed[0].note
  }

  assert.equal(await noteReadWhileTriaging(), why)

  await waitForTheStoreClockToTick()

  const whatIsLeft = 'They agreed on the date, only your OK is missing.'
  const updated = await triaging.call<NotedBookmark>('bookmarks_set_note', {
    messageId: message.id,
    note: whatIsLeft,
  })

  assert.equal(updated.bookmark.note, whatIsLeft)
  assert.equal(await noteReadWhileTriaging(), whatIsLeft)

  const filedAgain = await filing.call<NotedBookmark>('bookmarks_add', {
    messageLink: message.jumpUrl,
    reasonId: answerLater.reasonId,
  })

  assert.equal(filedAgain.bookmark.note, whatIsLeft)

  await waitForTheStoreClockToTick()

  const newQuestion = 'The date moved again. They need you to pick a new one.'
  const notedAgain = await filing.call<NotedBookmark>('bookmarks_add', {
    messageLink: message.jumpUrl,
    note: newQuestion,
    reasonId: answerLater.reasonId,
  })

  assert.equal(notedAgain.bookmark.note, newQuestion)

  await triaging.call('bookmarks_set_reason', {
    messageId: message.id,
    reasonId: followUp.reasonId,
  })

  assert.equal(await noteReadWhileTriaging(), newQuestion)

  await triaging.call('bookmarks_snooze', {
    messageId: message.id,
    until: '2099-01-01T09:00:00Z',
  })

  assert.equal(await noteReadWhileTriaging(), newQuestion)

  await waitForTheStoreClockToTick()

  const removed = await triaging.call<NotedBookmark>('bookmarks_set_note', {
    messageId: message.id,
    note: null,
  })

  assert.equal(removed.bookmark.note, null)
  assert.equal(await noteReadWhileTriaging(), null)

  for (const { discord } of [filing, triaging]) {
    assert.equal(discord.sends.length, 0)
    assert.equal(discord.reads.length, 0)
  }
})
