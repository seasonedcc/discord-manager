import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import {
  InputError,
  fromSuccess,
  isContextError,
  isInputError,
} from 'composable-functions'
import { inboxBookmarkReasonId } from '~/business/bookmarks.common'
import {
  addBookmarkByLink,
  addBookmarkReason,
  editBookmarkReason,
  listBookmarkReasons,
  listBookmarks,
  resolveBookmark,
  retireBookmarkReason,
  setBookmarkNote,
  setBookmarkReason,
  snoozeBookmark,
} from '~/business/bookmarks.server'
import {
  recordOwnerBookmarkReaction,
  recordOwnerBookmarkReactionClearing,
  recordOwnerBookmarkReactionRemoval,
} from '~/business/ingestion.server'
import { db } from '~/db/db.server'
import { newId } from '~/framework/db.server'
import { env } from '~/framework/env.server'
import {
  createBookmarkedMessage,
  createChannel,
  createGuild,
  createMember,
  createMessage,
  createMessageReaction,
  createMessageReactionRemoval,
  ownerContext,
  snowflake,
} from '~/test/fixtures'
import { describe, expect, it, vi } from '~/test/prelude'

async function createReason(
  context: Awaited<ReturnType<typeof ownerContext>>,
  attributes: { name?: string; description?: string } = {}
) {
  const { reason } = await fromSuccess(addBookmarkReason)(
    {
      name: attributes.name ?? `reason-${randomUUID()}`,
      description: attributes.description ?? `description-${randomUUID()}`,
    },
    context
  )

  return reason
}

async function recordBookmarkEventsAtOneInstant(
  messageId: string,
  events: (
    | 'addition'
    | 'note'
    | 'note clearing'
    | 'reason'
    | 'removal'
    | 'snooze'
  )[],
  reasonId: string = inboxBookmarkReasonId
) {
  const createdAt = '2099-03-01T00:00:00.000Z'

  for (const event of events) {
    const values = { id: newId(), messageId, createdAt }

    if (event === 'note') {
      await db()
        .insertInto('bookmarkNoteChanges')
        .values({ ...values, note: 'They need your yes or no by Friday.' })
        .execute()
    } else if (event === 'note clearing') {
      await db().insertInto('bookmarkNoteClearings').values(values).execute()
    } else if (event === 'reason') {
      await db()
        .insertInto('bookmarkReasonAssignments')
        .values({ ...values, reasonId })
        .execute()
    } else if (event === 'snooze') {
      await db()
        .insertInto('bookmarkSnoozes')
        .values({ ...values, until: '2999-01-01T00:00:00.000Z' })
        .execute()
    } else {
      await db()
        .insertInto(
          event === 'addition' ? 'bookmarkAdditions' : 'bookmarkRemovals'
        )
        .values({ ...values, source: 'mcp' })
        .execute()
    }
  }
}

function messageLink({
  discordGuildId,
  discordChannelId,
  discordMessageId,
}: {
  discordGuildId: string
  discordChannelId: string
  discordMessageId: string
}) {
  return `https://discord.com/channels/${discordGuildId}/${discordChannelId}/${discordMessageId}`
}

async function aMessageTheOwnerCanBookmark() {
  const guild = await createGuild()
  const channel = await createChannel({ guildId: guild.id })
  const message = await createMessage({ channelId: channel.id })
  const context = await ownerContext({ guildId: guild.id })

  return {
    context,
    messageId: message.id,
    link: messageLink({
      discordGuildId: guild.discordGuildId,
      discordChannelId: channel.discordChannelId,
      discordMessageId: message.discordMessageId,
    }),
    ownerReaction: {
      discordMessageId: message.discordMessageId,
      emoji: { name: '🔖' },
      reactorDiscordUserId: context.owner.discordUserId,
    },
  }
}

type BookmarkableMessage = Awaited<
  ReturnType<typeof aMessageTheOwnerCanBookmark>
>

function requireRecorded(
  result: Awaited<ReturnType<typeof recordOwnerBookmarkReactionClearing>>
) {
  if (!result.success || result.data.outcome !== 'recorded') {
    throw new Error('the reaction event was not recorded')
  }
}

async function noteOnTheList(
  context: Awaited<ReturnType<typeof ownerContext>>,
  messageId: string
) {
  const { bookmarks } = await fromSuccess(listBookmarks)(
    { includeSnoozed: true },
    context
  )
  const bookmark = bookmarks.find((listed) => listed.messageId === messageId)

  if (!bookmark) throw new Error('the bookmark is not on the list')

  return bookmark.note
}

async function noteEventsOf(messageId: string) {
  const changes = await db()
    .selectFrom('bookmarkNoteChanges')
    .select('note')
    .where('messageId', '=', messageId)
    .orderBy('createdAt', 'asc')
    .orderBy('id', 'asc')
    .execute()
  const clearings = await db()
    .selectFrom('bookmarkNoteClearings')
    .select('id')
    .where('messageId', '=', messageId)
    .execute()

  return {
    notes: changes.map(({ note }) => note),
    clearingCount: clearings.length,
  }
}

