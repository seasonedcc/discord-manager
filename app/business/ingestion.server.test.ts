import { randomUUID } from 'node:crypto'
import { fromSuccess, isContextError, isInputError } from 'composable-functions'
import { sql } from 'kysely'
import { ownerCaps, ownerContext } from '~/business/auth.server'
import { readIngestionStatus } from '~/business/ingestion-status.server'
import { newId } from '~/framework/db.server'
import { makeSchedulerRunner } from '~/framework/scheduler.server'
import {
  createChannel,
  createGuild,
  createMessage,
  snowflake,
} from '~/test/fixtures'
import { beforeEach, db, describe, expect, it, vi } from '~/test/prelude'
import { atADistinctInstant } from '~/test/store-clock'
import {
  type BackfilledMessage,
  ChannelHistoryRefusedError,
  type ChannelLastMessageId,
  type FetchChannelHistory,
  backfillPageSize,
} from './ingestion.common'
import {
  backfillChannel,
  backfillIngestedChannels,
  listBackfillableChannels,
  listRefusedArchivedThreads,
  reconcileThreadArchivings,
  recordChannelArchiving,
  recordChannelRemoval,
  recordChannelRemovalIfGone,
  recordChannelSnapshot,
  recordChannelUnarchiving,
  recordGatewayConnection,
  recordGatewayDisconnection,
  recordGatewayHeartbeat,
  recordGatewayIdentification,
  recordIncomingMessage,
  recordMessageDeletion,
  recordMessageEdit,
  recordMessageReaction,
  recordMessageReactionClearing,
  recordMessageReactionRemoval,
  recordOwnerBookmarkReaction,
  recordOwnerBookmarkReactionClearing,
  recordOwnerBookmarkReactionRemoval,
  runBackfillSweep,
  runChannelBackfill,
} from './ingestion.server'

function ownerContextFor(
  guild: { discordGuildId: string },
  discordUserId = randomUUID()
) {
  return {
    ...ownerCaps(),
    owner: { discordUserId, guildId: guild.discordGuildId },
  }
}

function observedChannel(overrides: Record<string, unknown> = {}) {
  return {
    category: `category-${randomUUID()}`,
    discordChannelId: randomUUID(),
    isThread: false,
    name: `channel-${randomUUID()}`,
    position: 3,
    topic: `topic-${randomUUID()}`,
    ...overrides,
  }
}

function observedAuthor(overrides: Record<string, unknown> = {}) {
  return {
    discordUserId: randomUUID(),
    displayName: `display-name-${randomUUID()}`,
    username: `username-${randomUUID()}`,
    ...overrides,
  }
}

function backfilledMessage(
  overrides: Partial<BackfilledMessage> = {}
): BackfilledMessage {
  return {
    attachments: [],
    author: observedAuthor(),
    content: `content-${randomUUID()}`,
    discordCreatedAt: new Date().toISOString(),
    discordMessageId: snowflake(),
    embeds: [],
    mentionedDiscordUserIds: [],
    reactions: [],
    ...overrides,
  }
}

function replyReferencesOf(discordMessageId: string) {
  return db()
    .selectFrom('messageReplyReferences')
    .innerJoin('messages', 'messages.id', 'messageReplyReferences.messageId')
    .select([
      'messageReplyReferences.repliedToDiscordChannelId',
      'messageReplyReferences.repliedToDiscordGuildId',
      'messageReplyReferences.repliedToDiscordMessageId',
    ])
    .where('messages.discordMessageId', '=', discordMessageId)
    .execute()
}

function fullPage() {
  return Array.from({ length: backfillPageSize }, () => backfilledMessage())
}

function consecutiveMessages(count: number) {
  const firstId = BigInt(snowflake())
  const firstInstant = Date.parse('2026-07-30T09:00:00.000Z')

  return Array.from({ length: count }, (_, index) =>
    backfilledMessage({
      discordCreatedAt: new Date(firstInstant + index * 1000).toISOString(),
      discordMessageId: (firstId + BigInt(index)).toString(),
    })
  )
}

function discordHolding(messages: BackfilledMessage[]) {
  const requests: Parameters<FetchChannelHistory>[0][] = []
  const fetchChannelHistory: FetchChannelHistory = async (request) => {
    requests.push(request)

    return messages
      .filter(
        ({ discordMessageId }) =>
          BigInt(discordMessageId) > BigInt(request.afterDiscordMessageId)
      )
      .slice(0, request.limit)
  }

  return { fetchChannelHistory, messages, requests }
}

function fakeChannelHistory(pages: BackfilledMessage[][]) {
  const requests: Parameters<FetchChannelHistory>[0][] = []
  let nextPage = 0

  const fetchChannelHistory: FetchChannelHistory = async (request) => {
    requests.push(request)
    const page = pages[nextPage] ?? []
    nextPage += 1

    return page
  }

  return { fetchChannelHistory, requests }
}

const isChannelGone = async () => false

const failToAnswer: FetchChannelHistory = async () => {
  throw new Error('Discord answered 500')
}

const refuseTheHistory: FetchChannelHistory = async () => {
  throw new ChannelHistoryRefusedError('Missing Access')
}

async function configuredGuild() {
  const discordGuildId = ownerContext().owner.guildId

  await db()
    .insertInto('guilds')
    .values({ discordGuildId, id: newId() })
    .onConflict((oc) => oc.doNothing())
    .execute()

  return await db()
    .selectFrom('guilds')
    .selectAll()
    .where('discordGuildId', '=', discordGuildId)
    .executeTakeFirstOrThrow()
}

function messageRevisionsOf(messageId: string) {
  return db()
    .selectFrom('messageRevisions')
    .selectAll()
    .where('messageId', '=', messageId)
    .orderBy('createdAt', 'asc')
    .orderBy('id', 'asc')
    .execute()
}

function mentionedUserIdsOf(messageRevisionId: string) {
  return db()
    .selectFrom('messageRevisionUserMentions')
    .select('mentionedDiscordUserId')
    .where('messageRevisionId', '=', messageRevisionId)
    .orderBy('mentionedDiscordUserId', 'asc')
    .execute()
}

function embedsOf(messageRevisionId: string) {
  return db()
    .selectFrom('messageRevisionEmbeds')
    .select(['content', 'position'])
    .where('messageRevisionId', '=', messageRevisionId)
    .orderBy('position', 'asc')
    .execute()
}

function reactionAdditionsOf(messageId: string) {
  return db()
    .selectFrom('messageReactionAdditions')
    .select(['emoji', 'reactorDiscordUserId'])
    .where('messageId', '=', messageId)
    .orderBy('emoji', 'asc')
    .orderBy('reactorDiscordUserId', 'asc')
    .execute()
}

function bookmarkAdditionsOf(messageId: string) {
  return db()
    .selectFrom('bookmarkAdditions')
    .select(['id', 'source'])
    .where('messageId', '=', messageId)
    .execute()
}

function bookmarkRemovalsOf(messageId: string) {
  return db()
    .selectFrom('bookmarkRemovals')
    .select(['id', 'source'])
    .where('messageId', '=', messageId)
    .execute()
}

function reactionRemovalsOf(messageId: string) {
  return db()
    .selectFrom('messageReactionRemovals')
    .select(['emoji', 'reactorDiscordUserId'])
    .where('messageId', '=', messageId)
    .orderBy('emoji', 'asc')
    .orderBy('reactorDiscordUserId', 'asc')
    .execute()
}

function attachmentsOf(messageRevisionId: string) {
  return db()
    .selectFrom('messageRevisionAttachments')
    .select(['filename', 'position', 'size', 'url'])
    .where('messageRevisionId', '=', messageRevisionId)
    .orderBy('position', 'asc')
    .execute()
}

function messageInThread(thread: { discordChannelId: string }) {
  return {
    author: observedAuthor(),
    channel: {
      discordChannelId: thread.discordChannelId,
      isThread: true,
      name: 'incident',
    },
    content: 'back to this one',
    discordCreatedAt: '2026-07-30T10:00:00.000Z',
    discordMessageId: snowflake(),
    mentionedDiscordUserIds: [],
  }
}

describe('recordIncomingMessage', () => {
  it('records the channel, the author and the first revision of a new message', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = observedChannel()
    const author = observedAuthor()
    const discordMessageId = randomUUID()

    const result = await fromSuccess(recordIncomingMessage)(
      {
        author,
        channel,
        content: 'the first thing said',
        discordCreatedAt: '2026-07-30T10:00:00.000Z',
        discordMessageId,
        mentionedDiscordUserIds: [],
      },
      context
    )

    expect(result.outcome).toBe('recorded')

    const stored = await db()
      .selectFrom('messages')
      .innerJoin('channels', 'channels.id', 'messages.channelId')
      .innerJoin('members', 'members.id', 'messages.authorMemberId')
      .select([
        'messages.discordCreatedAt',
        'channels.discordChannelId',
        'members.discordUserId',
      ])
      .where('messages.id', '=', result.messageId)
      .executeTakeFirstOrThrow()

    expect(stored.discordChannelId).toBe(channel.discordChannelId)
    expect(stored.discordUserId).toBe(author.discordUserId)
    expect(stored.discordCreatedAt).toBe('2026-07-30T10:00:00.000Z')

    const revisions = await messageRevisionsOf(result.messageId)

    expect(revisions).toHaveLength(1)
    expect(revisions[0].content).toBe('the first thing said')
  })

  it('records every user Discord says the message mentions', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const pinged = snowflake()
    const alsoPinged = snowflake()

    const result = await fromSuccess(recordIncomingMessage)(
      {
        author: observedAuthor(),
        channel: observedChannel(),
        content: 'a reply that left the ping on',
        discordCreatedAt: '2026-07-30T10:00:00.000Z',
        discordMessageId: randomUUID(),
        mentionedDiscordUserIds: [pinged, alsoPinged, pinged],
      },
      context
    )

    const revisions = await messageRevisionsOf(result.messageId)
    const mentioned = await mentionedUserIdsOf(revisions[0].id)

    expect(mentioned.map((row) => row.mentionedDiscordUserId)).toEqual(
      [pinged, alsoPinged].sort()
    )
  })

  it('records what an alert message says in its embeds and attachments rather than in its text', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)

    const result = await fromSuccess(recordIncomingMessage)(
      {
        attachments: [
          {
            filename: 'stack-trace.txt',
            size: 4096,
            url: 'https://cdn.example.test/stack-trace.txt',
          },
        ],
        author: observedAuthor(),
        channel: observedChannel(),
        content: '',
        discordCreatedAt: '2026-07-30T10:00:00.000Z',
        discordMessageId: randomUUID(),
        embeds: [
          {
            authorName: 'Checkout service',
            description: 'TypeError: cannot read property id of undefined',
            fields: [
              { name: 'Environment', value: 'production' },
              { name: 'Events', value: '18 in the last hour' },
            ],
            title: 'New issue: checkout crashes on empty carts',
            url: 'https://alerts.example.test/issues/4821',
          },
        ],
        mentionedDiscordUserIds: [],
      },
      context
    )

    const revisions = await messageRevisionsOf(result.messageId)

    expect(revisions[0].content).toBe('')
    expect(await embedsOf(revisions[0].id)).toEqual([
      {
        content:
          'Checkout service\nNew issue: checkout crashes on empty carts (https://alerts.example.test/issues/4821)\nTypeError: cannot read property id of undefined\nEnvironment: production\nEvents: 18 in the last hour',
        position: 0,
      },
    ])
    expect(await attachmentsOf(revisions[0].id)).toEqual([
      {
        filename: 'stack-trace.txt',
        position: 0,
        size: 4096,
        url: 'https://cdn.example.test/stack-trace.txt',
      },
    ])
  })

  it('keeps only the embeds that render to words, at the place Discord put them', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)

    const result = await fromSuccess(recordIncomingMessage)(
      {
        author: observedAuthor(),
        channel: observedChannel(),
        content: 'the handbook everyone keeps asking for',
        discordCreatedAt: '2026-07-30T10:00:00.000Z',
        discordMessageId: randomUUID(),
        embeds: [{}, { url: 'https://handbook.example.test/onboarding' }],
        mentionedDiscordUserIds: [],
      },
      context
    )

    const revisions = await messageRevisionsOf(result.messageId)

    expect(await embedsOf(revisions[0].id)).toEqual([
      { content: 'https://handbook.example.test/onboarding', position: 1 },
    ])
  })

  it('records no mention when Discord says the message pinged nobody', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const quoted = snowflake()

    const result = await fromSuccess(recordIncomingMessage)(
      {
        author: observedAuthor(),
        channel: observedChannel(),
        content: `a reply to <@${quoted}> with the ping suppressed`,
        discordCreatedAt: '2026-07-30T10:00:00.000Z',
        discordMessageId: randomUUID(),
        mentionedDiscordUserIds: [],
      },
      context
    )

    const revisions = await messageRevisionsOf(result.messageId)

    expect(await mentionedUserIdsOf(revisions[0].id)).toHaveLength(0)
  })

  it('re-observes an already ingested message without adding a revision', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const message = {
      author: observedAuthor(),
      channel: observedChannel(),
      content: 'said once',
      discordCreatedAt: '2026-07-30T10:00:00.000Z',
      discordMessageId: randomUUID(),
      mentionedDiscordUserIds: [],
    }

    const first = await fromSuccess(recordIncomingMessage)(message, context)
    const second = await fromSuccess(recordIncomingMessage)(
      { ...message, content: 'a redelivery claiming something else' },
      context
    )

    expect(second.outcome).toBe('already_ingested')
    expect(second.messageId).toBe(first.messageId)

    const revisions = await messageRevisionsOf(first.messageId)

    expect(revisions).toHaveLength(1)
    expect(revisions[0].content).toBe('said once')
  })

  it('records a member revision only when the author changed their name', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = observedChannel()
    const author = observedAuthor()

    await fromSuccess(recordIncomingMessage)(
      {
        author,
        channel,
        content: 'one',
        discordCreatedAt: '2026-07-30T10:00:00.000Z',
        discordMessageId: randomUUID(),
        mentionedDiscordUserIds: [],
      },
      context
    )
    await fromSuccess(recordIncomingMessage)(
      {
        author,
        channel,
        content: 'two',
        discordCreatedAt: '2026-07-30T10:01:00.000Z',
        discordMessageId: randomUUID(),
        mentionedDiscordUserIds: [],
      },
      context
    )
    await fromSuccess(recordIncomingMessage)(
      {
        author: { ...author, displayName: 'The Renamed One' },
        channel,
        content: 'three',
        discordCreatedAt: '2026-07-30T10:02:00.000Z',
        discordMessageId: randomUUID(),
        mentionedDiscordUserIds: [],
      },
      context
    )

    const member = await db()
      .selectFrom('members')
      .select('id')
      .where('discordUserId', '=', author.discordUserId)
      .executeTakeFirstOrThrow()

    const revisions = await db()
      .selectFrom('memberDetailRevisions')
      .select('displayName')
      .where('memberId', '=', member.id)
      .execute()

    expect(revisions).toHaveLength(2)
    expect(revisions.map((revision) => revision.displayName)).toContain(
      'The Renamed One'
    )
  })

  it('refuses a context that cannot read messages', async () => {
    const guild = await createGuild()
    const result = await recordIncomingMessage(
      {
        author: observedAuthor(),
        channel: observedChannel(),
        content: 'nothing lands',
        discordCreatedAt: '2026-07-30T10:00:00.000Z',
        discordMessageId: randomUUID(),
        mentionedDiscordUserIds: [],
      },
      { ...ownerContextFor(guild), canReadMessages: false }
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isContextError(result.errors[0])).toBe(true)
  })

  it('records the whole locator of the message a reply answers', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const discordMessageId = randomUUID()
    const repliedTo = {
      discordChannelId: snowflake(),
      discordGuildId: guild.discordGuildId,
      discordMessageId: snowflake(),
    }

    await fromSuccess(recordIncomingMessage)(
      {
        author: observedAuthor(),
        channel: observedChannel(),
        content: 'answering that',
        discordCreatedAt: '2026-07-30T10:00:00.000Z',
        discordMessageId,
        mentionedDiscordUserIds: [],
        repliedTo,
      },
      context
    )

    expect(await replyReferencesOf(discordMessageId)).toEqual([
      {
        repliedToDiscordChannelId: repliedTo.discordChannelId,
        repliedToDiscordGuildId: repliedTo.discordGuildId,
        repliedToDiscordMessageId: repliedTo.discordMessageId,
      },
    ])
  })

  it('records no reply reference for a message that answers nothing', async () => {
    const guild = await createGuild()
    const discordMessageId = randomUUID()

    await fromSuccess(recordIncomingMessage)(
      {
        author: observedAuthor(),
        channel: observedChannel(),
        content: 'standing on its own',
        discordCreatedAt: '2026-07-30T10:00:00.000Z',
        discordMessageId,
        mentionedDiscordUserIds: [],
      },
      ownerContextFor(guild)
    )

    expect(await replyReferencesOf(discordMessageId)).toHaveLength(0)
  })

  it('keeps one reply reference when the same reply arrives twice', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const author = observedAuthor()
    const channel = observedChannel()
    const discordMessageId = randomUUID()
    const repliedTo = {
      discordChannelId: snowflake(),
      discordGuildId: guild.discordGuildId,
      discordMessageId: snowflake(),
    }
    const observed = {
      author,
      channel,
      content: 'delivered twice',
      discordCreatedAt: '2026-07-30T10:00:00.000Z',
      discordMessageId,
      mentionedDiscordUserIds: [],
      repliedTo,
    }

    await fromSuccess(recordIncomingMessage)(observed, context)
    const second = await fromSuccess(recordIncomingMessage)(observed, context)

    expect(second.outcome).toBe('already_ingested')
    expect(await replyReferencesOf(discordMessageId)).toHaveLength(1)
  })

  it('records that an archived thread came back, ahead of the live message that brought it back', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await archive(thread, context)

    const result = await fromSuccess(recordIncomingMessage)(
      messageInThread(thread),
      context
    )
    const unarchivings = await channelUnarchivingsOf(thread.id)

    expect(unarchivings).toHaveLength(1)
    expect(unarchivings[0].id < result.messageId).toBe(true)
  })

  it('records the revival once, however many live messages follow', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await archive(thread, context)
    await fromSuccess(recordIncomingMessage)(messageInThread(thread), context)
    await fromSuccess(recordIncomingMessage)(messageInThread(thread), context)

    expect(await channelUnarchivingsOf(thread.id)).toHaveLength(1)
  })

  it('records the revival once however closely a thread update and a live message follow each other', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const revivals: number[] = []

    for (let headStart = 0; headStart < 60; headStart += 1) {
      const thread = await createChannel({ guildId: guild.id, isThread: 1 })

      await archive(thread, context)

      const updating = recordChannelUnarchiving(
        { discordChannelId: thread.discordChannelId },
        context
      )

      for (let tick = 0; tick < headStart; tick += 1) await Promise.resolve()

      await Promise.all([
        updating,
        recordIncomingMessage(messageInThread(thread), context),
      ])

      revivals.push((await channelUnarchivingsOf(thread.id)).length)
    }

    expect(new Set(revivals)).toEqual(new Set([1]))
  })

  it('records the revival even when a backfill stored the live message first', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })
    const [live] = consecutiveMessages(1)

    await archive(thread, context)
    await backfill(thread, context, [live])

    expect(await storedMessageIdsOf(thread)).toEqual(idsOf([live]))
    expect(await channelUnarchivingsOf(thread.id)).toHaveLength(0)

    await hearLive(thread, live, context, { isThread: true })

    expect(await channelUnarchivingsOf(thread.id)).toHaveLength(1)
  })

  it.each([
    { isThread: 0, kind: 'an ordinary channel' },
    { isThread: 1, kind: 'an active thread' },
  ])('records no revival for $kind', async ({ isThread }) => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id, isThread })
    const [live] = consecutiveMessages(1)

    await hearLive(channel, live, ownerContextFor(guild), {
      isThread: isThread === 1,
    })

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf([live]))
    expect(await channelUnarchivingsOf(channel.id)).toHaveLength(0)
  })
})

describe('recordMessageEdit', () => {
  it('appends a full snapshot of the edited message', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({
      channelId: channel.id,
      content: 'before the edit',
    })

    const result = await fromSuccess(recordMessageEdit)(
      {
        attachments: [],
        content: 'after the edit',
        discordMessageId: message.discordMessageId,
        embeds: [],
        mentionedDiscordUserIds: [],
      },
      context
    )

    expect(result.outcome).toBe('recorded')

    const revisions = await messageRevisionsOf(message.id)

    expect(revisions).toHaveLength(2)
    expect(revisions.map((revision) => revision.content)).toEqual(
      expect.arrayContaining(['before the edit', 'after the edit'])
    )
  })

  it('attaches the mention set Discord stamped on the edit to the new revision', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({
      channelId: channel.id,
      content: 'nobody is named here',
    })
    const pinged = snowflake()

    await fromSuccess(recordMessageEdit)(
      {
        attachments: [],
        content: `now it names <@${pinged}>`,
        discordMessageId: message.discordMessageId,
        embeds: [],
        mentionedDiscordUserIds: [pinged],
      },
      context
    )

    const [first, second] = await messageRevisionsOf(message.id)

    expect(await mentionedUserIdsOf(first.id)).toHaveLength(0)
    expect(
      (await mentionedUserIdsOf(second.id)).map(
        (row) => row.mentionedDiscordUserId
      )
    ).toEqual([pinged])
  })

  it('leaves the new revision unmentioned when the edit took the ping away', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const pinged = snowflake()
    const message = await createMessage({
      channelId: channel.id,
      content: `please look <@${pinged}>`,
      mentionedDiscordUserIds: [pinged],
    })

    await fromSuccess(recordMessageEdit)(
      {
        attachments: [],
        content: 'never mind, sorted it myself',
        discordMessageId: message.discordMessageId,
        embeds: [],
        mentionedDiscordUserIds: [],
      },
      context
    )

    const [first, second] = await messageRevisionsOf(message.id)

    expect(
      (await mentionedUserIdsOf(first.id)).map(
        (row) => row.mentionedDiscordUserId
      )
    ).toEqual([pinged])
    expect(await mentionedUserIdsOf(second.id)).toHaveLength(0)
  })

  it('attaches the embeds and attachments Discord stamped on the edit to the new revision', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({
      channelId: channel.id,
      content: 'the alert before it escalated',
    })

    await fromSuccess(recordMessageEdit)(
      {
        attachments: [
          {
            filename: 'incident.pdf',
            size: 91234,
            url: 'https://cdn.example.test/incident.pdf',
          },
        ],
        content: '',
        discordMessageId: message.discordMessageId,
        embeds: [
          { description: 'Paging the on-call engineer', title: 'Escalated' },
        ],
        mentionedDiscordUserIds: [],
      },
      context
    )

    const [first, second] = await messageRevisionsOf(message.id)

    expect(await embedsOf(first.id)).toHaveLength(0)
    expect(await embedsOf(second.id)).toEqual([
      { content: 'Escalated\nPaging the on-call engineer', position: 0 },
    ])
    expect(await attachmentsOf(second.id)).toEqual([
      {
        filename: 'incident.pdf',
        position: 0,
        size: 91234,
        url: 'https://cdn.example.test/incident.pdf',
      },
    ])
  })

  it('leaves the new revision without embeds when the edit took them away', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({
      attachments: [
        {
          filename: 'chart.png',
          size: 2048,
          url: 'https://cdn.example.test/chart.png',
        },
      ],
      channelId: channel.id,
      content: 'have a look at this',
      embeds: ['A preview of the dashboard'],
    })

    await fromSuccess(recordMessageEdit)(
      {
        attachments: [],
        content: 'never mind, the dashboard moved',
        discordMessageId: message.discordMessageId,
        embeds: [],
        mentionedDiscordUserIds: [],
      },
      context
    )

    const [first, second] = await messageRevisionsOf(message.id)

    expect(await embedsOf(first.id)).toHaveLength(1)
    expect(await attachmentsOf(first.id)).toHaveLength(1)
    expect(await embedsOf(second.id)).toHaveLength(0)
    expect(await attachmentsOf(second.id)).toHaveLength(0)
  })

  it('skips an edit of a message this deployment never ingested', async () => {
    const guild = await createGuild()

    const result = await fromSuccess(recordMessageEdit)(
      {
        attachments: [],
        content: 'nowhere to land',
        discordMessageId: randomUUID(),
        embeds: [],
        mentionedDiscordUserIds: [],
      },
      ownerContextFor(guild)
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'message_not_ingested',
    })
  })

  it('skips an edit of a message ingested for another guild', async () => {
    const channel = await createChannel()
    const message = await createMessage({ channelId: channel.id })
    const anotherGuild = await createGuild()

    const result = await fromSuccess(recordMessageEdit)(
      {
        attachments: [],
        content: 'from the wrong server',
        discordMessageId: message.discordMessageId,
        embeds: [],
        mentionedDiscordUserIds: [],
      },
      ownerContextFor(anotherGuild)
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'message_not_ingested',
    })

    const revisions = await messageRevisionsOf(message.id)

    expect(revisions).toHaveLength(1)
  })
})

describe('recordMessageDeletion', () => {
  it('records the deletion of an ingested message', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    await fromSuccess(recordMessageDeletion)(
      { discordMessageId: message.discordMessageId },
      ownerContextFor(guild)
    )

    const deletions = await db()
      .selectFrom('messageDeletions')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(deletions).toHaveLength(1)
  })

  it('skips a deletion of a message this deployment never ingested', async () => {
    const guild = await createGuild()

    const result = await fromSuccess(recordMessageDeletion)(
      { discordMessageId: randomUUID() },
      ownerContextFor(guild)
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'message_not_ingested',
    })
  })
})

function channelAttributeRowsOf(channelId: string) {
  return Promise.all([
    db()
      .selectFrom('channelTopicChanges')
      .select('topic')
      .where('channelId', '=', channelId)
      .execute(),
    db()
      .selectFrom('channelTopicClearings')
      .select('id')
      .where('channelId', '=', channelId)
      .execute(),
    db()
      .selectFrom('channelCategoryChanges')
      .select('category')
      .where('channelId', '=', channelId)
      .execute(),
    db()
      .selectFrom('channelCategoryClearings')
      .select('id')
      .where('channelId', '=', channelId)
      .execute(),
    db()
      .selectFrom('channelPositionChanges')
      .select('position')
      .where('channelId', '=', channelId)
      .execute(),
  ]).then(
    ([topics, topicClearings, categories, categoryClearings, positions]) => ({
      categories,
      categoryClearings,
      positions,
      topicClearings,
      topics,
    })
  )
}

async function changeAndClearEveryAttributeAtOnce(
  channelId: string,
  recordedLast: 'change' | 'clearing',
  instant: string
) {
  const change = async () => {
    await db()
      .insertInto('channelTopicChanges')
      .values({ id: newId(), channelId, topic: 'Company', createdAt: instant })
      .execute()
    await db()
      .insertInto('channelCategoryChanges')
      .values({
        id: newId(),
        channelId,
        category: 'Company',
        createdAt: instant,
      })
      .execute()
    await db()
      .insertInto('channelPositionChanges')
      .values({ id: newId(), channelId, position: 4, createdAt: instant })
      .execute()
  }
  const clear = async () => {
    await db()
      .insertInto('channelTopicClearings')
      .values({ id: newId(), channelId, createdAt: instant })
      .execute()
    await db()
      .insertInto('channelCategoryClearings')
      .values({ id: newId(), channelId, createdAt: instant })
      .execute()
    await db()
      .insertInto('channelPositionClearings')
      .values({ id: newId(), channelId, createdAt: instant })
      .execute()
  }

  if (recordedLast === 'change') {
    await clear()
    await change()
  } else {
    await change()
    await clear()
  }
}

async function attributeEventCountsOf(channelId: string) {
  const countOf = async (
    table:
      | 'channelTopicChanges'
      | 'channelTopicClearings'
      | 'channelCategoryChanges'
      | 'channelCategoryClearings'
      | 'channelPositionChanges'
      | 'channelPositionClearings'
  ) =>
    (
      await db()
        .selectFrom(table)
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('channelId', '=', channelId)
        .executeTakeFirstOrThrow()
    ).count

  return {
    categories: await countOf('channelCategoryChanges'),
    categoryClearings: await countOf('channelCategoryClearings'),
    positionClearings: await countOf('channelPositionClearings'),
    positions: await countOf('channelPositionChanges'),
    topicClearings: await countOf('channelTopicClearings'),
    topics: await countOf('channelTopicChanges'),
  }
}

describe('recordChannelSnapshot', () => {
  it('records no attribute event for a channel that carries none', async () => {
    const guild = await createGuild()
    const channel = observedChannel({
      category: undefined,
      position: undefined,
      topic: undefined,
    })

    const result = await fromSuccess(recordChannelSnapshot)(
      channel,
      ownerContextFor(guild)
    )

    const revisions = await db()
      .selectFrom('channelDetailRevisions')
      .selectAll()
      .where('channelId', '=', result.channelId)
      .execute()
    const attributes = await channelAttributeRowsOf(result.channelId)

    expect(revisions).toHaveLength(1)
    expect(revisions[0].isThread).toBe(0)
    expect(attributes.topics).toHaveLength(0)
    expect(attributes.topicClearings).toHaveLength(0)
    expect(attributes.categories).toHaveLength(0)
    expect(attributes.categoryClearings).toHaveLength(0)
    expect(attributes.positions).toHaveLength(0)
  })

  it('records the attributes the channel does carry', async () => {
    const guild = await createGuild()
    const channel = observedChannel({
      category: 'Company',
      position: 4,
      topic: 'where it happens',
    })

    const result = await fromSuccess(recordChannelSnapshot)(
      channel,
      ownerContextFor(guild)
    )

    const attributes = await channelAttributeRowsOf(result.channelId)

    expect(attributes.topics.map(({ topic }) => topic)).toEqual([
      'where it happens',
    ])
    expect(attributes.categories.map(({ category }) => category)).toEqual([
      'Company',
    ])
    expect(attributes.positions.map(({ position }) => position)).toEqual([4])
  })

  it('appends a revision only when the name or the thread flag changed', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = observedChannel()

    const first = await fromSuccess(recordChannelSnapshot)(channel, context)
    await fromSuccess(recordChannelSnapshot)(channel, context)
    await fromSuccess(recordChannelSnapshot)(
      { ...channel, name: 'renamed-channel' },
      context
    )

    const revisions = await db()
      .selectFrom('channelDetailRevisions')
      .select('name')
      .where('channelId', '=', first.channelId)
      .execute()

    expect(revisions).toHaveLength(2)
    expect(revisions.map((revision) => revision.name)).toContain(
      'renamed-channel'
    )
  })

  it('appends an attribute event only when that attribute changed', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = observedChannel({ category: 'Company', topic: 'first' })

    const first = await fromSuccess(recordChannelSnapshot)(channel, context)
    await fromSuccess(recordChannelSnapshot)(channel, context)
    await fromSuccess(recordChannelSnapshot)(
      { ...channel, topic: 'second' },
      context
    )

    const attributes = await channelAttributeRowsOf(first.channelId)

    expect(attributes.topics.map(({ topic }) => topic).sort()).toEqual([
      'first',
      'second',
    ])
    expect(attributes.categories).toHaveLength(1)
  })

  it('records a clearing when an attribute the channel had is gone', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = observedChannel({ category: 'Company', topic: 'for now' })

    const first = await fromSuccess(recordChannelSnapshot)(channel, context)
    await fromSuccess(recordChannelSnapshot)(
      { ...channel, category: undefined, topic: undefined },
      context
    )
    await fromSuccess(recordChannelSnapshot)(
      { ...channel, category: undefined, topic: undefined },
      context
    )

    const attributes = await channelAttributeRowsOf(first.channelId)

    expect(attributes.topics).toHaveLength(1)
    expect(attributes.topicClearings).toHaveLength(1)
    expect(attributes.categoryClearings).toHaveLength(1)
  })

  it('reads each attribute by the event recorded last when a change and a clearing share an instant', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const changedLast = await createChannel({ guildId: guild.id })
    const clearedLast = await createChannel({ guildId: guild.id })
    const sameInstant = '2099-03-02T00:00:00.000Z'

    await changeAndClearEveryAttributeAtOnce(
      changedLast.id,
      'change',
      sameInstant
    )
    await changeAndClearEveryAttributeAtOnce(
      clearedLast.id,
      'clearing',
      sameInstant
    )

    await fromSuccess(recordChannelSnapshot)(
      observedChannel({
        category: 'Company',
        discordChannelId: changedLast.discordChannelId,
        position: 4,
        topic: 'Company',
      }),
      context
    )
    await fromSuccess(recordChannelSnapshot)(
      observedChannel({
        category: undefined,
        discordChannelId: clearedLast.discordChannelId,
        position: undefined,
        topic: undefined,
      }),
      context
    )

    const oneOfEach = {
      categories: 1,
      categoryClearings: 1,
      positionClearings: 1,
      positions: 1,
      topicClearings: 1,
      topics: 1,
    }

    expect(await attributeEventCountsOf(changedLast.id)).toEqual(oneOfEach)
    expect(await attributeEventCountsOf(clearedLast.id)).toEqual(oneOfEach)
  })

  it('records a thread as a channel of its own, with no position', async () => {
    const guild = await createGuild()
    const thread = observedChannel({ isThread: true, position: undefined })

    const result = await fromSuccess(recordChannelSnapshot)(
      thread,
      ownerContextFor(guild)
    )

    const revision = await db()
      .selectFrom('channelDetailRevisions')
      .selectAll()
      .where('channelId', '=', result.channelId)
      .executeTakeFirstOrThrow()
    const attributes = await channelAttributeRowsOf(result.channelId)

    expect(revision.isThread).toBe(1)
    expect(attributes.positions).toHaveLength(0)
  })
})