describe('addBookmarkByLink', () => {
  it('bookmarks the linked message and records the mcp source', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      {
        messageLink: messageLink({
          discordGuildId: guild.discordGuildId,
          discordChannelId: channel.discordChannelId,
          discordMessageId: message.discordMessageId,
        }),
        reasonId: inboxBookmarkReasonId,
      },
      await ownerContext({ guildId: guild.id })
    )

    const additions = await db()
      .selectFrom('bookmarkAdditions')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(bookmark.messageId).toBe(message.id)
    expect(bookmark.source).toBe('mcp')
    expect(additions).toHaveLength(1)
    expect(additions[0].source).toBe('mcp')
  })

  it('leaves an already bookmarked message bookmarked and applies the reason it was given', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      source: 'reaction',
      bookmarkedAt: '2099-01-01T00:00:00.000Z',
    })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      {
        messageLink: messageLink({
          discordGuildId: guild.discordGuildId,
          discordChannelId: channel.discordChannelId,
          discordMessageId: message.discordMessageId,
        }),
        reasonId: reason.reasonId,
      },
      context
    )

    const additions = await db()
      .selectFrom('bookmarkAdditions')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(bookmark.source).toBe('reaction')
    expect(bookmark.bookmarkedAt).toBe('2099-01-01T00:00:00.000Z')
    expect(bookmark.reasonId).toBe(reason.reasonId)
    expect(additions).toHaveLength(1)
  })

  it('records the reason alongside the addition', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      {
        messageLink: messageLink({
          discordGuildId: guild.discordGuildId,
          discordChannelId: channel.discordChannelId,
          discordMessageId: message.discordMessageId,
        }),
        reasonId: reason.reasonId,
      },
      context
    )

    const assignments = await db()
      .selectFrom('bookmarkReasonAssignments')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(bookmark.reasonId).toBe(reason.reasonId)
    expect(bookmark.reasonName).toBe(reason.name)
    expect(assignments).toHaveLength(1)
    expect(assignments[0].reasonId).toBe(reason.reasonId)
  })

  it('fails without recording anything when the reason is unknown', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const result = await addBookmarkByLink(
      {
        messageLink: messageLink({
          discordGuildId: guild.discordGuildId,
          discordChannelId: channel.discordChannelId,
          discordMessageId: message.discordMessageId,
        }),
        reasonId: newId(),
      },
      await ownerContext({ guildId: guild.id })
    )

    const additions = await db()
      .selectFrom('bookmarkAdditions')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No bookmark reason with that id exists. List your bookmark reasons to pick one.'
    )
    expect(additions).toHaveLength(0)
  })

  it('fails without recording anything when the reason is retired', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    await fromSuccess(retireBookmarkReason)(
      { reasonId: reason.reasonId },
      context
    )

    const result = await addBookmarkByLink(
      {
        messageLink: messageLink({
          discordGuildId: guild.discordGuildId,
          discordChannelId: channel.discordChannelId,
          discordMessageId: message.discordMessageId,
        }),
        reasonId: reason.reasonId,
      },
      context
    )

    const additions = await db()
      .selectFrom('bookmarkAdditions')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That bookmark reason is retired, so nothing new can be given it. Pick an active reason, or add one.'
    )
    expect(additions).toHaveLength(0)
  })

  it('bookmarks the message anew when the daemon removes its bookmark just before the write', async () => {
    const { context, link, messageId } = await aMessageTheOwnerCanBookmark()

    await db()
      .insertInto('bookmarkAdditions')
      .values({ id: newId(), messageId, source: 'reaction' })
      .execute()

    const daemon = new Database(env().databasePath)
    const startTransaction = db().transaction.bind(db())
    const transaction = vi
      .spyOn(db(), 'transaction')
      .mockImplementationOnce(() => {
        daemon
          .prepare(
            `insert into bookmark_removals (id, message_id, source) values (?, ?, 'reaction')`
          )
          .run(newId(), messageId)

        return startTransaction()
      })

    try {
      const { bookmark } = await fromSuccess(addBookmarkByLink)(
        {
          messageLink: link,
          note: 'They need your yes or no by Friday.',
          reasonId: inboxBookmarkReasonId,
        },
        context
      )

      expect(bookmark.source).toBe('mcp')
      expect(await noteOnTheList(context, messageId)).toBe(
        'They need your yes or no by Friday.'
      )
    } finally {
      transaction.mockRestore()
      daemon.close()
    }
  })

  it('bookmarks again after the bookmark was resolved', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      bookmarkedAt: '2099-01-01T00:00:00.000Z',
    })

    await db()
      .insertInto('bookmarkRemovals')
      .values({
        id: newId(),
        messageId: message.id,
        source: 'mcp',
        createdAt: '2099-01-02T00:00:00.000Z',
      })
      .execute()

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      {
        messageLink: messageLink({
          discordGuildId: guild.discordGuildId,
          discordChannelId: channel.discordChannelId,
          discordMessageId: message.discordMessageId,
        }),
        reasonId: inboxBookmarkReasonId,
      },
      await ownerContext({ guildId: guild.id })
    )

    const additions = await db()
      .selectFrom('bookmarkAdditions')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(bookmark.source).toBe('mcp')
    expect(additions).toHaveLength(2)
  })

  it('records the note it was given alongside the addition', async () => {
    const { context, link, messageId } = await aMessageTheOwnerCanBookmark()

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      {
        messageLink: link,
        reasonId: inboxBookmarkReasonId,
        note: '  They need your yes or no on moving the launch date.\n',
      },
      context
    )

    expect(bookmark.note).toBe(
      'They need your yes or no on moving the launch date.'
    )
    expect(await noteOnTheList(context, messageId)).toBe(bookmark.note)
    expect(await noteEventsOf(messageId)).toEqual({
      notes: [bookmark.note],
      clearingCount: 0,
    })
  })

  it('answers with no note when it was given none', async () => {
    const { context, link, messageId } = await aMessageTheOwnerCanBookmark()

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      { messageLink: link, reasonId: inboxBookmarkReasonId },
      context
    )

    expect(bookmark.note).toBeNull()
    expect(await noteOnTheList(context, messageId)).toBeNull()
  })

  it('replaces the note of an already bookmarked message with the one it was given', async () => {
    const { context, link, messageId } = await aMessageTheOwnerCanBookmark()
    const reason = await createReason(context)

    await fromSuccess(addBookmarkByLink)(
      {
        messageLink: link,
        reasonId: inboxBookmarkReasonId,
        note: 'They need your yes or no on moving the launch date.',
      },
      context
    )

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      {
        messageLink: link,
        reasonId: reason.reasonId,
        note: 'They agreed on the date, only your OK is missing.',
      },
      context
    )

    expect(bookmark.note).toBe(
      'They agreed on the date, only your OK is missing.'
    )
    expect(bookmark.reasonId).toBe(reason.reasonId)
    expect(await noteOnTheList(context, messageId)).toBe(bookmark.note)
    expect(await noteEventsOf(messageId)).toEqual({
      notes: [
        'They need your yes or no on moving the launch date.',
        'They agreed on the date, only your OK is missing.',
      ],
      clearingCount: 0,
    })
  })

  it('keeps the note of an already bookmarked message when it was given none', async () => {
    const { context, link, messageId } = await aMessageTheOwnerCanBookmark()
    const reason = await createReason(context)

    await fromSuccess(addBookmarkByLink)(
      {
        messageLink: link,
        reasonId: inboxBookmarkReasonId,
        note: 'They need your yes or no on moving the launch date.',
      },
      context
    )

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      { messageLink: link, reasonId: reason.reasonId },
      context
    )

    expect(bookmark.note).toBe(
      'They need your yes or no on moving the launch date.'
    )
    expect(await noteOnTheList(context, messageId)).toBe(bookmark.note)
  })

  it('starts without the note of a bookmark that was resolved', async () => {
    const { context, link, messageId } = await aMessageTheOwnerCanBookmark()

    await fromSuccess(addBookmarkByLink)(
      {
        messageLink: link,
        reasonId: inboxBookmarkReasonId,
        note: 'They need your yes or no on moving the launch date.',
      },
      context
    )
    await fromSuccess(resolveBookmark)({ messageId }, context)

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      { messageLink: link, reasonId: inboxBookmarkReasonId },
      context
    )

    expect(bookmark.note).toBeNull()
    expect(await noteOnTheList(context, messageId)).toBeNull()
  })

  it('carries the note it was given when it bookmarks a resolved message again', async () => {
    const { context, link, messageId } = await aMessageTheOwnerCanBookmark()

    await fromSuccess(addBookmarkByLink)(
      {
        messageLink: link,
        reasonId: inboxBookmarkReasonId,
        note: 'They need your yes or no on moving the launch date.',
      },
      context
    )
    await fromSuccess(resolveBookmark)({ messageId }, context)

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      {
        messageLink: link,
        reasonId: inboxBookmarkReasonId,
        note: 'The date slipped again, and they want a new one from you.',
      },
      context
    )

    expect(bookmark.note).toBe(
      'The date slipped again, and they want a new one from you.'
    )
    expect(await noteOnTheList(context, messageId)).toBe(bookmark.note)
  })

  it('takes a note of 500 characters', async () => {
    const { context, link } = await aMessageTheOwnerCanBookmark()
    const note = 'n'.repeat(500)

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      { messageLink: link, reasonId: inboxBookmarkReasonId, note },
      context
    )

    expect(bookmark.note).toBe(note)
  })

  it.each([
    ['a note of 501 characters', 'n'.repeat(501)],
    ['an empty note', ''],
    ['a blank note', ' \n '],
    ['a null note', null],
  ])('refuses %s without bookmarking the message', async (_refused, note) => {
    const { context, link, messageId } = await aMessageTheOwnerCanBookmark()

    const result = await addBookmarkByLink(
      { messageLink: link, reasonId: inboxBookmarkReasonId, note },
      context
    )

    const additions = await db()
      .selectFrom('bookmarkAdditions')
      .selectAll()
      .where('messageId', '=', messageId)
      .execute()

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(result.errors).toEqual([
      new InputError(
        'Write the note in up to 500 characters, or leave it out. To remove the note a bookmark already has, pass null to bookmarks_set_note',
        ['note']
      ),
    ])
    expect(additions).toHaveLength(0)
    expect(await noteEventsOf(messageId)).toEqual({
      notes: [],
      clearingCount: 0,
    })
  })

  it('bookmarks a link copied from the canary client', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      {
        messageLink: `https://canary.discord.com/channels/${guild.discordGuildId}/${channel.discordChannelId}/${message.discordMessageId}`,
        reasonId: inboxBookmarkReasonId,
      },
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmark.messageId).toBe(message.id)
  })

  it('bookmarks a link copied from the old discordapp.com host', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const { bookmark } = await fromSuccess(addBookmarkByLink)(
      {
        messageLink: `https://discordapp.com/channels/${guild.discordGuildId}/${channel.discordChannelId}/${message.discordMessageId}`,
        reasonId: inboxBookmarkReasonId,
      },
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmark.messageId).toBe(message.id)
  })

  it('rejects anything that is not a Discord message link', async () => {
    const guild = await createGuild()

    const result = await addBookmarkByLink(
      {
        messageLink: 'https://example.com/channels/1/2/3',
        reasonId: inboxBookmarkReasonId,
      },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That is not a Discord message link. Right-click the message in Discord, choose Copy Message Link, and pass that — it looks like https://discord.com/channels/<server>/<channel>/<message>.'
    )
  })

  it('tells a link with the right shape but the wrong ids apart', async () => {
    const guild = await createGuild()

    const result = await addBookmarkByLink(
      {
        messageLink: 'https://discord.com/channels/guild/channel/message',
        reasonId: inboxBookmarkReasonId,
      },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That message link carries something other than Discord ids. Copy it again from Discord without editing the numbers.'
    )
  })

  it('rejects a link that points at another Discord server', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const result = await addBookmarkByLink(
      {
        messageLink: messageLink({
          discordGuildId: snowflake(),
          discordChannelId: channel.discordChannelId,
          discordMessageId: message.discordMessageId,
        }),
        reasonId: inboxBookmarkReasonId,
      },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That link points at a different Discord server than this deployment manages. Pick a message from the server this deployment manages.'
    )
  })

  it('explains that a message the bot never ingested cannot be bookmarked', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })

    const result = await addBookmarkByLink(
      {
        messageLink: messageLink({
          discordGuildId: guild.discordGuildId,
          discordChannelId: channel.discordChannelId,
          discordMessageId: snowflake(),
        }),
        reasonId: inboxBookmarkReasonId,
      },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That message has not been ingested yet. Let the bot catch up on that channel, then bookmark it again.'
    )
  })

  it('refuses a context that cannot manage bookmarks', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })

    const result = await addBookmarkByLink(
      {
        messageLink: messageLink({
          discordGuildId: guild.discordGuildId,
          discordChannelId: channel.discordChannelId,
          discordMessageId: message.discordMessageId,
        }),
        reasonId: inboxBookmarkReasonId,
      },
      { ...context, canManageBookmarks: false }
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isContextError(result.errors[0])).toBe(true)
  })
})