function channelRemovalsOf(channelId: string) {
  return db()
    .selectFrom('channelRemovals')
    .selectAll()
    .where('channelId', '=', channelId)
    .execute()
}

describe('recordChannelRemoval', () => {
  it('records the removal of an ingested channel', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })

    await fromSuccess(recordChannelRemoval)(
      { discordChannelId: channel.discordChannelId },
      ownerContextFor(guild)
    )

    const removals = await db()
      .selectFrom('channelRemovals')
      .selectAll()
      .where('channelId', '=', channel.id)
      .execute()

    expect(removals).toHaveLength(1)
  })

  it('skips the removal of a channel this deployment never ingested', async () => {
    const guild = await createGuild()

    const result = await fromSuccess(recordChannelRemoval)(
      { discordChannelId: randomUUID() },
      ownerContextFor(guild)
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'channel_not_ingested',
    })
  })

  it('records one removal however many times the deletion is heard', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const remove = () =>
      fromSuccess(recordChannelRemoval)(
        { discordChannelId: channel.discordChannelId },
        ownerContextFor(guild)
      )
    const recorded = { channelId: channel.id, outcome: 'recorded' }
    const alreadyRemoved = {
      outcome: 'skipped',
      reason: 'channel_is_already_removed',
    }

    expect(await Promise.all([remove(), remove()])).toEqual([
      recorded,
      alreadyRemoved,
    ])
    expect(await remove()).toEqual(alreadyRemoved)
    expect(await channelRemovalsOf(channel.id)).toHaveLength(1)
  })
})

describe('recordChannelRemovalIfGone', () => {
  it.each([
    { isThread: 0, kind: 'a channel' },
    { isThread: 1, kind: 'a thread' },
  ])(
    'records the removal of $kind Discord says is gone, once',
    async ({ isThread }) => {
      const guild = await createGuild()
      const context = ownerContextFor(guild)
      const channel = await createChannel({ guildId: guild.id, isThread })
      const asked: string[] = []
      const recordIfGone = () =>
        fromSuccess(recordChannelRemovalIfGone)(
          {
            channelId: channel.id,
            isChannelGone: async (discordChannelId: string) => {
              asked.push(discordChannelId)

              return true
            },
          },
          context
        )

      expect(await recordIfGone()).toEqual({
        channelId: channel.id,
        outcome: 'recorded',
      })
      expect(asked).toEqual([channel.discordChannelId])
      expect(await recordIfGone()).toEqual({
        outcome: 'skipped',
        reason: 'channel_is_already_removed',
      })
      expect(await channelRemovalsOf(channel.id)).toHaveLength(1)
    }
  )

  it.each([
    { isChannelGone: async () => false, lookup: 'finds the channel' },
    {
      isChannelGone: async () => {
        throw new Error('Discord answered 500')
      },
      lookup: 'fails',
    },
  ])('records nothing when the lookup $lookup', async ({ isChannelGone }) => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id, isThread: 1 })

    expect(
      await fromSuccess(recordChannelRemovalIfGone)(
        { channelId: channel.id, isChannelGone },
        ownerContextFor(guild)
      )
    ).toEqual({
      outcome: 'skipped',
      reason: 'channel_is_not_known_to_be_gone',
    })
    expect(await channelRemovalsOf(channel.id)).toHaveLength(0)
  })

  it('asks Discord nothing about a channel of another server', async () => {
    const guild = await createGuild()
    const elsewhere = await createChannel()
    const isChannelGone = vi.fn(async () => true)

    expect(
      await fromSuccess(recordChannelRemovalIfGone)(
        { channelId: elsewhere.id, isChannelGone },
        ownerContextFor(guild)
      )
    ).toEqual({ outcome: 'skipped', reason: 'channel_not_ingested' })
    expect(isChannelGone).not.toHaveBeenCalled()
    expect(await channelRemovalsOf(elsewhere.id)).toHaveLength(0)
  })
})

function channelArchivingsOf(channelId: string) {
  return db()
    .selectFrom('channelArchivings')
    .selectAll()
    .where('channelId', '=', channelId)
    .execute()
}

function channelUnarchivingsOf(channelId: string) {
  return db()
    .selectFrom('channelUnarchivings')
    .selectAll()
    .where('channelId', '=', channelId)
    .execute()
}

async function archiveAndUnarchiveAtOnce(
  channelId: string,
  recordedLast: 'archiving' | 'unarchiving',
  instant: string
) {
  const archive = () =>
    db()
      .insertInto('channelArchivings')
      .values({ id: newId(), channelId, createdAt: instant })
      .execute()
  const unarchive = () =>
    db()
      .insertInto('channelUnarchivings')
      .values({ id: newId(), channelId, createdAt: instant })
      .execute()

  if (recordedLast === 'archiving') {
    await unarchive()
    await archive()
  } else {
    await archive()
    await unarchive()
  }
}

describe('recordChannelArchiving', () => {
  it('records that a thread went quiet enough for Discord to archive it', async () => {
    const guild = await createGuild()
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    const result = await fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      ownerContextFor(guild)
    )

    expect(result).toEqual({ channelId: thread.id, outcome: 'recorded' })
    expect(await channelArchivingsOf(thread.id)).toHaveLength(1)
  })

  it('records nothing when the thread is already archived', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )
    const result = await fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'channel_is_already_archived',
    })
    expect(await channelArchivingsOf(thread.id)).toHaveLength(1)
  })

  it('archives again once the thread has been revived', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )
    await fromSuccess(recordChannelUnarchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )
    await fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )

    expect(await channelArchivingsOf(thread.id)).toHaveLength(2)
  })

  it('skips a channel this deployment never ingested', async () => {
    const guild = await createGuild()

    const result = await fromSuccess(recordChannelArchiving)(
      { discordChannelId: randomUUID() },
      ownerContextFor(guild)
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'channel_not_ingested',
    })
  })

  it('reads the archive event recorded last when an archiving and an unarchiving share an instant', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const archivedLast = await createChannel({ guildId: guild.id, isThread: 1 })
    const unarchivedLast = await createChannel({
      guildId: guild.id,
      isThread: 1,
    })
    const sameInstant = '2099-03-01T00:00:00.000Z'

    await archiveAndUnarchiveAtOnce(archivedLast.id, 'archiving', sameInstant)
    await archiveAndUnarchiveAtOnce(
      unarchivedLast.id,
      'unarchiving',
      sameInstant
    )

    const archive = (thread: { discordChannelId: string }) =>
      fromSuccess(recordChannelArchiving)(
        { discordChannelId: thread.discordChannelId },
        context
      )

    expect(await archive(archivedLast)).toEqual({
      outcome: 'skipped',
      reason: 'channel_is_already_archived',
    })
    expect(await archive(unarchivedLast)).toEqual({
      channelId: unarchivedLast.id,
      outcome: 'recorded',
    })
  })
})

describe('recordChannelUnarchiving', () => {
  it('records that an archived thread came back to life', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )
    const result = await fromSuccess(recordChannelUnarchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )

    expect(result).toEqual({ channelId: thread.id, outcome: 'recorded' })
    expect(await channelUnarchivingsOf(thread.id)).toHaveLength(1)
  })

  it('records nothing for a thread that was never archived', async () => {
    const guild = await createGuild()
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    const result = await fromSuccess(recordChannelUnarchiving)(
      { discordChannelId: thread.discordChannelId },
      ownerContextFor(guild)
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'channel_is_not_archived',
    })
    expect(await channelUnarchivingsOf(thread.id)).toHaveLength(0)
  })

  it('skips a channel this deployment never ingested', async () => {
    const guild = await createGuild()

    const result = await fromSuccess(recordChannelUnarchiving)(
      { discordChannelId: randomUUID() },
      ownerContextFor(guild)
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'channel_not_ingested',
    })
  })
})

describe('reconcileThreadArchivings', () => {
  it('archives every known thread the guild no longer lists as active', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const stillActive = await createChannel({ guildId: guild.id, isThread: 1 })
    const goneQuiet = await createChannel({ guildId: guild.id, isThread: 1 })

    const result = await fromSuccess(reconcileThreadArchivings)(
      { activeThreadDiscordChannelIds: [stillActive.discordChannelId] },
      context
    )

    expect(result.archivedChannelIds).toEqual([goneQuiet.id])
    expect(result.unarchivedChannelIds).toEqual([])
    expect(await channelArchivingsOf(goneQuiet.id)).toHaveLength(1)
    expect(await channelArchivingsOf(stillActive.id)).toHaveLength(0)
  })

  it('unarchives a thread the guild lists as active again', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const revived = await createChannel({ guildId: guild.id, isThread: 1 })

    await fromSuccess(recordChannelArchiving)(
      { discordChannelId: revived.discordChannelId },
      context
    )
    const result = await fromSuccess(reconcileThreadArchivings)(
      { activeThreadDiscordChannelIds: [revived.discordChannelId] },
      context
    )

    expect(result.unarchivedChannelIds).toEqual([revived.id])
    expect(result.archivedChannelIds).toEqual([])
    expect(await channelUnarchivingsOf(revived.id)).toHaveLength(1)
  })

  it('records nothing for threads already in the state the guild reports', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const active = await createChannel({ guildId: guild.id, isThread: 1 })
    const archived = await createChannel({ guildId: guild.id, isThread: 1 })

    await fromSuccess(recordChannelArchiving)(
      { discordChannelId: archived.discordChannelId },
      context
    )
    const result = await fromSuccess(reconcileThreadArchivings)(
      { activeThreadDiscordChannelIds: [active.discordChannelId] },
      context
    )

    expect(result).toEqual({ archivedChannelIds: [], unarchivedChannelIds: [] })
    expect(await channelArchivingsOf(archived.id)).toHaveLength(1)
    expect(await channelUnarchivingsOf(archived.id)).toHaveLength(0)
  })

  it('never archives a channel that is not a thread', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })

    const result = await fromSuccess(reconcileThreadArchivings)(
      { activeThreadDiscordChannelIds: [] },
      context
    )

    expect(result.archivedChannelIds).toEqual([])
    expect(await channelArchivingsOf(channel.id)).toHaveLength(0)
  })

  it('never archives a thread the bot can no longer see', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const removed = await createChannel({ guildId: guild.id, isThread: 1 })

    await fromSuccess(recordChannelRemoval)(
      { discordChannelId: removed.discordChannelId },
      context
    )
    const result = await fromSuccess(reconcileThreadArchivings)(
      { activeThreadDiscordChannelIds: [] },
      context
    )

    expect(result.archivedChannelIds).toEqual([])
    expect(await channelArchivingsOf(removed.id)).toHaveLength(0)
  })

  it('leaves the threads of another server alone', async () => {
    const guild = await createGuild()
    const otherGuild = await createGuild()
    const otherThread = await createChannel({
      guildId: otherGuild.id,
      isThread: 1,
    })

    await fromSuccess(reconcileThreadArchivings)(
      { activeThreadDiscordChannelIds: [] },
      ownerContextFor(guild)
    )

    expect(await channelArchivingsOf(otherThread.id)).toHaveLength(0)
  })

  it('reads the archive event recorded last when an archiving and an unarchiving share an instant', async () => {
    const guild = await createGuild()
    const archivedLast = await createChannel({ guildId: guild.id, isThread: 1 })
    const unarchivedLast = await createChannel({
      guildId: guild.id,
      isThread: 1,
    })
    const sameInstant = '2099-03-01T00:00:00.000Z'

    await archiveAndUnarchiveAtOnce(archivedLast.id, 'archiving', sameInstant)
    await archiveAndUnarchiveAtOnce(
      unarchivedLast.id,
      'unarchiving',
      sameInstant
    )

    const result = await fromSuccess(reconcileThreadArchivings)(
      { activeThreadDiscordChannelIds: [] },
      ownerContextFor(guild)
    )

    expect(result.archivedChannelIds).toEqual([unarchivedLast.id])
  })

  it('tells a thread by the detail revision recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const threadLast = await createChannel({ guildId: guild.id })
    const channelLast = await createChannel({ guildId: guild.id })
    const sameInstant = '2099-03-01T00:00:00.000Z'

    await db()
      .insertInto('channelDetailRevisions')
      .values([
        {
          id: newId(),
          channelId: threadLast.id,
          name: 'a channel first',
          isThread: 0,
          createdAt: sameInstant,
        },
        {
          id: newId(),
          channelId: channelLast.id,
          name: 'a thread first',
          isThread: 1,
          createdAt: sameInstant,
        },
        {
          id: newId(),
          channelId: threadLast.id,
          name: 'a thread last',
          isThread: 1,
          createdAt: sameInstant,
        },
        {
          id: newId(),
          channelId: channelLast.id,
          name: 'a channel last',
          isThread: 0,
          createdAt: sameInstant,
        },
      ])
      .execute()

    const result = await fromSuccess(reconcileThreadArchivings)(
      { activeThreadDiscordChannelIds: [] },
      ownerContextFor(guild)
    )

    expect(result.archivedChannelIds).toEqual([threadLast.id])
  })
})

describe('recordGatewayConnection', () => {
  it('records that the bot linked to Discord', async () => {
    const guild = await createGuild()

    const result = await fromSuccess(recordGatewayConnection)(
      {},
      ownerContextFor(guild)
    )

    const connections = await db()
      .selectFrom('gatewayConnections')
      .selectAll()
      .where('id', '=', result.gatewayConnectionId)
      .execute()

    expect(connections).toHaveLength(1)
  })
})

describe('recordGatewayDisconnection', () => {
  it('records that the bot lost its link to Discord once, until it connects again', async () => {
    const context = ownerContextFor(await createGuild())
    const startedAt = newId()
    const loseTheLink = () =>
      atADistinctInstant(() =>
        fromSuccess(recordGatewayDisconnection)({}, context)
      )

    await connectGateway(context)
    const first = await loseTheLink()
    const whileLost = await loseTheLink()
    await connectGateway(context)
    const second = await loseTheLink()

    expect(whileLost).toEqual({
      outcome: 'skipped',
      reason: 'drop_is_already_recorded',
    })
    expect(
      await db()
        .selectFrom('gatewayDisconnections')
        .select('id')
        .where('id', '>', startedAt)
        .orderBy('id')
        .execute()
    ).toEqual(
      [first, second].map((drop) => ({
        id: drop.outcome === 'recorded' && drop.gatewayDisconnectionId,
      }))
    )
  })
})

describe('recordGatewayHeartbeat', () => {
  it('records that the daemon is still alive', async () => {
    const guild = await createGuild()

    const result = await fromSuccess(recordGatewayHeartbeat)(
      {},
      ownerContextFor(guild)
    )

    const heartbeats = await db()
      .selectFrom('gatewayHeartbeats')
      .selectAll()
      .where('id', '=', result.gatewayHeartbeatId)
      .execute()

    expect(heartbeats).toHaveLength(1)
  })
})

describe('recordGatewayIdentification', () => {
  it('records which bot user the gateway authenticated as, against the configured server', async () => {
    const guild = await createGuild()
    const botDiscordUserId = snowflake()

    const result = await fromSuccess(recordGatewayIdentification)(
      { botDiscordUserId },
      ownerContextFor(guild)
    )

    const identifications = await db()
      .selectFrom('gatewayIdentifications')
      .selectAll()
      .where('id', '=', result.gatewayIdentificationId)
      .execute()

    expect(identifications).toHaveLength(1)
    expect(identifications[0].botDiscordUserId).toBe(botDiscordUserId)
    expect(identifications[0].guildId).toBe(guild.id)
  })

  it('creates the configured server on the way in, so a first ready has somewhere to record', async () => {
    const discordGuildId = snowflake()
    const botDiscordUserId = snowflake()

    const result = await fromSuccess(recordGatewayIdentification)(
      { botDiscordUserId },
      ownerContextFor({ discordGuildId })
    )

    const identification = await db()
      .selectFrom('gatewayIdentifications')
      .innerJoin('guilds', 'guilds.id', 'gatewayIdentifications.guildId')
      .select('guilds.discordGuildId')
      .where('gatewayIdentifications.id', '=', result.gatewayIdentificationId)
      .executeTakeFirstOrThrow()

    expect(identification.discordGuildId).toBe(discordGuildId)
  })

  it('records every identification, so a rotated bot leaves the older one in history', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const retired = snowflake()
    const current = snowflake()

    await fromSuccess(recordGatewayIdentification)(
      { botDiscordUserId: retired },
      context
    )
    await fromSuccess(recordGatewayIdentification)(
      { botDiscordUserId: current },
      context
    )

    const identifications = await db()
      .selectFrom('gatewayIdentifications')
      .select('botDiscordUserId')
      .where('guildId', '=', guild.id)
      .orderBy('createdAt', 'asc')
      .orderBy('id', 'asc')
      .execute()

    expect(
      identifications.map(({ botDiscordUserId }) => botDiscordUserId)
    ).toEqual([retired, current])
  })

  it('refuses a context that cannot read messages', async () => {
    const guild = await createGuild()

    const result = await recordGatewayIdentification(
      { botDiscordUserId: snowflake() },
      { ...ownerContextFor(guild), canReadMessages: false }
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isContextError(result.errors[0])).toBe(true)
  })
})

describe('recordOwnerBookmarkReaction', () => {
  it('bookmarks the message when the owner reacts with the bookmark emoji', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const result = await fromSuccess(recordOwnerBookmarkReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🔖' },
        reactorDiscordUserId: context.owner.discordUserId,
      },
      context
    )

    expect(result.outcome).toBe('recorded')

    const additions = await db()
      .selectFrom('bookmarkAdditions')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(additions).toHaveLength(1)
    expect(additions[0].source).toBe('reaction')
  })

  it('records nothing when someone other than the owner reacts', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const result = await fromSuccess(recordOwnerBookmarkReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🔖' },
        reactorDiscordUserId: randomUUID(),
      },
      context
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'reactor_is_not_the_owner',
    })

    const additions = await db()
      .selectFrom('bookmarkAdditions')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(additions).toHaveLength(0)
  })

  it('records nothing when the owner reacts with another emoji', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const result = await fromSuccess(recordOwnerBookmarkReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🎉' },
        reactorDiscordUserId: context.owner.discordUserId,
      },
      context
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'emoji_is_not_the_bookmark_reaction',
    })

    const additions = await db()
      .selectFrom('bookmarkAdditions')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(additions).toHaveLength(0)
  })

  it('skips a bookmark on a message this deployment never ingested', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)

    const result = await fromSuccess(recordOwnerBookmarkReaction)(
      {
        discordMessageId: randomUUID(),
        emoji: { name: '🔖' },
        reactorDiscordUserId: context.owner.discordUserId,
      },
      context
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'message_not_ingested',
    })
  })
})

describe('recordOwnerBookmarkReactionRemoval', () => {
  it('removes the bookmark when the owner takes the reaction back', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    await fromSuccess(recordOwnerBookmarkReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🔖' },
        reactorDiscordUserId: context.owner.discordUserId,
      },
      context
    )
    await fromSuccess(recordOwnerBookmarkReactionRemoval)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🔖' },
        reactorDiscordUserId: context.owner.discordUserId,
      },
      context
    )

    const removals = await db()
      .selectFrom('bookmarkRemovals')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(removals).toHaveLength(1)
    expect(removals[0].source).toBe('reaction')
  })

  it('records nothing when someone other than the owner takes a reaction back', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const result = await fromSuccess(recordOwnerBookmarkReactionRemoval)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🔖' },
        reactorDiscordUserId: randomUUID(),
      },
      context
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'reactor_is_not_the_owner',
    })

    const removals = await db()
      .selectFrom('bookmarkRemovals')
      .selectAll()
      .where('messageId', '=', message.id)
      .execute()

    expect(removals).toHaveLength(0)
  })
})

describe('recordOwnerBookmarkReactionClearing', () => {
  it('removes the bookmark when Discord clears the standing bookmark reaction', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    await fromSuccess(recordOwnerBookmarkReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🔖' },
        reactorDiscordUserId: context.owner.discordUserId,
      },
      context
    )
    await fromSuccess(recordMessageReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🔖' },
        reactorDiscordUserId: context.owner.discordUserId,
      },
      context
    )

    await fromSuccess(recordOwnerBookmarkReactionClearing)(
      { discordMessageId: message.discordMessageId },
      context
    )

    const removals = await bookmarkRemovalsOf(message.id)

    expect(removals).toHaveLength(1)
    expect(removals[0].source).toBe('reaction')
  })

  it('removes the bookmark when the clearing names the bookmark emoji itself', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    await fromSuccess(recordMessageReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🔖' },
        reactorDiscordUserId: context.owner.discordUserId,
      },
      context
    )

    await fromSuccess(recordOwnerBookmarkReactionClearing)(
      { discordMessageId: message.discordMessageId, emoji: { name: '🔖' } },
      context
    )

    expect(await bookmarkRemovalsOf(message.id)).toHaveLength(1)
  })

  it('records nothing when the clearing names another emoji', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    await fromSuccess(recordMessageReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🔖' },
        reactorDiscordUserId: context.owner.discordUserId,
      },
      context
    )

    const result = await fromSuccess(recordOwnerBookmarkReactionClearing)(
      { discordMessageId: message.discordMessageId, emoji: { name: '🎉' } },
      context
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'emoji_is_not_the_bookmark_reaction',
    })
    expect(await bookmarkRemovalsOf(message.id)).toHaveLength(0)
  })

  it('records nothing when the bookmark reaction standing is a teammate’s', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    await fromSuccess(recordMessageReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🔖' },
        reactorDiscordUserId: snowflake(),
      },
      context
    )

    const result = await fromSuccess(recordOwnerBookmarkReactionClearing)(
      { discordMessageId: message.discordMessageId },
      context
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'owner_is_not_reacting_with_the_bookmark_emoji',
    })
    expect(await bookmarkRemovalsOf(message.id)).toHaveLength(0)
  })

  it('skips a clearing on a message this deployment never ingested', async () => {
    const guild = await createGuild()

    const result = await fromSuccess(recordOwnerBookmarkReactionClearing)(
      { discordMessageId: snowflake() },
      ownerContextFor(guild)
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'message_not_ingested',
    })
  })

  it('refuses a context that cannot manage bookmarks', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })

    const result = await recordOwnerBookmarkReactionClearing(
      { discordMessageId: message.discordMessageId },
      { ...ownerContextFor(guild), canManageBookmarks: false }
    )

    expect(result.success).toEqual(false)
    expect(isContextError(result.errors[0])).toBe(true)
  })
})

describe('recordMessageReaction', () => {
  it('records the reaction whoever left it and whichever emoji it is', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const teammate = snowflake()

    const result = await fromSuccess(recordMessageReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '👍' },
        reactorDiscordUserId: teammate,
      },
      context
    )

    expect(result).toEqual({ messageId: message.id, outcome: 'recorded' })
    expect(await reactionAdditionsOf(message.id)).toEqual([
      { emoji: '👍', reactorDiscordUserId: teammate },
    ])
  })

  it('keeps a row per reactor and a row per emoji', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const [agreeing, alsoAgreeing] = [snowflake(), snowflake()].sort()

    for (const reaction of [
      { emoji: { name: '👍' }, reactorDiscordUserId: agreeing },
      { emoji: { name: '👍' }, reactorDiscordUserId: alsoAgreeing },
      { emoji: { name: '🎉' }, reactorDiscordUserId: agreeing },
    ]) {
      await fromSuccess(recordMessageReaction)(
        { discordMessageId: message.discordMessageId, ...reaction },
        context
      )
    }

    expect(await reactionAdditionsOf(message.id)).toEqual([
      { emoji: '🎉', reactorDiscordUserId: agreeing },
      { emoji: '👍', reactorDiscordUserId: agreeing },
      { emoji: '👍', reactorDiscordUserId: alsoAgreeing },
    ])
  })

  it('writes the custom emoji as its name and its id together', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const reactor = snowflake()

    await fromSuccess(recordMessageReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { animated: true, id: '1234567890123456789', name: 'party' },
        reactorDiscordUserId: reactor,
      },
      context
    )

    expect(await reactionAdditionsOf(message.id)).toEqual([
      {
        emoji: 'a:party:1234567890123456789',
        reactorDiscordUserId: reactor,
      },
    ])
  })

  it('skips a reaction on a message this deployment never ingested', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)

    const result = await fromSuccess(recordMessageReaction)(
      {
        discordMessageId: snowflake(),
        emoji: { name: '👍' },
        reactorDiscordUserId: snowflake(),
      },
      context
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'message_not_ingested',
    })
  })

  it('refuses a context that cannot read messages', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)

    const result = await recordMessageReaction(
      {
        discordMessageId: snowflake(),
        emoji: { name: '👍' },
        reactorDiscordUserId: snowflake(),
      },
      { ...context, canReadMessages: false }
    )

    expect(result.success).toBe(false)
    expect(isContextError(result.errors[0])).toBe(true)
  })
})

describe('recordMessageReactionRemoval', () => {
  it('records the reaction leaving the message', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const reactor = snowflake()

    await fromSuccess(recordMessageReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '👀' },
        reactorDiscordUserId: reactor,
      },
      context
    )
    const result = await fromSuccess(recordMessageReactionRemoval)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '👀' },
        reactorDiscordUserId: reactor,
      },
      context
    )

    expect(result).toEqual({ messageId: message.id, outcome: 'recorded' })
    expect(await reactionRemovalsOf(message.id)).toEqual([
      { emoji: '👀', reactorDiscordUserId: reactor },
    ])
    expect(await reactionAdditionsOf(message.id)).toHaveLength(1)
  })

  it('skips a removal on a message this deployment never ingested', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)

    const result = await fromSuccess(recordMessageReactionRemoval)(
      {
        discordMessageId: snowflake(),
        emoji: { name: '👀' },
        reactorDiscordUserId: snowflake(),
      },
      context
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'message_not_ingested',
    })
  })
})

describe('recordMessageReactionClearing', () => {
  it('takes back every reaction still standing on the message', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const cheering = snowflake()
    const agreeing = snowflake()

    for (const reaction of [
      { emoji: { name: '🎉' }, reactorDiscordUserId: cheering },
      { emoji: { name: '👍' }, reactorDiscordUserId: agreeing },
    ]) {
      await fromSuccess(recordMessageReaction)(
        { discordMessageId: message.discordMessageId, ...reaction },
        context
      )
    }

    const result = await fromSuccess(recordMessageReactionClearing)(
      { discordMessageId: message.discordMessageId },
      context
    )

    expect(result).toEqual({
      clearedReactionCount: 2,
      messageId: message.id,
      outcome: 'recorded',
    })
    expect(await reactionRemovalsOf(message.id)).toEqual([
      { emoji: '🎉', reactorDiscordUserId: cheering },
      { emoji: '👍', reactorDiscordUserId: agreeing },
    ])
  })

  it('takes back only the named emoji when Discord clears one of them', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const cheering = snowflake()
    const agreeing = snowflake()

    for (const reaction of [
      { emoji: { name: '🎉' }, reactorDiscordUserId: cheering },
      { emoji: { name: '👍' }, reactorDiscordUserId: agreeing },
    ]) {
      await fromSuccess(recordMessageReaction)(
        { discordMessageId: message.discordMessageId, ...reaction },
        context
      )
    }

    const result = await fromSuccess(recordMessageReactionClearing)(
      { discordMessageId: message.discordMessageId, emoji: { name: '👍' } },
      context
    )

    expect(result).toEqual({
      clearedReactionCount: 1,
      messageId: message.id,
      outcome: 'recorded',
    })
    expect(await reactionRemovalsOf(message.id)).toEqual([
      { emoji: '👍', reactorDiscordUserId: agreeing },
    ])
  })

  it('leaves a reaction already taken back out of the clearing', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const fickle = snowflake()

    await fromSuccess(recordMessageReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '👀' },
        reactorDiscordUserId: fickle,
      },
      context
    )
    await fromSuccess(recordMessageReactionRemoval)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '👀' },
        reactorDiscordUserId: fickle,
      },
      context
    )

    const result = await fromSuccess(recordMessageReactionClearing)(
      { discordMessageId: message.discordMessageId },
      context
    )

    expect(result).toEqual({
      clearedReactionCount: 0,
      messageId: message.id,
      outcome: 'recorded',
    })
    expect(await reactionRemovalsOf(message.id)).toHaveLength(1)
  })

  it('clears a reaction left again after the message was cleared once', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: channel.id })
    const persistent = snowflake()

    await fromSuccess(recordMessageReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🚀' },
        reactorDiscordUserId: persistent,
      },
      context
    )
    await fromSuccess(recordMessageReactionClearing)(
      { discordMessageId: message.discordMessageId },
      context
    )
    await fromSuccess(recordMessageReaction)(
      {
        discordMessageId: message.discordMessageId,
        emoji: { name: '🚀' },
        reactorDiscordUserId: persistent,
      },
      context
    )

    const result = await fromSuccess(recordMessageReactionClearing)(
      { discordMessageId: message.discordMessageId },
      context
    )

    expect(result).toEqual({
      clearedReactionCount: 1,
      messageId: message.id,
      outcome: 'recorded',
    })
    expect(await reactionRemovalsOf(message.id)).toHaveLength(2)
  })

  it('skips a clearing on a message this deployment never ingested', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)

    const result = await fromSuccess(recordMessageReactionClearing)(
      { discordMessageId: snowflake() },
      context
    )

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'message_not_ingested',
    })
  })
})