describe('resolveBookmark', () => {
  it('appends a removal event carrying the mcp source', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })

    const { bookmark } = await fromSuccess(resolveBookmark)(
      { messageId: message.id },
      await ownerContext({ guildId: guild.id })
    )

    const removals = await db()
      .selectFrom('bookmarkRemovals')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(bookmark.messageId).toBe(message.id)
    expect(removals).toHaveLength(1)
    expect(removals[0].source).toBe('mcp')
  })

  it('fails when the message is not bookmarked', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const result = await resolveBookmark(
      { messageId: message.id },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That message is not bookmarked, so there is nothing to resolve'
    )
  })

  it('fails when the bookmark was already resolved', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      bookmarkedAt: '2020-01-01T00:00:00.000Z',
    })
    const context = await ownerContext({ guildId: guild.id })

    await fromSuccess(resolveBookmark)({ messageId: message.id }, context)
    const result = await resolveBookmark({ messageId: message.id }, context)

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(result.errors[0].message).toBe(
      'That message is not bookmarked, so there is nothing to resolve'
    )
  })

  it('reads the bookmark event recorded last when an addition and a removal share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const resolvedLast = await createMessage({ channelId: channel.id })
    const bookmarkedLast = await createMessage({ channelId: channel.id })

    await recordBookmarkEventsAtOneInstant(resolvedLast.id, [
      'addition',
      'removal',
    ])
    await recordBookmarkEventsAtOneInstant(bookmarkedLast.id, [
      'removal',
      'addition',
    ])

    const alreadyResolved = await resolveBookmark(
      { messageId: resolvedLast.id },
      context
    )
    const resolved = await resolveBookmark(
      { messageId: bookmarkedLast.id },
      context
    )

    expect(alreadyResolved.success).toBe(false)
    if (alreadyResolved.success) throw new Error('expected a failure')
    expect(alreadyResolved.errors[0].message).toBe(
      'That message is not bookmarked, so there is nothing to resolve'
    )
    expect(resolved.success).toBe(true)
  })

  it('fails when the message belongs to another Discord server', async () => {
    const guild = await createGuild()
    const otherGuild = await createGuild()
    const channel = await createChannel({ guildId: otherGuild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })

    const result = await resolveBookmark(
      { messageId: message.id },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No message with that id has been ingested. List your bookmarks or catch up to pick one.'
    )
  })
})

describe('snoozeBookmark', () => {
  it('leaves nothing behind when the bookmark is resolved at the same moment', async () => {
    const { context, messageId, ownerReaction } =
      await aMessageTheOwnerCanBookmark()

    requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))
    await Promise.all([
      fromSuccess(resolveBookmark)({ messageId }, context),
      snoozeBookmark({ messageId, until: '2999-01-01T00:00:00.000Z' }, context),
    ])
    requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))

    const { bookmarks } = await fromSuccess(listBookmarks)(
      { includeSnoozed: true },
      context
    )

    expect(bookmarks).toHaveLength(1)
    expect(bookmarks[0].snoozedUntil).toBeNull()
  })

  it('records the snooze deadline', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })

    const { bookmark } = await fromSuccess(snoozeBookmark)(
      { messageId: message.id, until: '2099-12-31T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    const snoozes = await db()
      .selectFrom('bookmarkSnoozes')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(bookmark.snoozedUntil).toBe('2099-12-31T00:00:00.000Z')
    expect(snoozes).toHaveLength(1)
    expect(snoozes[0].until).toBe('2099-12-31T00:00:00.000Z')
  })

  it('fails when the deadline is already past', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })

    const result = await snoozeBookmark(
      { messageId: message.id, until: '2020-01-01T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That snooze time has already passed. Pick a moment in the future, such as tomorrow morning.'
    )
  })

  it('fails when the message was never bookmarked', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const result = await snoozeBookmark(
      { messageId: message.id, until: '2099-12-31T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    const snoozes = await db()
      .selectFrom('bookmarkSnoozes')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That message is not bookmarked, so there is nothing to snooze'
    )
    expect(snoozes).toHaveLength(0)
  })

  it('fails when the bookmark was already resolved', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      bookmarkedAt: '2020-01-01T00:00:00.000Z',
    })
    const context = await ownerContext({ guildId: guild.id })

    await fromSuccess(resolveBookmark)({ messageId: message.id }, context)

    const result = await snoozeBookmark(
      { messageId: message.id, until: '2099-12-31T00:00:00.000Z' },
      context
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(result.errors[0].message).toBe(
      'That message is not bookmarked, so there is nothing to snooze'
    )
  })

  it('fails when the message belongs to another Discord server', async () => {
    const guild = await createGuild()
    const otherGuild = await createGuild()
    const channel = await createChannel({ guildId: otherGuild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })

    const result = await snoozeBookmark(
      { messageId: message.id, until: '2099-12-31T00:00:00.000Z' },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No message with that id has been ingested. List your bookmarks or catch up to pick one.'
    )
  })
})