async function backfillTelemetryOf(backfillRunId: string) {
  const [advances, completions, failures, progress, refusals] =
    await Promise.all([
      db()
        .selectFrom('backfillRunAdvances')
        .selectAll()
        .where('backfillRunId', '=', backfillRunId)
        .orderBy('createdAt', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      db()
        .selectFrom('backfillRunCompletions')
        .selectAll()
        .where('backfillRunId', '=', backfillRunId)
        .execute(),
      db()
        .selectFrom('backfillRunFailures')
        .selectAll()
        .where('backfillRunId', '=', backfillRunId)
        .execute(),
      db()
        .selectFrom('backfillRunProgress')
        .selectAll()
        .where('backfillRunId', '=', backfillRunId)
        .orderBy('createdAt', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      db()
        .selectFrom('backfillRunRefusals')
        .selectAll()
        .where('backfillRunId', '=', backfillRunId)
        .execute(),
    ])

  return { advances, completions, failures, progress, refusals }
}

describe('runChannelBackfill', () => {
  it('stores fetched history and closes the run with a single completion', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const history = fakeChannelHistory([
      [
        backfilledMessage({ discordCreatedAt: '2026-07-30T09:00:00.000Z' }),
        backfilledMessage({ discordCreatedAt: '2026-07-30T09:01:00.000Z' }),
      ],
    ])

    const result = await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      context
    )

    expect(result.outcome).toBe('completed')
    expect(result.fetchedMessageCount).toBe(2)
    expect(result.storedMessageCount).toBe(2)

    const stored = await db()
      .selectFrom('messages')
      .selectAll()
      .where('channelId', '=', channel.id)
      .execute()

    expect(stored).toHaveLength(2)

    const telemetry = await backfillTelemetryOf(result.backfillRunId)

    expect(telemetry.completions).toHaveLength(1)
    expect(telemetry.failures).toHaveLength(0)
    expect(telemetry.progress).toHaveLength(1)
    expect(telemetry.progress[0].fetchedMessageCount).toBe(2)
    expect(telemetry.progress[0].storedMessageCount).toBe(2)
    expect(telemetry.completions[0].fetchedMessageCount).toBe(2)
    expect(telemetry.completions[0].storedMessageCount).toBe(2)
  })

  it('stores the whole locator of the message a backfilled reply answers', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const repliedTo = {
      discordChannelId: snowflake(),
      discordGuildId: guild.discordGuildId,
      discordMessageId: snowflake(),
    }
    const answer = backfilledMessage({ repliedTo })
    const aside = backfilledMessage()
    const history = fakeChannelHistory([[answer, aside]])

    await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      context
    )

    expect(await replyReferencesOf(answer.discordMessageId)).toEqual([
      {
        repliedToDiscordChannelId: repliedTo.discordChannelId,
        repliedToDiscordGuildId: repliedTo.discordGuildId,
        repliedToDiscordMessageId: repliedTo.discordMessageId,
      },
    ])
    expect(await replyReferencesOf(aside.discordMessageId)).toHaveLength(0)
  })

  it('stores a message whose reactors Discord would not list, and records them as unread', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const cheered = snowflake()
    const listed = backfilledMessage({
      reactions: [
        {
          emoji: { animated: false, name: '🎉' },
          reactorDiscordUserIds: [cheered],
        },
      ],
    })
    const unread = backfilledMessage({ reactions: undefined })
    const history = fakeChannelHistory([[listed, unread]])

    const result = await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      context
    )

    expect(result.outcome).toBe('completed')
    expect(result.storedMessageCount).toBe(2)

    const stored = await db()
      .selectFrom('messages')
      .select(['discordMessageId', 'id'])
      .where('channelId', '=', channel.id)
      .execute()

    expect(
      stored.map(({ discordMessageId }) => discordMessageId).sort()
    ).toEqual([listed.discordMessageId, unread.discordMessageId].sort())

    const unreadReactions = await db()
      .selectFrom('backfillRunUnreadReactions')
      .innerJoin(
        'messages',
        'messages.id',
        'backfillRunUnreadReactions.messageId'
      )
      .select('messages.discordMessageId')
      .where(
        'backfillRunUnreadReactions.backfillRunId',
        '=',
        result.backfillRunId
      )
      .execute()

    expect(unreadReactions).toEqual([
      { discordMessageId: unread.discordMessageId },
    ])

    const reactions = await db()
      .selectFrom('messageReactionAdditions')
      .innerJoin(
        'messages',
        'messages.id',
        'messageReactionAdditions.messageId'
      )
      .select(['messages.discordMessageId', 'messageReactionAdditions.emoji'])
      .where('messages.channelId', '=', channel.id)
      .execute()

    expect(reactions).toEqual([
      { discordMessageId: listed.discordMessageId, emoji: '🎉' },
    ])
  })

  it('records the mentions Discord stamped on the history it walked', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const pinged = snowflake()
    const pinging = backfilledMessage({ mentionedDiscordUserIds: [pinged] })
    const silent = backfilledMessage({ mentionedDiscordUserIds: [] })
    const history = fakeChannelHistory([[pinging, silent]])

    await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      context
    )

    const mentioned = await db()
      .selectFrom('messages')
      .innerJoin(
        'messageRevisions',
        'messageRevisions.messageId',
        'messages.id'
      )
      .innerJoin(
        'messageRevisionUserMentions',
        'messageRevisionUserMentions.messageRevisionId',
        'messageRevisions.id'
      )
      .select([
        'messages.discordMessageId',
        'messageRevisionUserMentions.mentionedDiscordUserId',
      ])
      .where('messages.channelId', '=', channel.id)
      .execute()

    expect(mentioned).toEqual([
      {
        discordMessageId: pinging.discordMessageId,
        mentionedDiscordUserId: pinged,
      },
    ])
    expect(
      mentioned.filter(
        ({ discordMessageId }) => discordMessageId === silent.discordMessageId
      )
    ).toHaveLength(0)
  })

  it('records the embeds and attachments the history it walked carried', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const alert = backfilledMessage({
      attachments: [
        {
          filename: 'timeline.csv',
          size: 733,
          url: 'https://cdn.example.test/timeline.csv',
        },
      ],
      content: '',
      embeds: [
        {
          description: 'The queue drained on its own',
          title: 'Backlog cleared',
        },
      ],
    })
    const history = fakeChannelHistory([[alert]])

    await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      context
    )

    const stored = await db()
      .selectFrom('messages')
      .innerJoin(
        'messageRevisions',
        'messageRevisions.messageId',
        'messages.id'
      )
      .select('messageRevisions.id')
      .where('messages.discordMessageId', '=', alert.discordMessageId)
      .executeTakeFirstOrThrow()

    expect(await embedsOf(stored.id)).toEqual([
      { content: 'Backlog cleared\nThe queue drained on its own', position: 0 },
    ])
    expect(await attachmentsOf(stored.id)).toEqual([
      {
        filename: 'timeline.csv',
        position: 0,
        size: 733,
        url: 'https://cdn.example.test/timeline.csv',
      },
    ])
  })

  it('records the reactions the history it walked already carried', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const [agreeing, alsoAgreeing] = [snowflake(), snowflake()].sort()
    const cheering = snowflake()
    const reactedTo = backfilledMessage({
      reactions: [
        {
          emoji: { animated: false, name: '👍' },
          reactorDiscordUserIds: [agreeing, alsoAgreeing],
        },
        {
          emoji: { animated: true, id: '1234567890123456789', name: 'party' },
          reactorDiscordUserIds: [cheering],
        },
      ],
    })
    const history = fakeChannelHistory([[reactedTo, backfilledMessage()]])

    await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      context
    )

    const stored = await db()
      .selectFrom('messages')
      .select('id')
      .where('discordMessageId', '=', reactedTo.discordMessageId)
      .executeTakeFirstOrThrow()

    expect(await reactionAdditionsOf(stored.id)).toEqual([
      { emoji: 'a:party:1234567890123456789', reactorDiscordUserId: cheering },
      { emoji: '👍', reactorDiscordUserId: agreeing },
      { emoji: '👍', reactorDiscordUserId: alsoAgreeing },
    ])
  })

  it('bookmarks the history the owner had already marked with the bookmark emoji', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const captured = backfilledMessage({
      reactions: [
        {
          emoji: { animated: false, name: '🔖' },
          reactorDiscordUserIds: [snowflake(), context.owner.discordUserId],
        },
      ],
    })
    const history = fakeChannelHistory([[captured, backfilledMessage()]])

    await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      context
    )

    const stored = await db()
      .selectFrom('messages')
      .select('id')
      .where('discordMessageId', '=', captured.discordMessageId)
      .executeTakeFirstOrThrow()
    const additions = await bookmarkAdditionsOf(stored.id)

    expect(additions).toHaveLength(1)
    expect(additions[0].source).toBe('reaction')
  })

  it('bookmarks nothing when only a teammate carried the bookmark emoji', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const teammates = backfilledMessage({
      reactions: [
        {
          emoji: { animated: false, name: '🔖' },
          reactorDiscordUserIds: [snowflake()],
        },
        {
          emoji: { animated: false, name: '👍' },
          reactorDiscordUserIds: [context.owner.discordUserId],
        },
      ],
    })
    const history = fakeChannelHistory([[teammates]])

    await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      context
    )

    const stored = await db()
      .selectFrom('messages')
      .select('id')
      .where('discordMessageId', '=', teammates.discordMessageId)
      .executeTakeFirstOrThrow()

    expect(await bookmarkAdditionsOf(stored.id)).toHaveLength(0)
  })

  it('refuses a context that cannot manage bookmarks', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const history = fakeChannelHistory([[]])

    const result = await runChannelBackfill(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      { ...ownerContextFor(guild), canManageBookmarks: false }
    )

    expect(result.success).toEqual(false)
    expect(isContextError(result.errors[0])).toBe(true)
  })

  it('leaves the reactions of a message it had already ingested alone', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const alreadyStored = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2026-07-30T08:00:00.000Z',
    })
    const history = fakeChannelHistory([
      [
        backfilledMessage({
          discordMessageId: alreadyStored.discordMessageId,
          reactions: [
            {
              emoji: { animated: false, name: '👍' },
              reactorDiscordUserIds: [snowflake()],
            },
          ],
        }),
      ],
    ])

    await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      context
    )

    expect(await reactionAdditionsOf(alreadyStored.id)).toHaveLength(0)
  })

  it('asks Discord for history after the newest message stored since a backfill finished', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const newest = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2026-07-30T08:00:00.000Z',
      recordedAt: '2020-01-01T00:00:00.000Z',
    })
    const history = fakeChannelHistory([[]])

    await recordCompletedBackfillRunFor(channel.id, '2020-01-01T00:00:00.001Z')

    await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      ownerContextFor(guild)
    )

    expect(history.requests[0]).toEqual({
      afterDiscordMessageId: newest.discordMessageId,
      discordChannelId: channel.discordChannelId,
      limit: 100,
    })
  })

  it('starts from the beginning of the channel when nothing is stored yet', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const history = fakeChannelHistory([[]])

    const result = await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      ownerContextFor(guild)
    )

    expect(history.requests[0].afterDiscordMessageId).toBe('0')

    const telemetry = await backfillTelemetryOf(result.backfillRunId)

    expect(telemetry.progress).toHaveLength(0)
    expect(telemetry.completions).toHaveLength(1)
    expect(telemetry.completions[0].fetchedMessageCount).toBe(0)
  })

  it('counts a message it had already ingested as fetched but not stored', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const alreadyStored = await createMessage({
      channelId: channel.id,
      discordCreatedAt: '2026-07-30T08:00:00.000Z',
    })
    const history = fakeChannelHistory([
      [
        backfilledMessage({ discordMessageId: alreadyStored.discordMessageId }),
        backfilledMessage(),
      ],
    ])

    const result = await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      context
    )

    expect(result.fetchedMessageCount).toBe(2)
    expect(result.storedMessageCount).toBe(1)
  })

  it('records exactly one failure and lets the error reach the scheduler', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const fetchChannelHistory: FetchChannelHistory = async () => {
      throw new Error('Discord answered 500')
    }

    const result = await runChannelBackfill(
      { channelId: channel.id, fetchChannelHistory },
      ownerContextFor(guild)
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(result.errors[0].message).toBe('Discord answered 500')

    const run = await db()
      .selectFrom('backfillRuns')
      .select('id')
      .where('channelId', '=', channel.id)
      .executeTakeFirstOrThrow()

    const telemetry = await backfillTelemetryOf(run.id)

    expect(telemetry.failures).toHaveLength(1)
    expect(telemetry.failures[0].errorMessage).toBe('Discord answered 500')
    expect(telemetry.completions).toHaveLength(0)
    expect(telemetry.refusals).toHaveLength(0)
  })

  it('records a refusal beside the failure and leaves the scheduler nothing to retry', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })

    const result = await fromSuccess(runChannelBackfill)(
      { channelId: channel.id, fetchChannelHistory: refuseTheHistory },
      ownerContextFor(guild)
    )

    const telemetry = await backfillTelemetryOf(result.backfillRunId)

    expect(result.outcome).toBe('refused')
    expect(telemetry.failures).toHaveLength(1)
    expect(telemetry.failures[0].errorMessage).toBe('Missing Access')
    expect(telemetry.refusals).toHaveLength(1)
    expect(telemetry.completions).toHaveLength(0)
  })

  it('records a failure, not a completion, when it stops at the page limit', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const history = fakeChannelHistory([fullPage(), fullPage(), fullPage()])

    const result = await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
        pageLimit: 2,
      },
      ownerContextFor(guild)
    )

    const telemetry = await backfillTelemetryOf(result.backfillRunId)

    expect(history.requests).toHaveLength(2)
    expect(result.outcome).toBe('stopped_at_the_page_limit')
    expect(telemetry.completions).toHaveLength(0)
    expect(telemetry.failures).toHaveLength(1)
    expect(telemetry.failures[0].errorMessage).toBe(
      'Stopped at the page limit before reaching the newest messages'
    )
  })

  it('completes when Discord runs out of history on the last page the limit allows', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const history = fakeChannelHistory([fullPage(), [backfilledMessage()]])

    const result = await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
        pageLimit: 2,
      },
      ownerContextFor(guild)
    )

    const telemetry = await backfillTelemetryOf(result.backfillRunId)

    expect(history.requests).toHaveLength(2)
    expect(result.outcome).toBe('completed')
    expect(telemetry.completions).toHaveLength(1)
    expect(telemetry.failures).toHaveLength(0)
  })

  it('refuses a channel this deployment has not ingested', async () => {
    const guild = await createGuild()
    const channel = await createChannel()
    const history = fakeChannelHistory([[]])

    const result = await runChannelBackfill(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      ownerContextFor(guild)
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isInputError(result.errors[0])).toBe(true)
    expect(result.errors[0].message).toBe(
      'No channel with that id has been ingested. List the channels to pick one.'
    )

    const runs = await db()
      .selectFrom('backfillRuns')
      .selectAll()
      .where('channelId', '=', channel.id)
      .execute()

    expect(runs).toHaveLength(0)
  })

  it('walks page after page until Discord runs out of history', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const firstPage = Array.from({ length: 100 }).map((_message, index) =>
      backfilledMessage({
        discordCreatedAt: new Date(
          Date.parse('2026-07-30T09:00:00.000Z') + index * 1000
        ).toISOString(),
      })
    )
    const lastMessage = backfilledMessage()
    const history = fakeChannelHistory([firstPage, [lastMessage]])

    const result = await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: history.fetchChannelHistory,
      },
      ownerContextFor(guild)
    )

    expect(history.requests).toHaveLength(2)
    expect(history.requests[1].afterDiscordMessageId).toBe(
      firstPage[99].discordMessageId
    )
    expect(result.fetchedMessageCount).toBe(101)

    const telemetry = await backfillTelemetryOf(result.backfillRunId)

    expect(
      telemetry.progress
        .map((row) => row.fetchedMessageCount)
        .sort((one, other) => one - other)
    ).toEqual([100, 101])
    expect(
      telemetry.advances.map((row) => row.reachedDiscordMessageId)
    ).toEqual([firstPage[99].discordMessageId, lastMessage.discordMessageId])
    expect(telemetry.completions).toHaveLength(1)
  })
})

function recordBackfillRunFor(channelId: string, createdAt: string) {
  return db()
    .insertInto('backfillRuns')
    .values({ channelId, createdAt, id: newId() })
    .execute()
}

async function recordCompletedBackfillRunFor(
  channelId: string,
  createdAt: string
) {
  const run = await db()
    .insertInto('backfillRuns')
    .values({ channelId, createdAt, id: newId() })
    .returning('id')
    .executeTakeFirstOrThrow()

  await db()
    .insertInto('backfillRunCompletions')
    .values({
      backfillRunId: run.id,
      fetchedMessageCount: 0,
      id: newId(),
      storedMessageCount: 0,
    })
    .execute()
}