describe('listBookmarks', () => {
  it('names a channel Discord has hidden the way it was last called', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id, name: 'roadmap' })
    const message = await createBookmarkedMessage({ channelId: channel.id })

    await db()
      .insertInto('channelDetailRevisions')
      .values({
        channelId: channel.id,
        createdAt: '2099-01-01T00:00:00.000Z',
        id: newId(),
        isThread: 0,
        name: '___hidden___',
      })
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks).toMatchObject([
      { channelName: 'roadmap', messageId: message.id },
    ])
  })

  it('reads the newest content, author, channel, and jump link', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id, name: 'support' })
    const member = await createMember({ displayName: 'Grace Hopper' })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      authorMemberId: member.id,
      content: 'as first ingested',
      discordCreatedAt: '2099-01-01T00:00:00.000Z',
      source: 'reaction',
      bookmarkedAt: '2099-01-02T00:00:00.000Z',
    })

    await db()
      .insertInto('messageRevisions')
      .values({
        id: newId(),
        messageId: message.id,
        content: 'after the author edited it',
        createdAt: '2099-01-03T00:00:00.000Z',
      })
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks).toEqual([
      {
        messageId: message.id,
        discordMessageId: message.discordMessageId,
        discordCreatedAt: '2099-01-01T00:00:00.000Z',
        channelId: channel.id,
        discordChannelId: channel.discordChannelId,
        channelName: 'support',
        authorDisplayName: 'Grace Hopper',
        content: 'after the author edited it',
        bookmarkedAt: '2099-01-02T00:00:00.000Z',
        source: 'reaction',
        reasonId: inboxBookmarkReasonId,
        reasonName: 'Inbox',
        note: null,
        snoozedUntil: null,
        attachments: [],
        embeds: [],
        deletedUpstream: false,
        jumpUrl: `https://discord.com/channels/${guild.discordGuildId}/${channel.discordChannelId}/${message.discordMessageId}`,
        reactions: [],
        repliedTo: null,
      },
    ])
  })

  it('says which message a bookmarked reply answers', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const answered = await createMessage({ channelId: channel.id })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      repliedTo: {
        discordChannelId: channel.discordChannelId,
        discordGuildId: guild.discordGuildId,
        discordMessageId: answered.discordMessageId,
      },
    })

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )
    const bookmarked = bookmarks.find(
      ({ messageId }) => messageId === message.id
    )

    expect(bookmarked?.repliedTo).toEqual({
      discordMessageId: answered.discordMessageId,
      jumpUrl: `https://discord.com/channels/${guild.discordGuildId}/${channel.discordChannelId}/${answered.discordMessageId}`,
      messageId: answered.id,
    })
  })

  it('reads what a bookmarked alert says in its embeds and attachments', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({
      attachments: [
        {
          filename: 'runbook.md',
          size: 3120,
          url: 'https://cdn.example.test/runbook.md',
        },
      ],
      channelId: channel.id,
      content: '',
      embeds: ['Deploy blocked\nThe migration has not finished'],
    })

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )
    const bookmarked = bookmarks.find(
      ({ messageId }) => messageId === message.id
    )

    expect(bookmarked?.embeds).toEqual([
      'Deploy blocked\nThe migration has not finished',
    ])
    expect(bookmarked?.attachments).toEqual([
      {
        filename: 'runbook.md',
        size: 3120,
        url: 'https://cdn.example.test/runbook.md',
      },
    ])
  })

  it('reads who is still reacting to a bookmarked message, the owner included', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const departed = snowflake()

    await createMessageReaction({
      emoji: '🙏',
      messageId: message.id,
      reactedAt: '2099-07-01T00:00:00.000Z',
      reactorDiscordUserId: snowflake(),
    })
    await createMessageReaction({
      emoji: '👍',
      messageId: message.id,
      reactedAt: '2099-07-01T00:00:01.000Z',
      reactorDiscordUserId: context.owner.discordUserId,
    })
    await createMessageReaction({
      emoji: '👍',
      messageId: message.id,
      reactedAt: '2099-07-01T00:00:02.000Z',
      reactorDiscordUserId: departed,
    })
    await createMessageReactionRemoval({
      emoji: '👍',
      messageId: message.id,
      reactedAt: '2099-07-01T00:00:03.000Z',
      reactorDiscordUserId: departed,
    })

    const { bookmarks } = await fromSuccess(listBookmarks)({}, context)
    const bookmarked = bookmarks.find(
      ({ messageId }) => messageId === message.id
    )

    expect(bookmarked?.reactions).toEqual([
      { emoji: '🙏', count: 1, ownerReacted: false },
      { emoji: '👍', count: 1, ownerReacted: true },
    ])
  })

  it('keeps an emoji where it first appeared once its earliest reactor takes it back', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const earliest = snowflake()
    const staying = snowflake()

    await createMessageReaction({
      emoji: '👍',
      messageId: message.id,
      reactedAt: '2099-07-02T00:00:00.000Z',
      reactorDiscordUserId: earliest,
    })
    await createMessageReaction({
      emoji: '🎉',
      messageId: message.id,
      reactedAt: '2099-07-02T00:00:01.000Z',
      reactorDiscordUserId: snowflake(),
    })
    await createMessageReaction({
      emoji: '👍',
      messageId: message.id,
      reactedAt: '2099-07-02T00:00:02.000Z',
      reactorDiscordUserId: staying,
    })
    await createMessageReactionRemoval({
      emoji: '👍',
      messageId: message.id,
      reactedAt: '2099-07-02T00:00:03.000Z',
      reactorDiscordUserId: earliest,
    })

    const { bookmarks } = await fromSuccess(listBookmarks)({}, context)

    expect(
      bookmarks.find(({ messageId }) => messageId === message.id)?.reactions
    ).toEqual([
      { emoji: '👍', count: 1, ownerReacted: false },
      { emoji: '🎉', count: 1, ownerReacted: false },
    ])
  })

  it('reads the embeds of the newest revision only', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      content: 'the first wording',
      embeds: ['A preview nobody kept'],
    })

    const newerRevision = await db()
      .insertInto('messageRevisions')
      .values({
        content: 'the wording that stuck',
        id: newId(),
        messageId: message.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()

    await db()
      .insertInto('messageRevisionEmbeds')
      .values({
        content: 'The preview that replaced it',
        id: newId(),
        messageRevisionId: newerRevision.id,
        position: 0,
      })
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )
    const bookmarked = bookmarks.find(
      ({ messageId }) => messageId === message.id
    )

    expect(bookmarked?.embeds).toEqual(['The preview that replaced it'])
  })

  it('keeps a message that was deleted upstream and flags it', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })

    await db()
      .insertInto('messageDeletions')
      .values({ id: newId(), messageId: message.id })
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ messageId }) => messageId)).toEqual([message.id])
    expect(bookmarks[0].deletedUpstream).toBe(true)
  })

  it('drops a bookmark once it is resolved', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      bookmarkedAt: '2099-01-01T00:00:00.000Z',
    })

    await db()
      .insertInto('bookmarkRemovals')
      .values({
        id: newId(),
        messageId: message.id,
        source: 'mcp',
        createdAt: '2099-01-02T00:00:00.000Z',
      })
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks).toHaveLength(0)
  })

  it('brings a bookmark back when it is added again after a removal', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      bookmarkedAt: '2099-01-01T00:00:00.000Z',
    })

    await db()
      .insertInto('bookmarkRemovals')
      .values({
        id: newId(),
        messageId: message.id,
        source: 'mcp',
        createdAt: '2099-01-02T00:00:00.000Z',
      })
      .execute()

    await db()
      .insertInto('bookmarkAdditions')
      .values({
        id: newId(),
        messageId: message.id,
        source: 'reaction',
        createdAt: '2099-01-03T00:00:00.000Z',
      })
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ messageId }) => messageId)).toEqual([message.id])
    expect(bookmarks[0].bookmarkedAt).toBe('2099-01-03T00:00:00.000Z')
  })

  it('drops a bookmark whose removal was recorded last at the same instant as its addition', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    await recordBookmarkEventsAtOneInstant(message.id, ['addition', 'removal'])

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks).toHaveLength(0)
  })

  it('keeps a bookmark whose addition was recorded last at the same instant as its removal', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    await recordBookmarkEventsAtOneInstant(message.id, ['removal', 'addition'])

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ messageId }) => messageId)).toEqual([message.id])
  })

  it('reads the source of the addition recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const sameInstant = '2099-03-02T00:00:00.000Z'

    await db()
      .insertInto('bookmarkAdditions')
      .values([
        {
          id: newId(),
          messageId: message.id,
          source: 'reaction',
          createdAt: sameInstant,
        },
        {
          id: newId(),
          messageId: message.id,
          source: 'mcp',
          createdAt: sameInstant,
        },
      ])
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ source }) => source)).toEqual(['mcp'])
  })

  it('reads the revision recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const sameInstant = '2099-03-03T00:00:00.000Z'

    await db()
      .insertInto('messageRevisions')
      .values([
        {
          id: newId(),
          messageId: message.id,
          content: 'recorded first',
          createdAt: sameInstant,
        },
        {
          id: newId(),
          messageId: message.id,
          content: 'recorded last',
          createdAt: sameInstant,
        },
      ])
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ content }) => content)).toEqual(['recorded last'])
  })

  it('names the channel by the detail revision recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const sameInstant = '2099-03-04T00:00:00.000Z'

    await db()
      .insertInto('channelDetailRevisions')
      .values([
        {
          id: newId(),
          channelId: channel.id,
          name: 'renamed first',
          isThread: 0,
          createdAt: sameInstant,
        },
        {
          id: newId(),
          channelId: channel.id,
          name: 'renamed last',
          isThread: 0,
          createdAt: sameInstant,
        },
      ])
      .execute()
    await createBookmarkedMessage({ channelId: channel.id })

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ channelName }) => channelName)).toEqual([
      'renamed last',
    ])
  })

  it('names the author by the detail revision recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const member = await createMember()
    const sameInstant = '2099-03-05T00:00:00.000Z'

    await db()
      .insertInto('memberDetailRevisions')
      .values([
        {
          id: newId(),
          memberId: member.id,
          username: 'ada',
          displayName: 'Renamed first',
          createdAt: sameInstant,
        },
        {
          id: newId(),
          memberId: member.id,
          username: 'ada',
          displayName: 'Renamed last',
          createdAt: sameInstant,
        },
      ])
      .execute()
    await createBookmarkedMessage({
      channelId: channel.id,
      authorMemberId: member.id,
    })

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ authorDisplayName }) => authorDisplayName)).toEqual(
      ['Renamed last']
    )
  })

  it('follows the snooze recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const sameInstant = '2020-03-06T00:00:00.000Z'

    await db()
      .insertInto('bookmarkSnoozes')
      .values([
        {
          id: newId(),
          messageId: message.id,
          until: '2999-01-01T00:00:00.000Z',
          createdAt: sameInstant,
        },
        {
          id: newId(),
          messageId: message.id,
          until: '2020-03-07T00:00:00.000Z',
          createdAt: sameInstant,
        },
      ])
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ messageId }) => messageId)).toEqual([message.id])
    expect(bookmarks[0].snoozedUntil).toBe(null)
  })

  it('reads each bookmark its own note, and none on a capture nobody wrote one for', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const noted = await createBookmarkedMessage({ channelId: channel.id })
    const alsoNoted = await createBookmarkedMessage({ channelId: channel.id })
    const captured = await createBookmarkedMessage({ channelId: channel.id })

    await fromSuccess(setBookmarkNote)(
      { messageId: noted.id, note: 'They need your yes or no by Friday.' },
      context
    )
    await fromSuccess(setBookmarkNote)(
      { messageId: alsoNoted.id, note: 'The invoice is waiting on your OK.' },
      context
    )

    const { bookmarks } = await fromSuccess(listBookmarks)({}, context)

    expect(
      Object.fromEntries(
        bookmarks.map(({ messageId, note }) => [messageId, note])
      )
    ).toEqual({
      [noted.id]: 'They need your yes or no by Friday.',
      [alsoNoted.id]: 'The invoice is waiting on your OK.',
      [captured.id]: null,
    })
  })

  it('keeps the note when the owner reacts with 🔖 to a message already bookmarked', async () => {
    const { context, link, messageId, ownerReaction } =
      await aMessageTheOwnerCanBookmark()

    await fromSuccess(addBookmarkByLink)(
      {
        messageLink: link,
        reasonId: inboxBookmarkReasonId,
        note: 'They need your yes or no by Friday.',
      },
      context
    )
    requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))

    expect(await noteOnTheList(context, messageId)).toBe(
      'They need your yes or no by Friday.'
    )
  })

  it('ends the note once the owner takes the 🔖 back, even when they react again', async () => {
    const { context, messageId, ownerReaction } =
      await aMessageTheOwnerCanBookmark()

    requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))
    await fromSuccess(setBookmarkNote)(
      { messageId, note: 'They need your yes or no by Friday.' },
      context
    )
    requireRecorded(
      await recordOwnerBookmarkReactionRemoval(ownerReaction, context)
    )
    requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))

    expect(await noteOnTheList(context, messageId)).toBeNull()
  })

  it('ends the note once Discord clears the 🔖 off the message, even when the owner reacts again', async () => {
    const { context, messageId, ownerReaction } =
      await aMessageTheOwnerCanBookmark()

    await createMessageReaction({
      messageId,
      emoji: '🔖',
      reactorDiscordUserId: context.owner.discordUserId,
    })
    requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))
    await fromSuccess(setBookmarkNote)(
      { messageId, note: 'They need your yes or no by Friday.' },
      context
    )
    requireRecorded(
      await recordOwnerBookmarkReactionClearing(
        { discordMessageId: ownerReaction.discordMessageId },
        context
      )
    )
    requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))

    expect(await noteOnTheList(context, messageId)).toBeNull()
  })

  it('keeps the note through a new reason and a snooze', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    await fromSuccess(setBookmarkNote)(
      { messageId: message.id, note: 'They need your yes or no by Friday.' },
      context
    )
    await fromSuccess(setBookmarkReason)(
      { messageId: message.id, reasonId: reason.reasonId },
      context
    )
    await fromSuccess(snoozeBookmark)(
      { messageId: message.id, until: '2999-01-01T00:00:00.000Z' },
      context
    )

    const { bookmarks } = await fromSuccess(listBookmarks)(
      { includeSnoozed: true },
      context
    )

    expect(bookmarks).toHaveLength(1)
    expect(bookmarks[0]).toMatchObject({
      note: 'They need your yes or no by Friday.',
      reasonId: reason.reasonId,
      snoozedUntil: '2999-01-01T00:00:00.000Z',
    })
  })

  it.each([
    ['a clearing', ['addition', 'note clearing', 'note']],
    ['a removal', ['removal', 'addition', 'note']],
    [
      'a removal and a clearing',
      ['removal', 'addition', 'note clearing', 'note'],
    ],
  ] as const)(
    'reads the note recorded last at the same instant as %s',
    async (_earlier, events) => {
      const { context, messageId } = await aMessageTheOwnerCanBookmark()

      await recordBookmarkEventsAtOneInstant(messageId, [...events])

      expect(await noteOnTheList(context, messageId)).toBe(
        'They need your yes or no by Friday.'
      )
    }
  )

  it.each([
    ['a clearing', ['addition', 'note', 'note clearing']],
    ['a removal', ['note', 'removal', 'addition']],
  ] as const)(
    'reads no note when %s was recorded last at the same instant',
    async (_later, events) => {
      const { context, messageId } = await aMessageTheOwnerCanBookmark()

      await recordBookmarkEventsAtOneInstant(messageId, [...events])

      expect(await noteOnTheList(context, messageId)).toBeNull()
    }
  )

  it('keeps the reason and the snooze when the owner reacts with 🔖 to a message already bookmarked', async () => {
    const { context, link, messageId, ownerReaction } =
      await aMessageTheOwnerCanBookmark()
    const reason = await createReason(context)

    await fromSuccess(addBookmarkByLink)(
      { messageLink: link, reasonId: reason.reasonId },
      context
    )
    await fromSuccess(snoozeBookmark)(
      { messageId, until: '2999-01-01T00:00:00.000Z' },
      context
    )
    requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))

    const { bookmarks } = await fromSuccess(listBookmarks)(
      { includeSnoozed: true },
      context
    )

    expect(bookmarks).toHaveLength(1)
    expect(bookmarks[0]).toMatchObject({
      reasonId: reason.reasonId,
      snoozedUntil: '2999-01-01T00:00:00.000Z',
    })
  })

  it.each([
    [
      'a resolve',
      ({ context, messageId }: BookmarkableMessage) =>
        fromSuccess(resolveBookmark)({ messageId }, context),
    ],
    [
      'an un-reaction',
      async ({ context, ownerReaction }: BookmarkableMessage) =>
        requireRecorded(
          await recordOwnerBookmarkReactionRemoval(ownerReaction, context)
        ),
    ],
  ] as const)(
    'starts in Inbox and awake when the message is bookmarked again after %s',
    async (_ending, endTheBookmark) => {
      const message = await aMessageTheOwnerCanBookmark()
      const { context, messageId, ownerReaction } = message
      const reason = await createReason(context)

      requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))
      await fromSuccess(setBookmarkReason)(
        { messageId, reasonId: reason.reasonId },
        context
      )
      await fromSuccess(snoozeBookmark)(
        { messageId, until: '2999-01-01T00:00:00.000Z' },
        context
      )
      await endTheBookmark(message)
      requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))

      const { bookmarks } = await fromSuccess(listBookmarks)({}, context)
      const filedUnderTheOldReason = await fromSuccess(listBookmarks)(
        { includeSnoozed: true, reasonId: reason.reasonId },
        context
      )
      const { reasons } = await fromSuccess(listBookmarkReasons)({}, context)
      const countOf = (reasonId: string) =>
        reasons.find((listed) => listed.reasonId === reasonId)?.bookmarkCount

      expect(bookmarks).toHaveLength(1)
      expect(bookmarks[0]).toMatchObject({
        messageId,
        reasonId: inboxBookmarkReasonId,
        snoozedUntil: null,
      })
      expect(filedUnderTheOldReason.bookmarks).toEqual([])
      expect(countOf(reason.reasonId)).toBe(0)
      expect(countOf(inboxBookmarkReasonId)).toBe(1)
    }
  )

  it.each([
    ['before', ['removal', 'reason', 'snooze', 'addition'], true],
    ['after', ['reason', 'snooze', 'removal', 'addition'], false],
  ] as const)(
    'follows the removal recorded just %s a reason and a snooze at the same instant',
    async (_order, events, standing) => {
      const { context, messageId } = await aMessageTheOwnerCanBookmark()
      const { reasonId } = await createReason(context)

      await recordBookmarkEventsAtOneInstant(messageId, [...events], reasonId)

      const { bookmarks } = await fromSuccess(listBookmarks)(
        { includeSnoozed: true },
        context
      )

      expect(bookmarks).toHaveLength(1)
      expect(bookmarks[0]).toMatchObject({
        reasonId: standing ? reasonId : inboxBookmarkReasonId,
        snoozedUntil: standing ? '2999-01-01T00:00:00.000Z' : null,
      })
    }
  )

  it('hides a snoozed bookmark until it is asked for', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const awake = await createBookmarkedMessage({ channelId: channel.id })
    const snoozed = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })

    await fromSuccess(snoozeBookmark)(
      { messageId: snoozed.id, until: '2099-12-31T00:00:00.000Z' },
      context
    )

    const withoutSnoozed = await fromSuccess(listBookmarks)({}, context)
    const withSnoozed = await fromSuccess(listBookmarks)(
      { includeSnoozed: true },
      context
    )

    expect(withoutSnoozed.bookmarks.map(({ messageId }) => messageId)).toEqual([
      awake.id,
    ])
    expect(
      withSnoozed.bookmarks.find(({ messageId }) => messageId === snoozed.id)
        ?.snoozedUntil
    ).toBe('2099-12-31T00:00:00.000Z')
  })

  it('shows a bookmark again once its snooze has expired', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })

    await db()
      .insertInto('bookmarkSnoozes')
      .values({
        id: newId(),
        messageId: message.id,
        until: '2099-12-31T00:00:00.000Z',
        createdAt: '2020-01-01T00:00:00.000Z',
      })
      .execute()

    await db()
      .insertInto('bookmarkSnoozes')
      .values({
        id: newId(),
        messageId: message.id,
        until: '2020-01-02T00:00:00.000Z',
        createdAt: '2020-01-03T00:00:00.000Z',
      })
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ messageId }) => messageId)).toEqual([message.id])
    expect(bookmarks[0].snoozedUntil).toBe(null)
  })

  it('lists the most recently bookmarked message first', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const older = await createBookmarkedMessage({
      channelId: channel.id,
      bookmarkedAt: '2099-01-01T00:00:00.000Z',
    })
    const newer = await createBookmarkedMessage({
      channelId: channel.id,
      bookmarkedAt: '2099-01-02T00:00:00.000Z',
    })

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ messageId }) => messageId)).toEqual([
      newer.id,
      older.id,
    ])
  })

  it('brings back at most the asked-for number and says it was truncated', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    await createBookmarkedMessage({
      channelId: channel.id,
      bookmarkedAt: '2099-03-01T00:00:00.000Z',
    })
    const newer = await createBookmarkedMessage({
      channelId: channel.id,
      bookmarkedAt: '2099-03-02T00:00:00.000Z',
    })
    const context = await ownerContext({ guildId: guild.id })

    const capped = await fromSuccess(listBookmarks)({ limit: 1 }, context)
    const whole = await fromSuccess(listBookmarks)({}, context)

    expect(capped.bookmarks.map(({ messageId }) => messageId)).toEqual([
      newer.id,
    ])
    expect(capped.truncated).toBe(true)
    expect(whole.bookmarks).toHaveLength(2)
    expect(whole.truncated).toBe(false)
  })

  it('only lists bookmarks from the configured server', async () => {
    const guild = await createGuild()
    const otherGuild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const otherChannel = await createChannel({ guildId: otherGuild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    await createBookmarkedMessage({ channelId: otherChannel.id })

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ messageId }) => messageId)).toEqual([message.id])
  })

  it('reads a bookmark that was never sorted as Inbox', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })

    const { bookmarks } = await fromSuccess(listBookmarks)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmarks.map(({ messageId }) => messageId)).toEqual([message.id])
    expect(bookmarks[0].reasonId).toBe(inboxBookmarkReasonId)
    expect(bookmarks[0].reasonName).toBe('Inbox')
  })

  it('reads the reason the newest assignment gave a bookmark', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const first = await createReason(context)
    const second = await createReason(context)

    await fromSuccess(setBookmarkReason)(
      { messageId: message.id, reasonId: first.reasonId },
      context
    )
    await fromSuccess(setBookmarkReason)(
      { messageId: message.id, reasonId: second.reasonId },
      context
    )

    const { bookmarks } = await fromSuccess(listBookmarks)({}, context)

    expect(bookmarks[0].reasonId).toBe(second.reasonId)
    expect(bookmarks[0].reasonName).toBe(second.name)
  })

  it('reads the reason assigned last when two assignments share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const first = await createReason(context)
    const last = await createReason(context)
    const sameInstant = '2099-03-08T00:00:00.000Z'

    await db()
      .insertInto('bookmarkReasonAssignments')
      .values([
        {
          id: newId(),
          messageId: message.id,
          reasonId: first.reasonId,
          createdAt: sameInstant,
        },
        {
          id: newId(),
          messageId: message.id,
          reasonId: last.reasonId,
          createdAt: sameInstant,
        },
      ])
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)({}, context)

    expect(bookmarks.map(({ reasonId }) => reasonId)).toEqual([last.reasonId])
  })

  it('names the reason by the detail revision recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)
    const renamedLast = `renamed-last-${randomUUID()}`
    const sameInstant = '2099-03-09T00:00:00.000Z'

    await fromSuccess(setBookmarkReason)(
      { messageId: message.id, reasonId: reason.reasonId },
      context
    )
    await db()
      .insertInto('bookmarkReasonDetailRevisions')
      .values([
        {
          id: newId(),
          reasonId: reason.reasonId,
          name: `renamed-first-${randomUUID()}`,
          description: 'Renamed first.',
          createdAt: sameInstant,
        },
        {
          id: newId(),
          reasonId: reason.reasonId,
          name: renamedLast,
          description: 'Renamed last.',
          createdAt: sameInstant,
        },
      ])
      .execute()

    const { bookmarks } = await fromSuccess(listBookmarks)({}, context)

    expect(bookmarks.map(({ reasonName }) => reasonName)).toEqual([renamedLast])
  })

  it('keeps showing the last known name of a retired reason', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    await fromSuccess(setBookmarkReason)(
      { messageId: message.id, reasonId: reason.reasonId },
      context
    )
    await fromSuccess(retireBookmarkReason)(
      { reasonId: reason.reasonId },
      context
    )

    const { bookmarks } = await fromSuccess(listBookmarks)({}, context)
    const filtered = await fromSuccess(listBookmarks)(
      { reasonId: reason.reasonId },
      context
    )

    expect(bookmarks[0].reasonName).toBe(reason.name)
    expect(filtered.bookmarks.map(({ messageId }) => messageId)).toEqual([
      message.id,
    ])
  })

  it('shows the new name on a bookmark carrying a renamed reason', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)
    const renamed = `renamed-${randomUUID()}`

    await fromSuccess(setBookmarkReason)(
      { messageId: message.id, reasonId: reason.reasonId },
      context
    )
    await fromSuccess(editBookmarkReason)(
      {
        reasonId: reason.reasonId,
        name: renamed,
        description: 'What it means now.',
      },
      context
    )

    const { bookmarks } = await fromSuccess(listBookmarks)({}, context)

    expect(bookmarks[0].reasonName).toBe(renamed)
  })

  it('brings back only the bookmarks carrying the asked-for reason', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const sorted = await createBookmarkedMessage({ channelId: channel.id })
    const unsorted = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    await fromSuccess(setBookmarkReason)(
      { messageId: sorted.id, reasonId: reason.reasonId },
      context
    )

    const chosen = await fromSuccess(listBookmarks)(
      { reasonId: reason.reasonId },
      context
    )
    const inbox = await fromSuccess(listBookmarks)(
      { reasonId: inboxBookmarkReasonId },
      context
    )

    expect(chosen.bookmarks.map(({ messageId }) => messageId)).toEqual([
      sorted.id,
    ])
    expect(inbox.bookmarks.map(({ messageId }) => messageId)).toEqual([
      unsorted.id,
    ])
  })

  it('fails when the reason filter names no known reason', async () => {
    const guild = await createGuild()

    const result = await listBookmarks(
      { reasonId: newId() },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No bookmark reason with that id exists. List your bookmark reasons to pick one.'
    )
  })

  it('refuses a context that cannot manage bookmarks', async () => {
    const guild = await createGuild()
    const context = await ownerContext({ guildId: guild.id })

    const result = await listBookmarks(
      {},
      { ...context, canManageBookmarks: false }
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isContextError(result.errors[0])).toBe(true)
  })
})

describe('addBookmarkReason', () => {
  it('records the reason and its first detail revision together', async () => {
    const context = await ownerContext()
    const name = `reason-${randomUUID()}`

    const { reason } = await fromSuccess(addBookmarkReason)(
      { name, description: 'When a message needs a second pair of eyes.' },
      context
    )

    const revisions = await db()
      .selectFrom('bookmarkReasonDetailRevisions')
      .selectAll()
      .where('reasonId', '=', reason.reasonId)
      .execute()

    expect(reason.name).toBe(name)
    expect(reason.description).toBe(
      'When a message needs a second pair of eyes.'
    )
    expect(revisions).toHaveLength(1)
    expect(revisions[0].name).toBe(name)
  })

  it('fails when an active reason already carries that name, whatever the casing', async () => {
    const context = await ownerContext()
    const name = `Reason-${randomUUID()}`

    await fromSuccess(addBookmarkReason)(
      { name, description: 'The first one.' },
      context
    )

    const result = await addBookmarkReason(
      { name: name.toUpperCase(), description: 'The second one.' },
      context
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')

    const [error] = result.errors

    if (!(error instanceof InputError)) {
      throw new Error('expected an input error')
    }

    expect(error.message).toBe(
      `An active bookmark reason is already called "${name}". Pick another name, or edit that reason.`
    )
    expect(error.path).toEqual(['name'])
  })

  it('checks names against the detail revision recorded last when two share an instant', async () => {
    const context = await ownerContext()
    const reason = await createReason(context)
    const renamedFirst = `renamed-first-${randomUUID()}`
    const renamedLast = `renamed-last-${randomUUID()}`
    const sameInstant = '2099-03-11T00:00:00.000Z'

    await db()
      .insertInto('bookmarkReasonDetailRevisions')
      .values([
        {
          id: newId(),
          reasonId: reason.reasonId,
          name: renamedFirst,
          description: 'Renamed first.',
          createdAt: sameInstant,
        },
        {
          id: newId(),
          reasonId: reason.reasonId,
          name: renamedLast,
          description: 'Renamed last.',
          createdAt: sameInstant,
        },
      ])
      .execute()

    const freed = await addBookmarkReason(
      { name: renamedFirst, description: 'Takes the freed name.' },
      context
    )
    const clash = await addBookmarkReason(
      { name: renamedLast, description: 'Wants the current name.' },
      context
    )

    expect(freed.success).toBe(true)
    expect(clash.success).toBe(false)
    if (clash.success) throw new Error('expected a failure')
    expect(clash.errors[0].message).toBe(
      `An active bookmark reason is already called "${renamedLast}". Pick another name, or edit that reason.`
    )
  })

  it('frees the name of a reason once it is retired', async () => {
    const context = await ownerContext()
    const name = `reason-${randomUUID()}`
    const first = await createReason(context, { name })

    await fromSuccess(retireBookmarkReason)(
      { reasonId: first.reasonId },
      context
    )

    const { reason } = await fromSuccess(addBookmarkReason)(
      { name, description: 'Taking the name over.' },
      context
    )

    expect(reason.name).toBe(name)
    expect(reason.reasonId).not.toBe(first.reasonId)
  })
})

describe('editBookmarkReason', () => {
  it('records a new full snapshot of the name and description', async () => {
    const context = await ownerContext()
    const reason = await createReason(context)
    const renamed = `renamed-${randomUUID()}`

    const edited = await fromSuccess(editBookmarkReason)(
      {
        reasonId: reason.reasonId,
        name: renamed,
        description: 'What it means now.',
      },
      context
    )

    const revisions = await db()
      .selectFrom('bookmarkReasonDetailRevisions')
      .selectAll()
      .where('reasonId', '=', reason.reasonId)
      .execute()

    expect(edited.reason.name).toBe(renamed)
    expect(edited.reason.description).toBe('What it means now.')
    expect(revisions).toHaveLength(2)
  })

  it('fails when no reason carries that id', async () => {
    const context = await ownerContext()

    const result = await editBookmarkReason(
      { reasonId: newId(), name: 'Anything', description: 'Anything at all.' },
      context
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No bookmark reason with that id exists. List your bookmark reasons to pick one.'
    )
  })

  it('fails when the reason is retired', async () => {
    const context = await ownerContext()
    const reason = await createReason(context)

    await fromSuccess(retireBookmarkReason)(
      { reasonId: reason.reasonId },
      context
    )

    const result = await editBookmarkReason(
      {
        reasonId: reason.reasonId,
        name: `renamed-${randomUUID()}`,
        description: 'Anything at all.',
      },
      context
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That bookmark reason is retired, so there is nothing to edit. Add a new reason instead.'
    )
  })

  it('fails when asked to reword Inbox', async () => {
    const context = await ownerContext()

    const result = await editBookmarkReason(
      {
        reasonId: inboxBookmarkReasonId,
        name: 'Unsorted',
        description: 'Anything at all.',
      },
      context
    )

    const revisions = await db()
      .selectFrom('bookmarkReasonDetailRevisions')
      .selectAll()
      .where('reasonId', '=', inboxBookmarkReasonId)
      .execute()

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'Inbox is where every unsorted bookmark lands, so its name and description belong to the product. Add a reason of your own instead.'
    )
    expect(revisions).toHaveLength(1)
  })

  it('fails when another active reason already carries that name', async () => {
    const context = await ownerContext()
    const taken = await createReason(context)
    const reason = await createReason(context)

    const result = await editBookmarkReason(
      {
        reasonId: reason.reasonId,
        name: taken.name.toUpperCase(),
        description: 'Anything at all.',
      },
      context
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(result.errors[0].message).toBe(
      `An active bookmark reason is already called "${taken.name}". Pick another name, or edit that reason.`
    )
  })

  it('lets a reason keep its own name while its description changes', async () => {
    const context = await ownerContext()
    const reason = await createReason(context)

    const { reason: edited } = await fromSuccess(editBookmarkReason)(
      {
        reasonId: reason.reasonId,
        name: reason.name,
        description: 'A sharper sentence about when this applies.',
      },
      context
    )

    expect(edited.name).toBe(reason.name)
    expect(edited.description).toBe(
      'A sharper sentence about when this applies.'
    )
  })
})

describe('retireBookmarkReason', () => {
  it('records the retirement that takes a reason out of the active list', async () => {
    const context = await ownerContext()
    const reason = await createReason(context)

    const { reason: retired } = await fromSuccess(retireBookmarkReason)(
      { reasonId: reason.reasonId },
      context
    )

    const retirements = await db()
      .selectFrom('bookmarkReasonRetirements')
      .selectAll()
      .where('reasonId', '=', reason.reasonId)
      .execute()

    const { reasons } = await fromSuccess(listBookmarkReasons)({}, context)

    expect(retired.reasonId).toBe(reason.reasonId)
    expect(retirements).toHaveLength(1)
    expect(reasons.map(({ reasonId }) => reasonId)).not.toContain(
      reason.reasonId
    )
  })

  it('fails when no reason carries that id', async () => {
    const context = await ownerContext()

    const result = await retireBookmarkReason({ reasonId: newId() }, context)

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No bookmark reason with that id exists. List your bookmark reasons to pick one.'
    )
  })

  it('fails when the reason is already retired', async () => {
    const context = await ownerContext()
    const reason = await createReason(context)

    await fromSuccess(retireBookmarkReason)(
      { reasonId: reason.reasonId },
      context
    )

    const result = await retireBookmarkReason(
      { reasonId: reason.reasonId },
      context
    )

    const retirements = await db()
      .selectFrom('bookmarkReasonRetirements')
      .selectAll()
      .where('reasonId', '=', reason.reasonId)
      .execute()

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That bookmark reason is already retired.'
    )
    expect(retirements).toHaveLength(1)
  })

  it('fails when asked to retire Inbox', async () => {
    const context = await ownerContext()

    const result = await retireBookmarkReason(
      { reasonId: inboxBookmarkReasonId },
      context
    )

    const retirements = await db()
      .selectFrom('bookmarkReasonRetirements')
      .selectAll()
      .where('reasonId', '=', inboxBookmarkReasonId)
      .execute()

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'Inbox is where every unsorted bookmark lands, so it cannot be retired. Retire a reason of your own instead.'
    )
    expect(retirements).toHaveLength(0)
  })
})