function recordArchiveEventFor(
  channelId: string,
  event: 'channelArchivings' | 'channelUnarchivings',
  createdAt: string
) {
  return db()
    .insertInto(event)
    .values({ channelId, createdAt, id: newId() })
    .execute()
}

async function anInstantAfterArchiving(channel: { id: string }) {
  const archiving = await db()
    .selectFrom('channelArchivings')
    .select('createdAt')
    .where('channelId', '=', channel.id)
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirstOrThrow()

  return new Date(Date.parse(archiving.createdAt) + 1).toISOString()
}

describe('listBackfillableChannels', () => {
  it('leaves out the channels the bot can no longer see', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const visible = await createChannel({ guildId: guild.id })
    const removed = await createChannel({ guildId: guild.id })

    await fromSuccess(recordChannelRemoval)(
      { discordChannelId: removed.discordChannelId },
      context
    )

    const channels = await fromSuccess(listBackfillableChannels)({}, context)

    expect(channels.map((channel) => channel.id)).toEqual([visible.id])
  })

  it('keeps sweeping a thread no archiving was ever recorded for', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await recordBackfillRunFor(thread.id, new Date().toISOString())

    const channels = await fromSuccess(listBackfillableChannels)({}, context)

    expect(channels.map((channel) => channel.id)).toEqual([thread.id])
  })

  it('sweeps a freshly archived thread once more and then leaves it out', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )

    const owedTheFinalSweep = await fromSuccess(listBackfillableChannels)(
      {},
      context
    )

    expect(owedTheFinalSweep.map((channel) => channel.id)).toEqual([thread.id])

    await recordCompletedBackfillRunFor(
      thread.id,
      await anInstantAfterArchiving(thread)
    )

    const afterTheFinalSweep = await fromSuccess(listBackfillableChannels)(
      {},
      context
    )

    expect(afterTheFinalSweep.map((channel) => channel.id)).toEqual([])
  })

  it('still owes the final sweep when the only backfill ran before the archiving', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await recordCompletedBackfillRunFor(thread.id, '2020-01-01T00:00:00.000Z')
    await fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )

    const channels = await fromSuccess(listBackfillableChannels)({}, context)

    expect(channels.map((channel) => channel.id)).toEqual([thread.id])
  })

  it('sweeps a revived thread again even though its final sweep already ran', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )
    await recordCompletedBackfillRunFor(
      thread.id,
      await anInstantAfterArchiving(thread)
    )
    await fromSuccess(recordChannelUnarchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )

    const channels = await fromSuccess(listBackfillableChannels)({}, context)

    expect(channels.map((channel) => channel.id)).toEqual([thread.id])
  })

  it('owes a re-archived thread a final sweep even though one ran after its earlier archiving', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await recordArchiveEventFor(
      thread.id,
      'channelArchivings',
      '2099-04-01T00:00:00.000Z'
    )
    await recordCompletedBackfillRunFor(thread.id, '2099-04-01T00:01:00.000Z')
    await recordArchiveEventFor(
      thread.id,
      'channelUnarchivings',
      '2099-04-01T00:02:00.000Z'
    )
    await recordArchiveEventFor(
      thread.id,
      'channelArchivings',
      '2099-04-01T00:03:00.000Z'
    )

    const channels = await fromSuccess(listBackfillableChannels)({}, context)

    expect(channels.map((channel) => channel.id)).toEqual([thread.id])
  })

  it('leaves out an archived thread the bot can no longer see either', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )
    await fromSuccess(recordChannelRemoval)(
      { discordChannelId: thread.discordChannelId },
      context
    )

    const channels = await fromSuccess(listBackfillableChannels)({}, context)

    expect(channels.map((channel) => channel.id)).toEqual([])
  })

  it('reads the archive event recorded last when an archiving and an unarchiving share an instant', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const archivedLast = await createChannel({ guildId: guild.id, isThread: 1 })
    const unarchivedLast = await createChannel({
      guildId: guild.id,
      isThread: 1,
    })
    const sameInstant = '2099-03-01T00:00:00.000Z'

    await archiveAndUnarchiveAtOnce(archivedLast.id, 'archiving', sameInstant)
    await archiveAndUnarchiveAtOnce(
      unarchivedLast.id,
      'unarchiving',
      sameInstant
    )
    await recordCompletedBackfillRunFor(
      archivedLast.id,
      '2099-03-01T00:00:01.000Z'
    )
    await recordCompletedBackfillRunFor(
      unarchivedLast.id,
      '2099-03-01T00:00:01.000Z'
    )

    const channels = await fromSuccess(listBackfillableChannels)({}, context)

    expect(channels.map((channel) => channel.id)).toEqual([unarchivedLast.id])
  })
})

type SweptChannel = { discordChannelId: string; id: string }

type OwnerContext = ReturnType<typeof ownerContextFor>

function lastMessageIn(
  channel: SweptChannel,
  lastDiscordMessageId: string | null = null
) {
  return { discordChannelId: channel.discordChannelId, lastDiscordMessageId }
}

async function sweep(
  context: OwnerContext,
  lastMessageIds: ChannelLastMessageId[]
) {
  return await fromSuccess(runBackfillSweep)(
    { fetchLastMessageIds: async () => lastMessageIds },
    context
  )
}

async function backfill(
  channel: SweptChannel,
  context: OwnerContext,
  history: BackfilledMessage[] = []
) {
  return await fromSuccess(runChannelBackfill)(
    {
      channelId: channel.id,
      fetchChannelHistory: fakeChannelHistory([history]).fetchChannelHistory,
    },
    context
  )
}

async function createCaughtUpChannel(
  guild: { id: string },
  context: OwnerContext
) {
  const channel = await createChannel({ guildId: guild.id })
  const message = await createMessage({ channelId: channel.id })

  await backfill(channel, context)

  return {
    ...channel,
    lastMessage: lastMessageIn(channel, message.discordMessageId),
  }
}

function theSnowflakeAfter(discordMessageId: string) {
  return (BigInt(discordMessageId) + 1n).toString()
}

async function sweepTelemetryOf(backfillSweepId: string) {
  const [completions, failures, queuedChannels] = await Promise.all([
    db()
      .selectFrom('backfillSweepCompletions')
      .selectAll()
      .where('backfillSweepId', '=', backfillSweepId)
      .execute(),
    db()
      .selectFrom('backfillSweepFailures')
      .selectAll()
      .where('backfillSweepId', '=', backfillSweepId)
      .execute(),
    db()
      .selectFrom('backfillSweepQueuedChannels')
      .select('channelId')
      .where('backfillSweepId', '=', backfillSweepId)
      .execute(),
  ])

  return { completions, failures, queuedChannels }
}

async function countEveryRow() {
  const { rows: tables } = await sql<{ name: string }>`
    select name from sqlite_master where type = 'table'
  `.execute(db())
  let total = 0

  for (const { name } of tables) {
    const { rows } = await sql<{ count: number }>`
      select count(*) as count from ${sql.table(name)}
    `.execute(db())

    total += rows[0].count
  }

  return total
}

async function connectGateway(context: OwnerContext) {
  await atADistinctInstant(() =>
    fromSuccess(recordGatewayConnection)({}, context)
  )
}

async function dropGateway(context: OwnerContext) {
  const { outcome } = await atADistinctInstant(() =>
    fromSuccess(recordGatewayDisconnection)({}, context)
  )

  expect(outcome).toBe('recorded')
}

async function hearLive(
  channel: SweptChannel,
  message: BackfilledMessage,
  context: OwnerContext,
  { isThread = false }: { isThread?: boolean } = {}
) {
  await atADistinctInstant(() =>
    fromSuccess(recordIncomingMessage)(
      {
        ...message,
        channel: {
          discordChannelId: channel.discordChannelId,
          isThread,
          name: 'general',
        },
      },
      context
    )
  )
}

async function storeLiveAsAnEarlierVersionDid(
  thread: SweptChannel,
  { discordCreatedAt, discordMessageId }: BackfilledMessage
) {
  await atADistinctInstant(() =>
    createMessage({ channelId: thread.id, discordCreatedAt, discordMessageId })
  )
}

function storedMessageIdsOf(channel: SweptChannel) {
  return db()
    .selectFrom('messages')
    .select('discordMessageId')
    .where('channelId', '=', channel.id)
    .orderBy('discordCreatedAt', 'asc')
    .execute()
    .then((rows) => rows.map(({ discordMessageId }) => discordMessageId))
}

function idsOf(messages: BackfilledMessage[]) {
  return messages.map(({ discordMessageId }) => discordMessageId)
}

async function sweepAndBackfill(
  channel: SweptChannel,
  context: OwnerContext,
  {
    fetchChannelHistory,
    messages,
  }: Pick<
    ReturnType<typeof discordHolding>,
    'fetchChannelHistory' | 'messages'
  >,
  { pageLimit }: { pageLimit?: number } = {}
) {
  const { channelIds } = await atADistinctInstant(() =>
    sweep(context, [lastMessageIn(channel, messages.at(-1)?.discordMessageId)])
  )

  for (const channelId of channelIds) {
    await atADistinctInstant(() =>
      runChannelBackfill({ channelId, fetchChannelHistory, pageLimit }, context)
    )
  }

  return channelIds
}

async function archive(thread: SweptChannel, context: OwnerContext) {
  await atADistinctInstant(() =>
    fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      context
    )
  )
}

async function reconnectWithoutActiveThreads(context: OwnerContext) {
  await connectGateway(context)
  await atADistinctInstant(() =>
    fromSuccess(reconcileThreadArchivings)(
      { activeThreadDiscordChannelIds: [] },
      context
    )
  )
}

async function sweepTheArchived(
  thread: SweptChannel,
  context: OwnerContext,
  { fetchChannelHistory }: ReturnType<typeof discordHolding>
) {
  const { channelIds } = await atADistinctInstant(() => sweep(context, []))

  if (channelIds.includes(thread.id)) {
    await atADistinctInstant(() =>
      runChannelBackfill({ channelId: thread.id, fetchChannelHistory }, context)
    )
  }

  return channelIds
}

async function answerBackfills(
  channel: SweptChannel,
  context: OwnerContext,
  answers: FetchChannelHistory[]
) {
  for (const fetchChannelHistory of answers) {
    await atADistinctInstant(() =>
      runChannelBackfill(
        { channelId: channel.id, fetchChannelHistory },
        context
      )
    )
  }
}

async function createThreadArchivedBefore(answers: FetchChannelHistory[]) {
  const guild = await createGuild()
  const context = ownerContextFor(guild)
  const thread = await createChannel({ guildId: guild.id, isThread: 1 })

  await archive(thread, context)
  await answerBackfills(thread, context, answers)

  return { context, guild, thread }
}

async function recordSweepCompletion({
  createdAt = new Date().toISOString(),
  queuedChannelCount,
}: {
  createdAt?: string
  queuedChannelCount: number
}) {
  const sweep = await db()
    .insertInto('backfillSweeps')
    .values({ createdAt, id: newId() })
    .returning('id')
    .executeTakeFirstOrThrow()

  await db()
    .insertInto('backfillSweepCompletions')
    .values({
      backfillSweepId: sweep.id,
      checkedChannelCount: 1,
      createdAt,
      id: newId(),
      queuedChannelCount,
    })
    .execute()
}

function askedAfter({ requests }: ReturnType<typeof discordHolding>) {
  return requests.map(({ afterDiscordMessageId }) => afterDiscordMessageId)
}

async function createChannelCaughtUpWith(
  messages: BackfilledMessage[],
  { isThread = 0 }: { isThread?: number } = {}
) {
  const guild = await createGuild()
  const context = ownerContextFor(guild)
  const channel = await createChannel({ guildId: guild.id, isThread })
  const discord = discordHolding(messages)

  await sweepAndBackfill(channel, context, discord)

  discord.requests.length = 0

  return { channel, context, discord, guild }
}

describe('listRefusedArchivedThreads', () => {
  const complete: FetchChannelHistory = async () => []

  it.each([
    { answers: [refuseTheHistory], runs: 'was refused' },
    {
      answers: [complete, refuseTheHistory],
      runs: 'completed and then was refused in a run already waiting',
    },
  ])(
    'names an archived thread whose final backfill $runs',
    async ({ answers }) => {
      const { context, thread } = await createThreadArchivedBefore(answers)

      expect(
        await fromSuccess(listRefusedArchivedThreads)({}, context)
      ).toEqual([{ id: thread.id }])
    }
  )

  it.each([
    { answers: [complete], runs: 'completed' },
    { answers: [failToAnswer], runs: 'failed' },
    {
      answers: [refuseTheHistory, failToAnswer],
      runs: 'was refused and then failed in a run already waiting',
    },
    {
      answers: [refuseTheHistory, complete],
      runs: 'was refused and then completed in a run already waiting',
    },
    { answers: [], runs: 'is still to come' },
  ])(
    'leaves out an archived thread whose final backfill $runs',
    async ({ answers }) => {
      const { context } = await createThreadArchivedBefore(answers)

      expect(
        await fromSuccess(listRefusedArchivedThreads)({}, context)
      ).toEqual([])
    }
  )

  it('leaves out what the sweep still visits, what is already removed and what another server holds', async () => {
    const { context, guild, thread } = await createThreadArchivedBefore([
      refuseTheHistory,
    ])
    const active = await createChannel({ guildId: guild.id })
    const revived = await createChannel({ guildId: guild.id, isThread: 1 })
    const refusedBeforeArchiving = await createChannel({
      guildId: guild.id,
      isThread: 1,
    })

    await answerBackfills(active, context, [refuseTheHistory])
    await answerBackfills(refusedBeforeArchiving, context, [refuseTheHistory])
    await archive(refusedBeforeArchiving, context)
    await archive(revived, context)
    await answerBackfills(revived, context, [refuseTheHistory])
    await atADistinctInstant(() =>
      fromSuccess(recordChannelUnarchiving)(
        { discordChannelId: revived.discordChannelId },
        context
      )
    )
    await createThreadArchivedBefore([refuseTheHistory])

    expect(await fromSuccess(listRefusedArchivedThreads)({}, context)).toEqual([
      { id: thread.id },
    ])

    await fromSuccess(recordChannelRemoval)(
      { discordChannelId: thread.discordChannelId },
      context
    )

    expect(await fromSuccess(listRefusedArchivedThreads)({}, context)).toEqual(
      []
    )
  })
})