describe('listBookmarkReasons', () => {
  it('brings back an active reason with its current name and description', async () => {
    const context = await ownerContext()
    const reason = await createReason(context)

    const { reasons } = await fromSuccess(listBookmarkReasons)({}, context)

    expect(reasons).toContainEqual({
      reasonId: reason.reasonId,
      name: reason.name,
      description: reason.description,
      bookmarkCount: 0,
    })
  })

  it('counts the bookmarks currently carrying each reason', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)
    const sorted = await createBookmarkedMessage({ channelId: channel.id })
    await createBookmarkedMessage({ channelId: channel.id })

    await fromSuccess(setBookmarkReason)(
      { messageId: sorted.id, reasonId: reason.reasonId },
      context
    )

    const { reasons } = await fromSuccess(listBookmarkReasons)({}, context)
    const counted = reasons.find(({ reasonId }) => reasonId === reason.reasonId)
    const inbox = reasons.find(
      ({ reasonId }) => reasonId === inboxBookmarkReasonId
    )

    expect(counted?.bookmarkCount).toBe(1)
    expect(inbox?.bookmarkCount).toBe(1)
  })

  it('stops counting a bookmark once it is resolved', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)
    const message = await createBookmarkedMessage({ channelId: channel.id })

    await fromSuccess(setBookmarkReason)(
      { messageId: message.id, reasonId: reason.reasonId },
      context
    )
    await fromSuccess(resolveBookmark)({ messageId: message.id }, context)

    const { reasons } = await fromSuccess(listBookmarkReasons)({}, context)

    expect(
      reasons.find(({ reasonId }) => reasonId === reason.reasonId)
        ?.bookmarkCount
    ).toBe(0)
  })

  it('counts each bookmark by its event recorded last when an addition and a removal share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const context = await ownerContext({ guildId: guild.id })
    const resolvedLast = {
      message: await createMessage({ channelId: channel.id }),
      reason: await createReason(context),
    }
    const bookmarkedLast = {
      message: await createMessage({ channelId: channel.id }),
      reason: await createReason(context),
    }

    await recordBookmarkEventsAtOneInstant(
      resolvedLast.message.id,
      ['addition', 'removal', 'reason'],
      resolvedLast.reason.reasonId
    )
    await recordBookmarkEventsAtOneInstant(
      bookmarkedLast.message.id,
      ['removal', 'addition', 'reason'],
      bookmarkedLast.reason.reasonId
    )

    const { reasons } = await fromSuccess(listBookmarkReasons)({}, context)
    const countOf = ({ reason }: typeof resolvedLast) =>
      reasons.find(({ reasonId }) => reasonId === reason.reasonId)
        ?.bookmarkCount

    expect(countOf(resolvedLast)).toBe(0)
    expect(countOf(bookmarkedLast)).toBe(1)
  })

  it('names a reason by the detail revision recorded last when two share an instant', async () => {
    const context = await ownerContext()
    const reason = await createReason(context)
    const renamedLast = `renamed-last-${randomUUID()}`
    const sameInstant = '2099-03-10T00:00:00.000Z'

    await db()
      .insertInto('bookmarkReasonDetailRevisions')
      .values([
        {
          id: newId(),
          reasonId: reason.reasonId,
          name: `renamed-first-${randomUUID()}`,
          description: 'Renamed first.',
          createdAt: sameInstant,
        },
        {
          id: newId(),
          reasonId: reason.reasonId,
          name: renamedLast,
          description: 'Renamed last.',
          createdAt: sameInstant,
        },
      ])
      .execute()

    const { reasons } = await fromSuccess(listBookmarkReasons)({}, context)

    expect(
      reasons.find(({ reasonId }) => reasonId === reason.reasonId)?.name
    ).toBe(renamedLast)
  })

  it('refuses a context that cannot manage bookmarks', async () => {
    const context = await ownerContext()

    const result = await listBookmarkReasons(
      {},
      { ...context, canManageBookmarks: false }
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isContextError(result.errors[0])).toBe(true)
  })
})

describe('setBookmarkReason', () => {
  it('leaves nothing behind when the bookmark is resolved at the same moment', async () => {
    const { context, messageId, ownerReaction } =
      await aMessageTheOwnerCanBookmark()
    const { reasonId } = await createReason(context)

    requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))
    await Promise.all([
      fromSuccess(resolveBookmark)({ messageId }, context),
      setBookmarkReason({ messageId, reasonId }, context),
    ])
    requireRecorded(await recordOwnerBookmarkReaction(ownerReaction, context))

    const { bookmarks } = await fromSuccess(listBookmarks)(
      { includeSnoozed: true },
      context
    )

    expect(bookmarks).toHaveLength(1)
    expect(bookmarks[0].reasonId).toBe(inboxBookmarkReasonId)
  })

  it('appends the assignment that sorts a bookmark into a reason', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    const { bookmark } = await fromSuccess(setBookmarkReason)(
      { messageId: message.id, reasonId: reason.reasonId },
      context
    )

    const assignments = await db()
      .selectFrom('bookmarkReasonAssignments')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(bookmark.messageId).toBe(message.id)
    expect(bookmark.reasonId).toBe(reason.reasonId)
    expect(bookmark.reasonName).toBe(reason.name)
    expect(assignments).toHaveLength(1)
    expect(assignments[0].reasonId).toBe(reason.reasonId)
  })

  it('sends a bookmark back to Inbox on purpose', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    await fromSuccess(setBookmarkReason)(
      { messageId: message.id, reasonId: reason.reasonId },
      context
    )

    const { bookmark } = await fromSuccess(setBookmarkReason)(
      { messageId: message.id, reasonId: inboxBookmarkReasonId },
      context
    )

    const { bookmarks } = await fromSuccess(listBookmarks)({}, context)

    expect(bookmark.reasonName).toBe('Inbox')
    expect(bookmarks[0].reasonId).toBe(inboxBookmarkReasonId)
  })

  it('fails when the message is not bookmarked', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    const result = await setBookmarkReason(
      { messageId: message.id, reasonId: reason.reasonId },
      context
    )

    const assignments = await db()
      .selectFrom('bookmarkReasonAssignments')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That message is not bookmarked, so there is nothing to sort'
    )
    expect(assignments).toHaveLength(0)
  })

  it('fails when the bookmark was already resolved', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      bookmarkedAt: '2020-01-01T00:00:00.000Z',
    })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    await fromSuccess(resolveBookmark)({ messageId: message.id }, context)

    const result = await setBookmarkReason(
      { messageId: message.id, reasonId: reason.reasonId },
      context
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(result.errors[0].message).toBe(
      'That message is not bookmarked, so there is nothing to sort'
    )
  })

  it('fails when no reason carries that id', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })

    const result = await setBookmarkReason(
      { messageId: message.id, reasonId: newId() },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No bookmark reason with that id exists. List your bookmark reasons to pick one.'
    )
  })

  it('fails when the reason is retired', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    await fromSuccess(retireBookmarkReason)(
      { reasonId: reason.reasonId },
      context
    )

    const result = await setBookmarkReason(
      { messageId: message.id, reasonId: reason.reasonId },
      context
    )

    const assignments = await db()
      .selectFrom('bookmarkReasonAssignments')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That bookmark reason is retired, so nothing new can be given it. Pick an active reason, or add one.'
    )
    expect(assignments).toHaveLength(0)
  })

  it('fails when the message belongs to another Discord server', async () => {
    const guild = await createGuild()
    const otherGuild = await createGuild()
    const channel = await createChannel({ guildId: otherGuild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })
    const reason = await createReason(context)

    const result = await setBookmarkReason(
      { messageId: message.id, reasonId: reason.reasonId },
      context
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No message with that id has been ingested. List your bookmarks or catch up to pick one.'
    )
  })
})