describe('runBackfillSweep', () => {
  beforeEach(async () => {
    await connectGateway(ownerContextFor(await createGuild()))
  })

  it('brings back the whole history of a channel that heard a live message before its first backfill', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const messages = consecutiveMessages(3)

    await hearLive(channel, messages[2], context)
    await sweepAndBackfill(channel, context, discordHolding(messages))

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(messages))
  })

  it('brings back what a drop hid even when a live message landed before the sweep', async () => {
    const [before, missed, live] = consecutiveMessages(3)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await dropGateway(context)
    discord.messages.push(missed, live)
    await connectGateway(context)
    await hearLive(channel, live, context)
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(
      idsOf([before, missed, live])
    )
    expect(askedAfter(discord)).toEqual([before.discordMessageId])
  })

  it('brings back the rest of a history whose backfill failed partway before a live message landed', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const messages = consecutiveMessages(backfillPageSize + 2)
    const discord = discordHolding(messages.slice(0, -1))

    await sweepAndBackfill(channel, context, {
      ...discord,
      fetchChannelHistory: async (request) => {
        if (discord.requests.length === 1) {
          throw new Error('Discord answered 500')
        }

        return await discord.fetchChannelHistory(request)
      },
    })

    expect(await storedMessageIdsOf(channel)).toHaveLength(backfillPageSize)

    await hearLive(channel, messages[backfillPageSize + 1], context)
    await dropGateway(context)
    await connectGateway(context)
    await sweepAndBackfill(channel, context, discordHolding(messages))

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(messages))
  })

  it('brings back what the first of two drops hid when no sweep ran between them', async () => {
    const [before, missed, live, missedLater, liveLater] =
      consecutiveMessages(5)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await dropGateway(context)
    await connectGateway(context)
    await hearLive(channel, live, context)
    await dropGateway(context)
    await connectGateway(context)
    await hearLive(channel, liveLater, context)
    discord.messages.push(missed, live, missedLater, liveLater)
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it('brings back a gap whose sweep queued the channel but whose backfill never started', async () => {
    const [before, missed, live, liveLater] = consecutiveMessages(4)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await dropGateway(context)
    await connectGateway(context)
    await hearLive(channel, live, context)

    const { channelIds } = await atADistinctInstant(() =>
      sweep(context, [lastMessageIn(channel, live.discordMessageId)])
    )

    expect(channelIds).toEqual([channel.id])

    await hearLive(channel, liveLater, context)
    await connectGateway(context)
    discord.messages.push(missed, live, liveLater)
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it('takes no word from a sweep that never recorded which channels it queued', async () => {
    const [before, missed, live, liveLater] = consecutiveMessages(4)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await dropGateway(context)
    await connectGateway(context)
    await hearLive(channel, live, context)
    await atADistinctInstant(() =>
      recordSweepCompletion({ queuedChannelCount: 1 })
    )
    await hearLive(channel, liveLater, context)
    await connectGateway(context)
    discord.messages.push(missed, live, liveLater)
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it('brings back what was missed when the link was already down as the last sweep ran', async () => {
    const [before, missed, live] = consecutiveMessages(3)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await dropGateway(context)

    expect(await sweepAndBackfill(channel, context, discord)).toEqual([])

    discord.messages.push(missed, live)
    await hearLive(channel, live, context)
    await connectGateway(context)
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it('brings back what a revived thread missed while an earlier version was leaving it out', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })
    const [before, missed, live] = consecutiveMessages(3)
    const discord = discordHolding([before])

    await atADistinctInstant(() =>
      fromSuccess(recordChannelArchiving)(
        { discordChannelId: thread.discordChannelId },
        context
      )
    )

    expect(await sweepAndBackfill(thread, context, discord)).toEqual([
      thread.id,
    ])

    await dropGateway(context)
    discord.messages.push(missed, live)
    await connectGateway(context)
    await storeLiveAsAnEarlierVersionDid(thread, live)

    expect(await sweepAndBackfill(thread, context, discord)).toEqual([])

    await dropGateway(context)
    await connectGateway(context)
    await atADistinctInstant(() =>
      fromSuccess(recordChannelUnarchiving)(
        { discordChannelId: thread.discordChannelId },
        context
      )
    )
    await sweepAndBackfill(thread, context, discord)

    expect(await storedMessageIdsOf(thread)).toEqual(idsOf(discord.messages))
  })

  it('works through a history longer than one backfill may read while live messages keep arriving', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const messages = consecutiveMessages(backfillPageSize * 2 + 20)
    const live = messages.slice(-2)
    const discord = discordHolding(messages.slice(0, -2))

    for (const message of live) {
      await sweepAndBackfill(channel, context, discord, { pageLimit: 1 })
      discord.messages.push(message)
      await hearLive(channel, message, context)
      await dropGateway(context)
      await connectGateway(context)
    }

    await sweepAndBackfill(channel, context, discord, { pageLimit: 1 })

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(messages))
    expect(askedAfter(discord)).toEqual([
      '0',
      messages[backfillPageSize - 1].discordMessageId,
      messages[backfillPageSize * 2 - 1].discordMessageId,
    ])
    expect(await sweepAndBackfill(channel, context, discord)).toEqual([])
  })

  it('works through a gap longer than one backfill may read without starting it over', async () => {
    const [before, ...gap] = consecutiveMessages(backfillPageSize + 20)
    const live = gap[gap.length - 1]
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await dropGateway(context)
    discord.messages.push(...gap)
    await connectGateway(context)
    await hearLive(channel, live, context)
    await sweepAndBackfill(channel, context, discord, { pageLimit: 1 })
    await dropGateway(context)
    await connectGateway(context)
    await sweepAndBackfill(channel, context, discord, { pageLimit: 1 })

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
    expect(askedAfter(discord)).toEqual([
      before.discordMessageId,
      gap[backfillPageSize - 1].discordMessageId,
    ])
  })

  it('starts over once for a channel whose only backfills never recorded how far they reached', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const messages = consecutiveMessages(3)
    const [, , live] = messages
    const discord = discordHolding(messages)

    await atADistinctInstant(async () => {
      const { id } = await db()
        .insertInto('backfillRuns')
        .values({ channelId: channel.id, id: newId() })
        .returning('id')
        .executeTakeFirstOrThrow()

      await db()
        .insertInto('backfillRunProgress')
        .values({
          backfillRunId: id,
          fetchedMessageCount: 1,
          id: newId(),
          storedMessageCount: 1,
        })
        .execute()
      await db()
        .insertInto('backfillRunFailures')
        .values({
          backfillRunId: id,
          errorMessage: 'Discord answered 500',
          id: newId(),
        })
        .execute()
    })
    await hearLive(channel, live, context)
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(messages))
    expect(askedAfter(discord)).toEqual(['0'])
    expect(await sweepAndBackfill(channel, context, discord)).toEqual([])
  })

  it('trusts a finished backfill that never recorded how far it reached', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const [before, missed, live] = consecutiveMessages(3)
    const discord = discordHolding([before])

    await hearLive(channel, before, context)
    await atADistinctInstant(() =>
      recordCompletedBackfillRunFor(channel.id, new Date().toISOString())
    )
    await dropGateway(context)
    await connectGateway(context)

    expect(await sweepAndBackfill(channel, context, discord)).toEqual([])

    await dropGateway(context)
    discord.messages.push(missed, live)
    await connectGateway(context)
    await hearLive(channel, live, context)
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
    expect(askedAfter(discord)).toEqual([before.discordMessageId])
  })

  it('leaves alone a channel that only heard live messages while the link was up', async () => {
    const [before, live, liveLater] = consecutiveMessages(3)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    for (const message of [live, liveLater]) {
      discord.messages.push(message)
      await hearLive(channel, message, context)

      expect(await sweepAndBackfill(channel, context, discord)).toEqual([])

      await dropGateway(context)
      await connectGateway(context)

      const rowsBefore = await countEveryRow()

      expect(await sweepAndBackfill(channel, context, discord)).toEqual([])
      expect(await countEveryRow()).toBe(rowsBefore + 2)
    }
  })

  it('takes the word of a sweep that queued other channels for the ones it left alone', async () => {
    const [before, live] = consecutiveMessages(2)
    const { channel, context, discord, guild } =
      await createChannelCaughtUpWith([before])
    const neverRan = await createChannel({ guildId: guild.id })

    await dropGateway(context)
    await connectGateway(context)

    const { channelIds } = await atADistinctInstant(() =>
      sweep(context, [lastMessageIn(channel, before.discordMessageId)])
    )

    expect(channelIds).toEqual([neverRan.id])

    discord.messages.push(live)
    await hearLive(channel, live, context)
    await dropGateway(context)
    await connectGateway(context)

    expect(await sweepAndBackfill(channel, context, discord)).toEqual([
      neverRan.id,
    ])
  })

  it('leaves alone a channel whose backfill finished after the link dropped under it', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const discord = discordHolding(consecutiveMessages(3))

    await sweepAndBackfill(channel, context, {
      ...discord,
      fetchChannelHistory: async (request) => {
        await dropGateway(context)

        return await discord.fetchChannelHistory(request)
      },
    })
    await connectGateway(context)

    expect(await sweepAndBackfill(channel, context, discord)).toEqual([])
  })

  it('leaves alone a channel backfilled and swept while the link was down', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const discord = discordHolding(consecutiveMessages(3))

    await dropGateway(context)

    expect(await sweepAndBackfill(channel, context, discord)).toEqual([
      channel.id,
    ])
    expect(await sweepAndBackfill(channel, context, discord)).toEqual([])

    await connectGateway(context)

    expect(await sweepAndBackfill(channel, context, discord)).toEqual([])
  })

  it('queues a channel holding an untrusted live message even when the listing has not caught up with it', async () => {
    const [before, live] = consecutiveMessages(2)
    const { channel, context } = await createChannelCaughtUpWith([before])

    await dropGateway(context)
    await connectGateway(context)
    await hearLive(channel, live, context)

    const { channelIds } = await sweep(context, [
      lastMessageIn(channel, before.discordMessageId),
    ])

    expect(channelIds).toEqual([channel.id])
  })

  it('distrusts a live message stored in the very instant the link dropped', async () => {
    const [before, missed, live] = consecutiveMessages(3)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await atADistinctInstant(async () => {
      const createdAt = new Date().toISOString()

      await db()
        .insertInto('gatewayDisconnections')
        .values({ createdAt, id: newId() })
        .execute()
      await createMessage({
        channelId: channel.id,
        discordCreatedAt: live.discordCreatedAt,
        discordMessageId: live.discordMessageId,
        recordedAt: createdAt,
      })
    })
    await connectGateway(context)
    discord.messages.push(missed, live)
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it('takes the link as down when it dropped in the very instant it came up', async () => {
    const [before, missed, live] = consecutiveMessages(3)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await atADistinctInstant(async () => {
      const createdAt = new Date().toISOString()

      await db()
        .insertInto('gatewayConnections')
        .values({ createdAt, id: newId() })
        .execute()
      await db()
        .insertInto('gatewayDisconnections')
        .values({ createdAt, id: newId() })
        .execute()
    })

    expect(await sweepAndBackfill(channel, context, discord)).toEqual([])

    discord.messages.push(missed, live)
    await hearLive(channel, live, context)
    await connectGateway(context)
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it.each([
    {
      ending: 'failed',
      finalRun: (thread: SweptChannel, context: OwnerContext) =>
        runChannelBackfill(
          {
            channelId: thread.id,
            fetchChannelHistory: async () => {
              throw new Error('Discord answered 500')
            },
          },
          context
        ),
    },
    {
      ending: 'stopped at the page limit',
      finalRun: (
        thread: SweptChannel,
        context: OwnerContext,
        { fetchChannelHistory }: ReturnType<typeof discordHolding>
      ) =>
        runChannelBackfill(
          { channelId: thread.id, fetchChannelHistory, pageLimit: 1 },
          context
        ),
    },
    {
      ending: 'never ended',
      finalRun: (thread: SweptChannel) =>
        recordBackfillRunFor(thread.id, new Date().toISOString()),
    },
  ])(
    'goes back to an archived thread whose final backfill $ending',
    async ({ finalRun }) => {
      const [before, ...missed] = consecutiveMessages(backfillPageSize + 2)
      const { channel, context, discord } = await createChannelCaughtUpWith([
        before,
      ])

      await dropGateway(context)
      discord.messages.push(...missed)
      await connectGateway(context)
      await archive(channel, context)
      await atADistinctInstant(() => sweep(context, []))
      await atADistinctInstant(async () => {
        await finalRun(channel, context, discord)
      })
      await connectGateway(context)

      expect(await sweepTheArchived(channel, context, discord)).toEqual([
        channel.id,
      ])
      expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
      expect(await sweepTheArchived(channel, context, discord)).toEqual([])
    }
  )

  it.each([
    { answers: [refuseTheHistory], ending: 'was refused' },
    {
      answers: [failToAnswer, refuseTheHistory],
      ending: 'failed and then was refused',
    },
  ])(
    'leaves an archived thread alone once its final backfill $ending',
    async ({ answers }) => {
      const { channel, context } = await createChannelCaughtUpWith(
        consecutiveMessages(1)
      )

      await archive(channel, context)

      expect((await sweep(context, [])).channelIds).toEqual([channel.id])

      for (const fetchChannelHistory of answers) {
        await atADistinctInstant(() =>
          runChannelBackfill(
            { channelId: channel.id, fetchChannelHistory },
            context
          )
        )
      }

      await connectGateway(context)

      expect((await sweep(context, [])).channelIds).toEqual([])
    }
  )

  it.each([
    { answer: refuseTheHistory, ending: 'was refused' },
    { answer: discordHolding([]).fetchChannelHistory, ending: 'completed' },
  ])(
    'goes back to an archived thread whose final backfill $ending when a run already waiting then failed',
    async ({ answer }) => {
      const { context, thread } = await createThreadArchivedBefore([
        answer,
        failToAnswer,
      ])

      expect((await sweep(context, [])).channelIds).toEqual([thread.id])

      await answerBackfills(thread, context, [answer])

      expect((await sweep(context, [])).channelIds).toEqual([])
    }
  )

  it('gives a thread refused before it archived one final backfill', async () => {
    const { channel, context, discord } = await createChannelCaughtUpWith(
      consecutiveMessages(1)
    )

    await atADistinctInstant(() =>
      runChannelBackfill(
        { channelId: channel.id, fetchChannelHistory: refuseTheHistory },
        context
      )
    )
    await archive(channel, context)

    expect(await sweepTheArchived(channel, context, discord)).toEqual([
      channel.id,
    ])
  })

  it('writes nothing on later reconnects about an archived thread the bot may not read', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })
    const reconnect = async () => {
      await reconnectWithoutActiveThreads(context)

      return await sweepTheArchived(thread, context, {
        ...discordHolding([]),
        fetchChannelHistory: refuseTheHistory,
      })
    }

    expect(await reconnect()).toEqual([thread.id])

    for (const laterReconnect of ['first', 'second']) {
      const rowsBefore = await countEveryRow()

      expect(await reconnect(), laterReconnect).toEqual([])
      expect(await countEveryRow(), laterReconnect).toBe(rowsBefore + 3)
    }
  })

  it('brings back what a refused thread missed once it is revived with access restored', async () => {
    const [before, missed, live] = consecutiveMessages(3)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await dropGateway(context)
    discord.messages.push(missed, live)
    await connectGateway(context)
    await archive(channel, context)
    await sweepTheArchived(channel, context, {
      ...discord,
      fetchChannelHistory: refuseTheHistory,
    })

    expect(await sweepTheArchived(channel, context, discord)).toEqual([])

    await atADistinctInstant(() =>
      fromSuccess(recordChannelUnarchiving)(
        { discordChannelId: channel.discordChannelId },
        context
      )
    )
    await hearLive(channel, live, context)
    await connectGateway(context)
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it.each([
    {
      ending: 'was refused',
      finalAnswer: () => refuseTheHistory,
    },
    {
      ending: 'completed',
      finalAnswer: ({
        fetchChannelHistory,
      }: ReturnType<typeof discordHolding>) => fetchChannelHistory,
    },
  ])(
    'brings back what a thread missed when all that showed it revived was a live message, after its final backfill $ending',
    async ({ finalAnswer }) => {
      const [before, missed, live] = consecutiveMessages(3)
      const { channel, context, discord } = await createChannelCaughtUpWith(
        [before],
        { isThread: 1 }
      )

      await dropGateway(context)
      await reconnectWithoutActiveThreads(context)
      await sweepTheArchived(channel, context, {
        ...discord,
        fetchChannelHistory: finalAnswer(discord),
      })

      await dropGateway(context)
      discord.messages.push(missed)
      await reconnectWithoutActiveThreads(context)

      expect(await sweepTheArchived(channel, context, discord)).toEqual([])

      discord.messages.push(live)
      await hearLive(channel, live, context, { isThread: true })
      await archive(channel, context)
      await reconnectWithoutActiveThreads(context)

      expect(await sweepTheArchived(channel, context, discord)).toEqual([
        channel.id,
      ])
      expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
      expect(await sweepTheArchived(channel, context, discord)).toEqual([])
    }
  )

  it('brings back what a thread missed while its channel was hidden, though Discord never archived it until later', async () => {
    const [before, missed, live] = consecutiveMessages(3)
    const { channel, context, discord } = await createChannelCaughtUpWith(
      [before],
      { isThread: 1 }
    )

    discord.messages.push(missed)
    await reconnectWithoutActiveThreads(context)
    await sweepTheArchived(channel, context, {
      ...discord,
      fetchChannelHistory: refuseTheHistory,
    })

    discord.messages.push(live)
    await hearLive(channel, live, context, { isThread: true })
    await dropGateway(context)
    await reconnectWithoutActiveThreads(context)
    await sweepTheArchived(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it('lets no sweep vouch for an archived thread whose final backfill failed', async () => {
    const [before, missed, live] = consecutiveMessages(3)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await dropGateway(context)
    discord.messages.push(missed, live)
    await connectGateway(context)
    await archive(channel, context)
    await atADistinctInstant(() => sweep(context, []))
    await atADistinctInstant(() =>
      runChannelBackfill(
        {
          channelId: channel.id,
          fetchChannelHistory: async () => {
            throw new Error('Discord answered 500')
          },
        },
        context
      )
    )
    await atADistinctInstant(() => sweep(context, []))
    await hearLive(channel, live, context)
    await fromSuccess(runChannelBackfill)(
      {
        channelId: channel.id,
        fetchChannelHistory: discord.fetchChannelHistory,
      },
      context
    )

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it('takes no word on an archived thread from a sweep an earlier version left it out of', async () => {
    const [before, missed, live] = consecutiveMessages(3)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await dropGateway(context)
    discord.messages.push(missed, live)
    await connectGateway(context)
    await archive(channel, context)
    await atADistinctInstant(() =>
      recordBackfillRunFor(channel.id, new Date().toISOString())
    )
    await atADistinctInstant(() =>
      recordSweepCompletion({ queuedChannelCount: 0 })
    )
    await hearLive(channel, live, context)
    await connectGateway(context)
    await sweepTheArchived(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it('takes no word on an archived thread from the sweep that left it out, even for a run already waiting', async () => {
    const [before, missed, live] = consecutiveMessages(3)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await archive(channel, context)
    await sweepTheArchived(channel, context, discord)
    await dropGateway(context)
    discord.messages.push(missed, live)
    await connectGateway(context)
    await storeLiveAsAnEarlierVersionDid(channel, live)

    expect(await atADistinctInstant(() => sweep(context, []))).toMatchObject({
      channelIds: [],
    })

    await atADistinctInstant(() =>
      runChannelBackfill(
        {
          channelId: channel.id,
          fetchChannelHistory: discord.fetchChannelHistory,
        },
        context
      )
    )
    await connectGateway(context)
    await atADistinctInstant(() =>
      fromSuccess(recordChannelUnarchiving)(
        { discordChannelId: channel.discordChannelId },
        context
      )
    )
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it('takes no word on a thread from a sweep that started in the very instant it was revived', async () => {
    const [before, missed, live] = consecutiveMessages(3)
    const { channel, context, discord } = await createChannelCaughtUpWith([
      before,
    ])

    await archive(channel, context)
    await dropGateway(context)
    discord.messages.push(missed, live)
    await connectGateway(context)
    await atADistinctInstant(async () => {
      const createdAt = new Date().toISOString()

      await recordSweepCompletion({ createdAt, queuedChannelCount: 0 })
      await db()
        .insertInto('channelUnarchivings')
        .values({ channelId: channel.id, createdAt, id: newId() })
        .execute()
    })
    await hearLive(channel, live, context)
    await sweepAndBackfill(channel, context, discord)

    expect(await storedMessageIdsOf(channel)).toEqual(idsOf(discord.messages))
  })

  it('distrusts every live message since a backfill that started in the very instant the bot connected', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const [before, missed, live] = consecutiveMessages(3)

    await hearLive(channel, before, context)
    await atADistinctInstant(async () => {
      const createdAt = new Date().toISOString()

      await db()
        .insertInto('gatewayConnections')
        .values({ createdAt, id: newId() })
        .execute()
      await recordCompletedBackfillRunFor(channel.id, createdAt)
    })
    await hearLive(channel, live, context)
    await sweepAndBackfill(
      channel,
      context,
      discordHolding([before, missed, live])
    )

    expect(await storedMessageIdsOf(channel)).toEqual(
      idsOf([before, missed, live])
    )
  })

  it('refuses a context that cannot read messages', async () => {
    const guild = await createGuild()
    const result = await runBackfillSweep(
      { fetchLastMessageIds: async () => [] },
      { ...ownerContextFor(guild), canReadMessages: false }
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isContextError(result.errors[0])).toBe(true)
  })

  it('writes the same two rows and queues nothing however many channels are caught up', async () => {
    for (const channelCount of [1, 30]) {
      const guild = await createGuild()
      const context = ownerContextFor(guild)
      const lastMessageIds: ChannelLastMessageId[] = []

      for (let created = 0; created < channelCount; created += 1) {
        const { lastMessage } = await createCaughtUpChannel(guild, context)

        lastMessageIds.push(lastMessage)
      }

      const rowsBefore = await countEveryRow()
      const swept = await sweep(context, lastMessageIds)

      expect(await countEveryRow()).toBe(rowsBefore + 2)
      expect(swept.outcome).toBe('completed')
      expect(swept.channelIds).toEqual([])

      const { completions, failures } = await sweepTelemetryOf(
        swept.backfillSweepId
      )

      expect(failures).toHaveLength(0)
      expect(completions).toHaveLength(1)
      expect(completions[0].checkedChannelCount).toBe(channelCount)
      expect(completions[0].queuedChannelCount).toBe(0)
    }
  })

  it('queues only the channel Discord has something newer in, until its backfill brings that back', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const caughtUp = await createCaughtUpChannel(guild, context)
    const behind = await createChannel({ guildId: guild.id })

    const { discordMessageId } = await createMessage({ channelId: behind.id })

    await backfill(behind, context)

    const missed = backfilledMessage({
      discordMessageId: theSnowflakeAfter(discordMessageId),
    })
    const lastMessageIds = [
      caughtUp.lastMessage,
      lastMessageIn(behind, missed.discordMessageId),
    ]
    const swept = await sweep(context, lastMessageIds)

    expect(swept.channelIds).toEqual([behind.id])

    const { completions, queuedChannels } = await sweepTelemetryOf(
      swept.backfillSweepId
    )

    expect(completions).toHaveLength(1)
    expect(completions[0].checkedChannelCount).toBe(2)
    expect(completions[0].queuedChannelCount).toBe(1)
    expect(queuedChannels).toEqual([{ channelId: behind.id }])

    const { storedMessageCount } = await backfill(behind, context, [missed])

    expect(storedMessageCount).toBe(1)
    expect((await sweep(context, lastMessageIds)).channelIds).toEqual([])
  })

  it('leaves alone a channel whose newest stored message is newer than the last one Discord listed', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createChannel({ guildId: guild.id })
    const listed = snowflake()

    await createMessage({
      channelId: channel.id,
      discordMessageId: theSnowflakeAfter(listed),
    })
    await backfill(channel, context)

    const { channelIds } = await sweep(context, [
      lastMessageIn(channel, listed),
    ])

    expect(channelIds).toEqual([])
  })

  it('compares message ids as numbers, whatever their length', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const behind = await createChannel({ guildId: guild.id })
    const current = await createChannel({ guildId: guild.id })

    await createMessage({
      channelId: behind.id,
      discordMessageId: '999999999999999999',
    })
    await createMessage({
      channelId: current.id,
      discordMessageId: '1000000000000000001',
    })
    await backfill(behind, context)
    await backfill(current, context)

    const { channelIds } = await sweep(context, [
      lastMessageIn(behind, '1000000000000000000'),
      lastMessageIn(current, '999999999999999998'),
    ])

    expect(channelIds).toEqual([behind.id])
  })

  it('queues every channel no finished backfill or listing vouches for', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const caughtUp = await createCaughtUpChannel(guild, context)
    const neverRan = await createChannel({ guildId: guild.id })
    const failed = await createCaughtUpChannel(guild, context)
    const leftWithoutAnOutcome = await createCaughtUpChannel(guild, context)
    const missingFromTheListing = await createCaughtUpChannel(guild, context)

    const failure = await runChannelBackfill(
      {
        channelId: failed.id,
        fetchChannelHistory: async () => {
          throw new Error('Discord answered 500')
        },
      },
      context
    )

    expect(failure.success).toBe(false)

    await recordBackfillRunFor(
      leftWithoutAnOutcome.id,
      '2099-01-01T00:00:00.000Z'
    )

    const { channelIds } = await sweep(context, [
      caughtUp.lastMessage,
      lastMessageIn(neverRan),
      failed.lastMessage,
      leftWithoutAnOutcome.lastMessage,
    ])

    expect([...channelIds].sort()).toEqual(
      [neverRan, failed, leftWithoutAnOutcome, missingFromTheListing]
        .map((channel) => channel.id)
        .sort()
    )
  })

  it('clears a failed channel through a real backfill even when it had nothing to fetch', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const channel = await createCaughtUpChannel(guild, context)

    await runChannelBackfill(
      {
        channelId: channel.id,
        fetchChannelHistory: async () => {
          throw new Error('Discord answered 500')
        },
      },
      context
    )

    const statusOf = async () => {
      const { ingestion } = await fromSuccess(readIngestionStatus)({}, context)

      return ingestion.backfill.status
    }

    expect(await statusOf()).toBe('failed')

    const { channelIds } = await sweep(context, [channel.lastMessage])

    expect(channelIds).toEqual([channel.id])

    await backfill(channel, context)

    expect(await statusOf()).toBe('completed')
    expect((await sweep(context, [channel.lastMessage])).channelIds).toEqual([])
  })

  it('gives an archived thread exactly one final backfill', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const thread = await createChannel({ guildId: guild.id, isThread: 1 })

    await recordCompletedBackfillRunFor(thread.id, '2020-01-01T00:00:00.000Z')
    await recordArchiveEventFor(
      thread.id,
      'channelArchivings',
      '2020-01-02T00:00:00.000Z'
    )

    expect((await sweep(context, [])).channelIds).toEqual([thread.id])

    await backfill(thread, context)

    expect((await sweep(context, [])).channelIds).toEqual([])
  })

  it('visits a channel nothing was ever posted in once and then leaves it alone', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const empty = await createChannel({ guildId: guild.id })

    expect((await sweep(context, [lastMessageIn(empty)])).channelIds).toEqual([
      empty.id,
    ])

    await backfill(empty, context)

    expect((await sweep(context, [lastMessageIn(empty)])).channelIds).toEqual(
      []
    )
  })

  it('queues every backfillable channel and records why when Discord refuses the listing', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const caughtUp = await createCaughtUpChannel(guild, context)
    const neverRan = await createChannel({ guildId: guild.id })
    const removed = await createChannel({ guildId: guild.id })

    await fromSuccess(recordChannelRemoval)(
      { discordChannelId: removed.discordChannelId },
      context
    )

    const swept = await fromSuccess(runBackfillSweep)(
      {
        fetchLastMessageIds: async () => {
          throw new Error('Discord answered 500')
        },
      },
      context
    )

    expect(swept.outcome).toBe('failed')
    expect([...swept.channelIds].sort()).toEqual(
      [caughtUp.id, neverRan.id].sort()
    )

    const { completions, failures } = await sweepTelemetryOf(
      swept.backfillSweepId
    )

    expect(completions).toHaveLength(0)
    expect(failures).toHaveLength(1)
    expect(failures[0].errorMessage).toBe('Discord answered 500')
  })

  it('reads a listing longer than SQLite takes bound variables', async () => {
    const guild = await createGuild()
    const context = ownerContextFor(guild)
    const caughtUp = await createCaughtUpChannel(guild, context)
    const elsewhere = Array.from({ length: 40_000 }, (_, index) => ({
      discordChannelId: `elsewhere-${index}`,
      lastDiscordMessageId: null,
    }))

    const swept = await sweep(context, [...elsewhere, caughtUp.lastMessage])

    expect(swept.outcome).toBe('completed')
    expect(swept.channelIds).toEqual([])
  })
})

describe('backfillChannel', () => {
  function answeringInTurn(answers: FetchChannelHistory[]) {
    const requests: string[] = []
    const fetchChannelHistory: FetchChannelHistory = async (request) => {
      const answer = answers[Math.min(requests.length, answers.length - 1)]

      requests.push(request.discordChannelId)

      return await answer(request)
    }

    return { fetchChannelHistory, requests }
  }

  async function runEverythingQueued() {
    vi.useFakeTimers({ toFake: ['setTimeout'] })

    const gaveUp = vi.spyOn(console, 'error').mockImplementation(() => {})
    const runner = makeSchedulerRunner([])

    runner.start()
    await vi.advanceTimersByTimeAsync(60_000)
    await runner.stop()
    vi.useRealTimers()

    const timesGivenUp = gaveUp.mock.calls.length

    gaveUp.mockRestore()

    return { timesGivenUp }
  }

  it.each([
    {
      answers: [failToAnswer],
      attempts: 5,
      story: 'fails every time',
      timesGivenUp: 1,
    },
    {
      answers: [refuseTheHistory],
      attempts: 1,
      story: 'is refused',
      timesGivenUp: 0,
    },
    {
      answers: [failToAnswer, refuseTheHistory],
      attempts: 2,
      story: 'fails and then is refused',
      timesGivenUp: 0,
    },
  ])(
    'asks Discord $attempts time(s) for a history that $story',
    async ({ answers, attempts, timesGivenUp }) => {
      const guild = await configuredGuild()
      const channel = await createChannel({ guildId: guild.id })
      const { fetchChannelHistory, requests } = answeringInTurn(answers)

      backfillChannel.enqueue({
        channelId: channel.id,
        fetchChannelHistory,
        isChannelGone,
      })

      expect(await runEverythingQueued()).toEqual({ timesGivenUp })
      expect(requests).toHaveLength(attempts)
    }
  )

  it('asks once per sweep about a channel Discord refuses, and clears it when access returns', async () => {
    const [missed] = consecutiveMessages(1)
    const guild = await configuredGuild()
    const context = ownerContextFor(guild)
    const name = `channel-${randomUUID()}`
    const channel = await createChannel({ guildId: guild.id, name })
    const discord = discordHolding([missed])
    const requests: string[] = []
    let refusing = true
    const reconnect = async () => {
      await connectGateway(context)
      requests.length = 0
      backfillIngestedChannels.enqueue({
        fetchChannelHistory: async (request) => {
          if (request.discordChannelId !== channel.discordChannelId) return []

          requests.push(request.discordChannelId)

          return refusing
            ? await refuseTheHistory(request)
            : await discord.fetchChannelHistory(request)
        },
        fetchLastMessageIds: async () => [
          lastMessageIn(channel, missed.discordMessageId),
        ],
        isChannelGone,
      })
      await runEverythingQueued()

      const { ingestion } = await fromSuccess(readIngestionStatus)({}, context)

      return {
        requestCount: requests.length,
        unavailable: ingestion.backfill.unavailableChannelNames.includes(name),
      }
    }

    expect(await reconnect()).toEqual({ requestCount: 1, unavailable: true })
    expect(await reconnect()).toEqual({ requestCount: 1, unavailable: true })

    refusing = false

    expect(await reconnect()).toEqual({ requestCount: 1, unavailable: false })
    expect(await storedMessageIdsOf(channel)).toEqual(idsOf([missed]))
    expect(await reconnect()).toEqual({ requestCount: 0, unavailable: false })
  })
})

describe('backfillIngestedChannels', () => {
  it('asks the scheduler to keep only one waiting sweep', () => {
    expect(backfillIngestedChannels.dedupe).toBe(true)
  })

  it('enqueues a backfill for each channel the sweep queued and for no other', async () => {
    const guild = await configuredGuild()

    await connectGateway(ownerContextFor(guild))

    const caughtUp = await createCaughtUpChannel(guild, ownerContextFor(guild))
    const neverRan = await createChannel({ guildId: guild.id })
    const { fetchChannelHistory } = fakeChannelHistory([])
    const enqueue = vi
      .spyOn(backfillChannel, 'enqueue')
      .mockImplementation(() => {})

    await backfillIngestedChannels.run({
      fetchChannelHistory,
      fetchLastMessageIds: async () => [caughtUp.lastMessage],
      isChannelGone,
    })

    const enqueued = enqueue.mock.calls.map(([payload]) => payload)

    enqueue.mockRestore()

    expect(enqueued).toContainEqual({
      channelId: neverRan.id,
      fetchChannelHistory,
      isChannelGone,
    })
    expect(
      enqueued.filter(({ channelId }) => channelId === caughtUp.id)
    ).toHaveLength(0)
  })
})