describe('setBookmarkNote', () => {
  it('leaves no note behind when the bookmark is resolved at the same moment', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })

    await Promise.all([
      fromSuccess(resolveBookmark)({ messageId: message.id }, context),
      setBookmarkNote(
        { messageId: message.id, note: 'They need your yes or no by Friday.' },
        context
      ),
    ])
    await db()
      .insertInto('bookmarkAdditions')
      .values({ id: newId(), messageId: message.id, source: 'reaction' })
      .execute()

    expect(await noteOnTheList(context, message.id)).toBeNull()
  })

  it('gives a 🔖 capture the note it was given', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      source: 'reaction',
    })
    const context = await ownerContext({ guildId: guild.id })

    const { bookmark } = await fromSuccess(setBookmarkNote)(
      {
        messageId: message.id,
        note: '  They need your yes or no on moving the launch date.\n',
      },
      context
    )

    expect(bookmark.messageId).toBe(message.id)
    expect(bookmark.note).toBe(
      'They need your yes or no on moving the launch date.'
    )
    expect(await noteOnTheList(context, message.id)).toBe(bookmark.note)
  })

  it('replaces the note and keeps the earlier one as history', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })

    await fromSuccess(setBookmarkNote)(
      {
        messageId: message.id,
        note: 'They need your yes or no on moving the launch date.',
      },
      context
    )

    const { bookmark } = await fromSuccess(setBookmarkNote)(
      {
        messageId: message.id,
        note: 'They agreed on the date, only your OK is missing.',
      },
      context
    )

    expect(bookmark.note).toBe(
      'They agreed on the date, only your OK is missing.'
    )
    expect(await noteOnTheList(context, message.id)).toBe(bookmark.note)
    expect(await noteEventsOf(message.id)).toEqual({
      notes: [
        'They need your yes or no on moving the launch date.',
        'They agreed on the date, only your OK is missing.',
      ],
      clearingCount: 0,
    })
  })

  it('removes the note when given null, and takes a new one afterwards', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })

    await fromSuccess(setBookmarkNote)(
      { messageId: message.id, note: 'They need your yes or no by Friday.' },
      context
    )

    const { bookmark: cleared } = await fromSuccess(setBookmarkNote)(
      { messageId: message.id, note: null },
      context
    )

    expect(cleared.note).toBeNull()
    expect(await noteOnTheList(context, message.id)).toBeNull()

    await fromSuccess(setBookmarkNote)(
      { messageId: message.id, note: 'The invoice is waiting on your OK.' },
      context
    )

    expect(await noteOnTheList(context, message.id)).toBe(
      'The invoice is waiting on your OK.'
    )
  })

  it('answers with no note when there was none to remove', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })

    const { bookmark } = await fromSuccess(setBookmarkNote)(
      { messageId: message.id, note: null },
      context
    )

    expect(bookmark.messageId).toBe(message.id)
    expect(bookmark.note).toBeNull()
    expect(await noteOnTheList(context, message.id)).toBeNull()
  })

  it('takes a note of 500 characters', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const note = 'n'.repeat(500)

    const { bookmark } = await fromSuccess(setBookmarkNote)(
      { messageId: message.id, note },
      await ownerContext({ guildId: guild.id })
    )

    expect(bookmark.note).toBe(note)
  })

  it.each([
    ['a note of 501 characters', 'n'.repeat(501)],
    ['an empty note', ''],
    ['a blank note', ' \n '],
    ['a call that leaves the note out', undefined],
  ])('refuses %s and keeps the note there was', async (_refused, note) => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })

    await fromSuccess(setBookmarkNote)(
      { messageId: message.id, note: 'They need your yes or no by Friday.' },
      context
    )

    const result = await setBookmarkNote(
      { messageId: message.id, note },
      context
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(result.errors).toEqual([
      new InputError(
        'Write the note in up to 500 characters, or pass null to remove it',
        ['note']
      ),
    ])
    expect(await noteEventsOf(message.id)).toEqual({
      notes: ['They need your yes or no by Friday.'],
      clearingCount: 0,
    })
  })

  it.each([
    ['write', 'They need your yes or no by Friday.'],
    ['remove', null],
  ])(
    'refuses to %s a note on a message that is not bookmarked',
    async (_change, note) => {
      const { context, messageId } = await aMessageTheOwnerCanBookmark()

      const result = await setBookmarkNote({ messageId, note }, context)

      expect(result.success).toBe(false)
      if (result.success) throw new Error('expected a failure')
      expect(isInputError(result.errors[0])).toBe(true)
      expect(result.errors[0].message).toBe(
        'That message is not bookmarked, so it has no note to change. Bookmark it with bookmarks_add, which takes a note too.'
      )
      expect(await noteEventsOf(messageId)).toEqual({
        notes: [],
        clearingCount: 0,
      })
    }
  )

  it('fails when the bookmark was already resolved', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({
      channelId: channel.id,
      bookmarkedAt: '2020-01-01T00:00:00.000Z',
    })
    const context = await ownerContext({ guildId: guild.id })

    await fromSuccess(resolveBookmark)({ messageId: message.id }, context)

    const result = await setBookmarkNote(
      { messageId: message.id, note: 'They need your yes or no by Friday.' },
      context
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'That message is not bookmarked, so it has no note to change. Bookmark it with bookmarks_add, which takes a note too.'
    )
    expect(await noteEventsOf(message.id)).toEqual({
      notes: [],
      clearingCount: 0,
    })
  })

  it('fails when no message carries that id', async () => {
    const guild = await createGuild()
    const messageId = newId()

    const result = await setBookmarkNote(
      { messageId, note: 'They need your yes or no by Friday.' },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No message with that id has been ingested. List your bookmarks or catch up to pick one.'
    )
  })

  it('fails when the message belongs to another Discord server', async () => {
    const guild = await createGuild()
    const otherGuild = await createGuild()
    const channel = await createChannel({ guildId: otherGuild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })

    const result = await setBookmarkNote(
      { messageId: message.id, note: 'They need your yes or no by Friday.' },
      await ownerContext({ guildId: guild.id })
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No message with that id has been ingested. List your bookmarks or catch up to pick one.'
    )
    expect(await noteEventsOf(message.id)).toEqual({
      notes: [],
      clearingCount: 0,
    })
  })

  it('refuses a context that cannot manage bookmarks', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createBookmarkedMessage({ channelId: channel.id })
    const context = await ownerContext({ guildId: guild.id })

    const result = await setBookmarkNote(
      { messageId: message.id, note: 'They need your yes or no by Friday.' },
      { ...context, canManageBookmarks: false }
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isContextError(result.errors[0])).toBe(true)
    expect(await noteEventsOf(message.id)).toEqual({
      notes: [],
      clearingCount: 0,
    })
  })
})
