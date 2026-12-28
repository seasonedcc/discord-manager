import { InputError, applySchema, fromSuccess } from 'composable-functions'
import type { Expression, ExpressionBuilder, Kysely, Transaction } from 'kysely'
import { sql } from 'kysely'
import { z } from 'zod'
import { ownerContext, ownerContextSchema } from '~/business/auth.server'
import { db } from '~/db/db.server'
import type { DB } from '~/db/types'
import { newId } from '~/framework/db.server'
import { makeJob } from '~/framework/scheduler.server'
import {
  type BackfilledMessage,
  ChannelHistoryRefusedError,
  type ChannelLastMessageId,
  type FetchChannelHistory,
  type FetchLastMessageIds,
  type IsChannelGone,
  backfillPageLimit,
  backfillPageSize,
  bookmarkReactionEmoji,
  pageLimitReachedMessage,
  skipped,
} from './ingestion.common'
import {
  type ObservedAttachment,
  type ObservedEmbed,
  type ObservedReplyReference,
  observedAttachmentSchema,
  observedEmbedSchema,
  observedEmojiSchema,
  observedReplyReferenceSchema,
  renderEmbed,
  renderEmoji,
} from './messages.common'

const beforeTheFirstMessage = 0

const ingestionContextSchema = ownerContextSchema.extend({
  canReadMessages: z.literal(true),
})

const bookmarkReactionContextSchema = ownerContextSchema.extend({
  canManageBookmarks: z.literal(true),
})

const backfillContextSchema = ingestionContextSchema.extend({
  canManageBookmarks: z.literal(true),
})

const mentionedDiscordUserIdsSchema = z.array(z.string().min(1))

const observedEmbedsSchema = z.array(observedEmbedSchema)

const observedAttachmentsSchema = z.array(observedAttachmentSchema)

const observedAuthorSchema = z.object({
  discordUserId: z.string().min(1),
  displayName: z.string().min(1),
  username: z.string().min(1),
})

const nowInstant = sql<string>`strftime('%Y-%m-%dT%H:%M:%fZ','now')`

const observedChannelSchema = z.object({
  category: z.string().optional(),
  discordChannelId: z.string().min(1),
  isCategoryHidden: z.boolean().default(false),
  isThread: z.boolean(),
  name: z.string().min(1),
  position: z.number().int().optional(),
  topic: z.string().optional(),
})

const listChannelsMissingHistorySchema = z.object({
  discordChannelIds: z.array(z.string().min(1)),
})

const reconcileThreadArchivingsSchema = z.object({
  activeThreadDiscordChannelIds: z.array(z.string().min(1)),
})

const recordChannelArchivingSchema = z.object({
  discordChannelId: z.string().min(1),
})

const recordChannelRemovalSchema = z.object({
  discordChannelId: z.string().min(1),
})

const recordChannelSnapshotSchema = observedChannelSchema

const recordChannelUnarchivingSchema = z.object({
  discordChannelId: z.string().min(1),
})

const recordGatewayConnectionSchema = z.object({})

const recordGatewayDisconnectionSchema = z.object({})

const recordGatewayHeartbeatSchema = z.object({})

const recordGatewayIdentificationSchema = z.object({
  botDiscordUserId: z.string().min(1),
})

const recordHiddenChannelsSchema = z.object({
  discordChannelIds: z.array(z.string().min(1)),
})

const recordIncomingMessageSchema = z.object({
  attachments: observedAttachmentsSchema.default([]),
  author: observedAuthorSchema,
  channel: observedChannelSchema,
  content: z.string(),
  discordCreatedAt: z.string().min(1),
  discordMessageId: z.string().min(1),
  embeds: observedEmbedsSchema.default([]),
  mentionedDiscordUserIds: mentionedDiscordUserIdsSchema,
  repliedTo: observedReplyReferenceSchema.optional(),
})

const recordMessageDeletionSchema = z.object({
  discordMessageId: z.string().min(1),
})

const recordMessageEditSchema = z.object({
  attachments: observedAttachmentsSchema,
  content: z.string(),
  discordMessageId: z.string().min(1),
  embeds: observedEmbedsSchema,
  mentionedDiscordUserIds: mentionedDiscordUserIdsSchema,
})

const recordMessageReactionSchema = z.object({
  discordMessageId: z.string().min(1),
  emoji: observedEmojiSchema,
  reactorDiscordUserId: z.string().min(1),
})

const recordMessageReactionClearingSchema = z.object({
  discordMessageId: z.string().min(1),
  emoji: observedEmojiSchema.optional(),
})

const recordChannelRemovalIfGoneSchema = z.object({
  channelId: z.string().min(1),
  isChannelGone: z.custom<IsChannelGone>(
    (value) => typeof value === 'function',
    { message: 'A Discord channel lookup is required' }
  ),
})

const runBackfillSweepSchema = z.object({
  fetchLastMessageIds: z.custom<FetchLastMessageIds>(
    (value) => typeof value === 'function',
    { message: 'A Discord last-message transport is required' }
  ),
})

const runChannelBackfillSchema = z.object({
  channelId: z.string().min(1),
  fetchChannelHistory: z.custom<FetchChannelHistory>(
    (value) => typeof value === 'function',
    { message: 'A Discord history transport is required' }
  ),
  pageLimit: z.number().int().positive().default(backfillPageLimit),
})

type ObservedAuthor = z.output<typeof observedAuthorSchema>
type ObservedChannel = z.output<typeof observedChannelSchema>

async function findOrCreateGuild(trx: Transaction<DB>, discordGuildId: string) {
  await trx
    .insertInto('guilds')
    .values({ discordGuildId, id: newId() })
    .onConflict((oc) => oc.doNothing())
    .execute()

  return await trx
    .selectFrom('guilds')
    .select('id')
    .where('discordGuildId', '=', discordGuildId)
    .executeTakeFirstOrThrow()
}

async function currentChannelTopic(trx: Transaction<DB>, channelId: string) {
  const newest = await trx
    .selectFrom('channelTopicChanges')
    .select((eb) => [
      'createdAt',
      'id',
      eb.ref('topic').$castTo<string | null>().as('topic'),
    ])
    .where('channelId', '=', channelId)
    .unionAll(
      trx
        .selectFrom('channelTopicClearings')
        .select(['createdAt', 'id', sql<string | null>`null`.as('topic')])
        .where('channelId', '=', channelId)
    )
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()

  return newest?.topic ?? null
}

async function currentChannelCategory(trx: Transaction<DB>, channelId: string) {
  const newest = await trx
    .selectFrom('channelCategoryChanges')
    .select((eb) => [
      'createdAt',
      'id',
      eb.ref('category').$castTo<string | null>().as('category'),
    ])
    .where('channelId', '=', channelId)
    .unionAll(
      trx
        .selectFrom('channelCategoryClearings')
        .select(['createdAt', 'id', sql<string | null>`null`.as('category')])
        .where('channelId', '=', channelId)
    )
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()

  return newest?.category ?? null
}

async function currentChannelPosition(trx: Transaction<DB>, channelId: string) {
  const newest = await trx
    .selectFrom('channelPositionChanges')
    .select((eb) => [
      'createdAt',
      'id',
      eb.ref('position').$castTo<number | null>().as('position'),
    ])
    .where('channelId', '=', channelId)
    .unionAll(
      trx
        .selectFrom('channelPositionClearings')
        .select(['createdAt', 'id', sql<number | null>`null`.as('position')])
        .where('channelId', '=', channelId)
    )
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()

  return newest?.position ?? null
}

async function recordChannelTopic(
  trx: Transaction<DB>,
  channelId: string,
  topic: string | undefined
) {
  const current = await currentChannelTopic(trx, channelId)

  if (topic === undefined) {
    if (current === null) return

    await trx
      .insertInto('channelTopicClearings')
      .values({ channelId, id: newId() })
      .execute()

    return
  }

  if (current === topic) return

  await trx
    .insertInto('channelTopicChanges')
    .values({ channelId, id: newId(), topic })
    .execute()
}

async function recordChannelCategory(
  trx: Transaction<DB>,
  channelId: string,
  category: string | undefined
) {
  const current = await currentChannelCategory(trx, channelId)

  if (category === undefined) {
    if (current === null) return

    await trx
      .insertInto('channelCategoryClearings')
      .values({ channelId, id: newId() })
      .execute()

    return
  }

  if (current === category) return

  await trx
    .insertInto('channelCategoryChanges')
    .values({ category, channelId, id: newId() })
    .execute()
}

async function recordChannelPosition(
  trx: Transaction<DB>,
  channelId: string,
  position: number | undefined
) {
  const current = await currentChannelPosition(trx, channelId)

  if (position === undefined) {
    if (current === null) return

    await trx
      .insertInto('channelPositionClearings')
      .values({ channelId, id: newId() })
      .execute()

    return
  }

  if (current === position) return

  await trx
    .insertInto('channelPositionChanges')
    .values({ channelId, id: newId(), position })
    .execute()
}

async function findOrCreateChannel(
  trx: Transaction<DB>,
  guildId: string,
  channel: ObservedChannel
) {
  await trx
    .insertInto('channels')
    .values({
      discordChannelId: channel.discordChannelId,
      guildId,
      id: newId(),
    })
    .onConflict((oc) => oc.doNothing())
    .execute()

  const record = await trx
    .selectFrom('channels')
    .select('id')
    .where('discordChannelId', '=', channel.discordChannelId)
    .executeTakeFirstOrThrow()

  const latestDetail = await trx
    .selectFrom('channelDetailRevisions')
    .select(['isThread', 'name'])
    .where('channelId', '=', record.id)
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()

  const isThread = channel.isThread ? 1 : 0

  if (
    !latestDetail ||
    latestDetail.isThread !== isThread ||
    latestDetail.name !== channel.name
  ) {
    await trx
      .insertInto('channelDetailRevisions')
      .values({
        channelId: record.id,
        id: newId(),
        isThread,
        name: channel.name,
      })
      .execute()
  }

  await recordChannelTopic(trx, record.id, channel.topic)
  if (!channel.isCategoryHidden) {
    await recordChannelCategory(trx, record.id, channel.category)
  }
  await recordChannelPosition(trx, record.id, channel.position)

  return record
}

async function findOrCreateMember(
  trx: Transaction<DB>,
  author: ObservedAuthor
) {
  await trx
    .insertInto('members')
    .values({ discordUserId: author.discordUserId, id: newId() })
    .onConflict((oc) => oc.doNothing())
    .execute()

  const record = await trx
    .selectFrom('members')
    .select('id')
    .where('discordUserId', '=', author.discordUserId)
    .executeTakeFirstOrThrow()

  const latestDetail = await trx
    .selectFrom('memberDetailRevisions')
    .select(['displayName', 'username'])
    .where('memberId', '=', record.id)
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()

  const unchanged =
    latestDetail &&
    latestDetail.displayName === author.displayName &&
    latestDetail.username === author.username

  if (!unchanged) {
    await trx
      .insertInto('memberDetailRevisions')
      .values({
        displayName: author.displayName,
        id: newId(),
        memberId: record.id,
        username: author.username,
      })
      .execute()
  }

  return record
}

async function insertMessageRevision(
  trx: Transaction<DB>,
  values: {
    attachments: ObservedAttachment[]
    content: string
    embeds: ObservedEmbed[]
    mentionedDiscordUserIds: string[]
    messageId: string
  }
) {
  const revision = await trx
    .insertInto('messageRevisions')
    .values({
      content: values.content,
      id: newId(),
      messageId: values.messageId,
    })
    .returning('id')
    .executeTakeFirstOrThrow()

  const mentioned = [...new Set(values.mentionedDiscordUserIds)]

  if (mentioned.length > 0) {
    await trx
      .insertInto('messageRevisionUserMentions')
      .values(
        mentioned.map((mentionedDiscordUserId) => ({
          id: newId(),
          mentionedDiscordUserId,
          messageRevisionId: revision.id,
        }))
      )
      .execute()
  }

  const readableEmbeds = values.embeds.flatMap((embed, position) => {
    const content = renderEmbed(embed)

    return content
      ? [{ content, id: newId(), messageRevisionId: revision.id, position }]
      : []
  })

  if (readableEmbeds.length > 0) {
    await trx
      .insertInto('messageRevisionEmbeds')
      .values(readableEmbeds)
      .execute()
  }

  if (values.attachments.length > 0) {
    await trx
      .insertInto('messageRevisionAttachments')
      .values(
        values.attachments.map(({ filename, size, url }, position) => ({
          filename,
          id: newId(),
          messageRevisionId: revision.id,
          position,
          size,
          url,
        }))
      )
      .execute()
  }
}

async function insertMessageWithFirstRevision(
  trx: Transaction<DB>,
  values: {
    attachments: ObservedAttachment[]
    authorMemberId: string
    channelId: string
    content: string
    discordCreatedAt: string
    discordMessageId: string
    embeds: ObservedEmbed[]
    mentionedDiscordUserIds: string[]
    repliedTo: ObservedReplyReference | undefined
  }
) {
  const inserted = await trx
    .insertInto('messages')
    .values({
      authorMemberId: values.authorMemberId,
      channelId: values.channelId,
      discordCreatedAt: values.discordCreatedAt,
      discordMessageId: values.discordMessageId,
      id: newId(),
    })
    .onConflict((oc) => oc.doNothing())
    .returning('id')
    .executeTakeFirst()

  if (!inserted) {
    const existing = await trx
      .selectFrom('messages')
      .select('id')
      .where('discordMessageId', '=', values.discordMessageId)
      .executeTakeFirstOrThrow()

    return { messageId: existing.id, outcome: 'already_ingested' as const }
  }

  await insertMessageRevision(trx, {
    attachments: values.attachments,
    content: values.content,
    embeds: values.embeds,
    mentionedDiscordUserIds: values.mentionedDiscordUserIds,
    messageId: inserted.id,
  })

  if (values.repliedTo) {
    await trx
      .insertInto('messageReplyReferences')
      .values({
        id: newId(),
        messageId: inserted.id,
        repliedToDiscordChannelId: values.repliedTo.discordChannelId,
        repliedToDiscordGuildId: values.repliedTo.discordGuildId,
        repliedToDiscordMessageId: values.repliedTo.discordMessageId,
      })
      .execute()
  }

  return { messageId: inserted.id, outcome: 'recorded' as const }
}

function findIngestedMessage(discordMessageId: string, discordGuildId: string) {
  return db()
    .selectFrom('messages')
    .innerJoin('channels', 'channels.id', 'messages.channelId')
    .innerJoin('guilds', 'guilds.id', 'channels.guildId')
    .select('messages.id')
    .where('messages.discordMessageId', '=', discordMessageId)
    .where('guilds.discordGuildId', '=', discordGuildId)
    .executeTakeFirst()
}

function findIngestedChannel(discordChannelId: string, discordGuildId: string) {
  return db()
    .selectFrom('channels')
    .innerJoin('guilds', 'guilds.id', 'channels.guildId')
    .select('channels.id')
    .where('channels.discordChannelId', '=', discordChannelId)
    .where('guilds.discordGuildId', '=', discordGuildId)
    .executeTakeFirst()
}

function isNotRemoved({
  exists,
  not,
  selectFrom,
}: ExpressionBuilder<DB, 'channels'>) {
  return not(
    exists(
      selectFrom('channelRemovals')
        .select('channelRemovals.id')
        .whereRef('channelRemovals.channelId', '=', 'channels.id')
    )
  )
}

function latestArchivedStateOf(eb: ExpressionBuilder<DB, 'channels'>) {
  return eb
    .selectFrom(
      eb
        .selectFrom('channelArchivings')
        .select([
          sql<number>`1`.as('archived'),
          'channelArchivings.createdAt',
          'channelArchivings.id',
        ])
        .whereRef('channelArchivings.channelId', '=', 'channels.id')
        .unionAll(
          eb
            .selectFrom('channelUnarchivings')
            .select([
              sql<number>`0`.as('archived'),
              'channelUnarchivings.createdAt',
              'channelUnarchivings.id',
            ])
            .whereRef('channelUnarchivings.channelId', '=', 'channels.id')
        )
        .orderBy('createdAt', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .as('latestArchivedEvents')
    )
    .select('latestArchivedEvents.archived')
}

function lastArchivedAtOf(eb: ExpressionBuilder<DB, 'channels'>) {
  return eb
    .selectFrom('channelArchivings')
    .select((archivings) =>
      archivings.fn.max('channelArchivings.createdAt').as('lastArchivedAt')
    )
    .whereRef('channelArchivings.channelId', '=', 'channels.id')
}

function latestChannelDetailsOf(eb: ExpressionBuilder<DB, 'channels'>) {
  return eb
    .selectFrom('channelDetailRevisions')
    .select('channelDetailRevisions.id')
    .whereRef('channelDetailRevisions.channelId', '=', 'channels.id')
    .orderBy('channelDetailRevisions.createdAt', 'desc')
    .orderBy('channelDetailRevisions.id', 'desc')
    .limit(1)
}

async function currentlyArchived(channelId: string) {
  const state = await db()
    .selectFrom('channels')
    .select((eb) => latestArchivedStateOf(eb).as('archived'))
    .where('channels.id', '=', channelId)
    .executeTakeFirst()

  return state?.archived === 1
}

async function recordUnarchivingIfArchived(
  database: Kysely<DB>,
  channelId: string
) {
  return await database
    .insertInto('channelUnarchivings')
    .columns(['channelId', 'id'])
    .expression((eb) =>
      eb
        .selectFrom('channels')
        .select(['channels.id', eb.val(newId()).as('unarchivingId')])
        .where('channels.id', '=', channelId)
        .where(latestArchivedStateOf, '=', 1)
    )
    .returning('id')
    .executeTakeFirst()
}

const recordGatewayConnection = applySchema(
  recordGatewayConnectionSchema,
  ingestionContextSchema
)(async () => {
  const connection = await db()
    .insertInto('gatewayConnections')
    .values({ id: newId() })
    .returning('id')
    .executeTakeFirstOrThrow()

  return { gatewayConnectionId: connection.id, outcome: 'recorded' as const }
})

function disconnectionsSinceTheNewestConnection() {
  const newestConnection = (column: 'createdAt' | 'id') =>
    db()
      .selectFrom('gatewayConnections')
      .select(({ fn, val }) =>
        fn
          .coalesce(fn.max(`gatewayConnections.${column}`), val(''))
          .as('newest')
      )

  return db()
    .selectFrom('gatewayDisconnections')
    .select('gatewayDisconnections.id')
    .where(
      'gatewayDisconnections.createdAt',
      '>',
      newestConnection('createdAt')
    )
    .where('gatewayDisconnections.createdAt', '<=', nowInstant)
    .where('gatewayDisconnections.id', '>', newestConnection('id'))
}

const recordGatewayDisconnection = applySchema(
  recordGatewayDisconnectionSchema,
  ingestionContextSchema
)(async () => {
  const disconnection = await db()
    .insertInto('gatewayDisconnections')
    .columns(['id'])
    .expression(
      db()
        .selectNoFrom(({ val }) => val(newId()).as('id'))
        .where(({ exists, not }) =>
          not(exists(disconnectionsSinceTheNewestConnection()))
        )
    )
    .returning('id')
    .executeTakeFirst()

  if (!disconnection) return skipped('drop_is_already_recorded')

  return {
    gatewayDisconnectionId: disconnection.id,
    outcome: 'recorded' as const,
  }
})

const recordGatewayHeartbeat = applySchema(
  recordGatewayHeartbeatSchema,
  ingestionContextSchema
)(async () => {
  const heartbeat = await db()
    .insertInto('gatewayHeartbeats')
    .values({ id: newId() })
    .returning('id')
    .executeTakeFirstOrThrow()

  return { gatewayHeartbeatId: heartbeat.id, outcome: 'recorded' as const }
})

const recordGatewayIdentification = applySchema(
  recordGatewayIdentificationSchema,
  ingestionContextSchema
)(async ({ botDiscordUserId }, context) => {
  const identification = await db()
    .transaction()
    .execute(async (trx) => {
      const guild = await findOrCreateGuild(trx, context.owner.guildId)

      return await trx
        .insertInto('gatewayIdentifications')
        .values({ botDiscordUserId, guildId: guild.id, id: newId() })
        .returning('id')
        .executeTakeFirstOrThrow()
    })

  return {
    gatewayIdentificationId: identification.id,
    outcome: 'recorded' as const,
  }
})

const recordIncomingMessage = applySchema(
  recordIncomingMessageSchema,
  ingestionContextSchema
)(async (input, context) => {
  return await db()
    .transaction()
    .execute(async (trx) => {
      const guild = await findOrCreateGuild(trx, context.owner.guildId)
      const channel = await findOrCreateChannel(trx, guild.id, input.channel)
      const member = await findOrCreateMember(trx, input.author)

      const revival = await recordUnarchivingIfArchived(trx, channel.id)
      const message = await insertMessageWithFirstRevision(trx, {
        attachments: input.attachments,
        authorMemberId: member.id,
        channelId: channel.id,
        content: input.content,
        discordCreatedAt: input.discordCreatedAt,
        discordMessageId: input.discordMessageId,
        embeds: input.embeds,
        mentionedDiscordUserIds: input.mentionedDiscordUserIds,
        repliedTo: input.repliedTo,
      })

      return { ...message, revivedItsThread: revival !== undefined }
    })
})

const recordMessageEdit = applySchema(
  recordMessageEditSchema,
  ingestionContextSchema
)(
  async (
    { attachments, content, discordMessageId, embeds, mentionedDiscordUserIds },
    context
  ) => {
    const message = await findIngestedMessage(
      discordMessageId,
      context.owner.guildId
    )

    if (!message) return skipped('message_not_ingested')

    await db()
      .transaction()
      .execute((trx) =>
        insertMessageRevision(trx, {
          attachments,
          content,
          embeds,
          mentionedDiscordUserIds,
          messageId: message.id,
        })
      )

    return { messageId: message.id, outcome: 'recorded' as const }
  }
)

const recordMessageDeletion = applySchema(
  recordMessageDeletionSchema,
  ingestionContextSchema
)(async ({ discordMessageId }, context) => {
  const message = await findIngestedMessage(
    discordMessageId,
    context.owner.guildId
  )

  if (!message) return skipped('message_not_ingested')

  await db()
    .insertInto('messageDeletions')
    .values({ id: newId(), messageId: message.id })
    .execute()

  return { messageId: message.id, outcome: 'recorded' as const }
})

const recordChannelSnapshot = applySchema(
  recordChannelSnapshotSchema,
  ingestionContextSchema
)(async (channel, context) => {
  const record = await db()
    .transaction()
    .execute(async (trx) => {
      const guild = await findOrCreateGuild(trx, context.owner.guildId)

      return await findOrCreateChannel(trx, guild.id, channel)
    })

  return { channelId: record.id, outcome: 'recorded' as const }
})

async function recordRemovalUnlessRecorded(channelId: string) {
  const removal = await db()
    .insertInto('channelRemovals')
    .columns(['channelId', 'id'])
    .expression((eb) =>
      eb
        .selectFrom('channels')
        .select(['channels.id', eb.val(newId()).as('removalId')])
        .where('channels.id', '=', channelId)
        .where(isNotRemoved)
    )
    .returning('id')
    .executeTakeFirst()

  if (!removal) return skipped('channel_is_already_removed')

  return { channelId, outcome: 'recorded' as const }
}

const recordChannelRemoval = applySchema(
  recordChannelRemovalSchema,
  ingestionContextSchema
)(async ({ discordChannelId }, context) => {
  const channel = await findIngestedChannel(
    discordChannelId,
    context.owner.guildId
  )

  if (!channel) return skipped('channel_not_ingested')

  return await recordRemovalUnlessRecorded(channel.id)
})

const recordChannelRemovalIfGone = applySchema(
  recordChannelRemovalIfGoneSchema,
  ingestionContextSchema
)(async ({ channelId, isChannelGone }, context) => {
  const channel = await db()
    .selectFrom('channels')
    .innerJoin('guilds', 'guilds.id', 'channels.guildId')
    .select('channels.discordChannelId')
    .where('channels.id', '=', channelId)
    .where('guilds.discordGuildId', '=', context.owner.guildId)
    .executeTakeFirst()

  if (!channel) return skipped('channel_not_ingested')

  const isGone = await isChannelGone(channel.discordChannelId).catch(
    () => false
  )

  if (!isGone) return skipped('channel_is_not_known_to_be_gone')

  return await recordRemovalUnlessRecorded(channelId)
})

const recordChannelArchiving = applySchema(
  recordChannelArchivingSchema,
  ingestionContextSchema
)(async ({ discordChannelId }, context) => {
  const channel = await findIngestedChannel(
    discordChannelId,
    context.owner.guildId
  )

  if (!channel) return skipped('channel_not_ingested')

  if (await currentlyArchived(channel.id)) {
    return skipped('channel_is_already_archived')
  }

  await db()
    .insertInto('channelArchivings')
    .values({ channelId: channel.id, id: newId() })
    .execute()

  return { channelId: channel.id, outcome: 'recorded' as const }
})

const recordChannelUnarchiving = applySchema(
  recordChannelUnarchivingSchema,
  ingestionContextSchema
)(async ({ discordChannelId }, context) => {
  const channel = await findIngestedChannel(
    discordChannelId,
    context.owner.guildId
  )

  if (!channel) return skipped('channel_not_ingested')

  if (!(await recordUnarchivingIfArchived(db(), channel.id))) {
    return skipped('channel_is_not_archived')
  }

  return { channelId: channel.id, outcome: 'recorded' as const }
})

const reconcileThreadArchivings = applySchema(
  reconcileThreadArchivingsSchema,
  ingestionContextSchema
)(async ({ activeThreadDiscordChannelIds }, context) => {
  const threads = await db()
    .selectFrom('channels')
    .innerJoin('guilds', 'guilds.id', 'channels.guildId')
    .innerJoin('channelDetailRevisions as latestChannelDetails', (join) =>
      join.on((eb) =>
        eb('latestChannelDetails.id', '=', latestChannelDetailsOf(eb))
      )
    )
    .select((eb) => [
      'channels.id',
      'channels.discordChannelId',
      latestArchivedStateOf(eb).as('archived'),
    ])
    .where('guilds.discordGuildId', '=', context.owner.guildId)
    .where('latestChannelDetails.isThread', '=', 1)
    .where(isNotRemoved)
    .orderBy('channels.createdAt', 'asc')
    .orderBy('channels.discordChannelId', 'asc')
    .orderBy('channels.id', 'asc')
    .execute()

  const stillActive = new Set(activeThreadDiscordChannelIds)
  const archivedChannelIds = threads
    .filter(
      (thread) =>
        thread.archived !== 1 && !stillActive.has(thread.discordChannelId)
    )
    .map((thread) => thread.id)
  const unarchivedChannelIds = threads
    .filter(
      (thread) =>
        thread.archived === 1 && stillActive.has(thread.discordChannelId)
    )
    .map((thread) => thread.id)

  if (archivedChannelIds.length === 0 && unarchivedChannelIds.length === 0) {
    return { archivedChannelIds, unarchivedChannelIds }
  }

  await db()
    .transaction()
    .execute(async (trx) => {
      if (archivedChannelIds.length > 0) {
        await trx
          .insertInto('channelArchivings')
          .values(
            archivedChannelIds.map((channelId) => ({ channelId, id: newId() }))
          )
          .execute()
      }

      if (unarchivedChannelIds.length > 0) {
        await trx
          .insertInto('channelUnarchivings')
          .values(
            unarchivedChannelIds.map((channelId) => ({
              channelId,
              id: newId(),
            }))
          )
          .execute()
      }
    })

  return { archivedChannelIds, unarchivedChannelIds }
})

const recordOwnerBookmarkReaction = applySchema(
  recordMessageReactionSchema,
  bookmarkReactionContextSchema
)(async ({ discordMessageId, emoji, reactorDiscordUserId }, context) => {
  if (reactorDiscordUserId !== context.owner.discordUserId) {
    return skipped('reactor_is_not_the_owner')
  }

  if (renderEmoji(emoji) !== bookmarkReactionEmoji) {
    return skipped('emoji_is_not_the_bookmark_reaction')
  }

  const message = await findIngestedMessage(
    discordMessageId,
    context.owner.guildId
  )

  if (!message) return skipped('message_not_ingested')

  await db()
    .insertInto('bookmarkAdditions')
    .values({ id: newId(), messageId: message.id, source: 'reaction' })
    .execute()

  return { messageId: message.id, outcome: 'recorded' as const }
})

const recordOwnerBookmarkReactionRemoval = applySchema(
  recordMessageReactionSchema,
  bookmarkReactionContextSchema
)(async ({ discordMessageId, emoji, reactorDiscordUserId }, context) => {
  if (reactorDiscordUserId !== context.owner.discordUserId) {
    return skipped('reactor_is_not_the_owner')
  }

  if (renderEmoji(emoji) !== bookmarkReactionEmoji) {
    return skipped('emoji_is_not_the_bookmark_reaction')
  }

  const message = await findIngestedMessage(
    discordMessageId,
    context.owner.guildId
  )

  if (!message) return skipped('message_not_ingested')

  await db()
    .insertInto('bookmarkRemovals')
    .values({ id: newId(), messageId: message.id, source: 'reaction' })
    .execute()

  return { messageId: message.id, outcome: 'recorded' as const }
})

const recordOwnerBookmarkReactionClearing = applySchema(
  recordMessageReactionClearingSchema,
  bookmarkReactionContextSchema
)(async ({ discordMessageId, emoji }, context) => {
  if (emoji && renderEmoji(emoji) !== bookmarkReactionEmoji) {
    return skipped('emoji_is_not_the_bookmark_reaction')
  }

  const message = await findIngestedMessage(
    discordMessageId,
    context.owner.guildId
  )

  if (!message) return skipped('message_not_ingested')

  const standing = await standingReactionsOf(message.id)
    .where('emoji', '=', bookmarkReactionEmoji)
    .where('reactorDiscordUserId', '=', context.owner.discordUserId)
    .executeTakeFirst()

  if (!standing) {
    return skipped('owner_is_not_reacting_with_the_bookmark_emoji')
  }

  await db()
    .insertInto('bookmarkRemovals')
    .values({ id: newId(), messageId: message.id, source: 'reaction' })
    .execute()

  return { messageId: message.id, outcome: 'recorded' as const }
})

function standingReactionsOf(messageId: string) {
  const reactionEvents = db()
    .selectFrom('messageReactionAdditions')
    .select([
      'id',
      'emoji',
      'reactorDiscordUserId',
      'createdAt',
      sql<number>`1`.as('reacted'),
    ])
    .where('messageId', '=', messageId)
    .unionAll(
      db()
        .selectFrom('messageReactionRemovals')
        .select([
          'id',
          'emoji',
          'reactorDiscordUserId',
          'createdAt',
          sql<number>`0`.as('reacted'),
        ])
        .where('messageId', '=', messageId)
    )

  const ranked = db()
    .selectFrom(reactionEvents.as('reactionEvents'))
    .select((eb) => [
      'emoji',
      'reactorDiscordUserId',
      'reacted',
      eb.fn
        .agg<number>('row_number')
        .over((over) =>
          over
            .partitionBy(['emoji', 'reactorDiscordUserId'])
            .orderBy('createdAt', 'desc')
            .orderBy('id', 'desc')
        )
        .as('rowNumber'),
    ])
    .as('rankedReactionEvents')

  return db()
    .selectFrom(ranked)
    .select(['emoji', 'reactorDiscordUserId'])
    .where('rowNumber', '=', 1)
    .where('reacted', '=', 1)
    .orderBy('emoji', 'asc')
    .orderBy('reactorDiscordUserId', 'asc')
}

const recordMessageReaction = applySchema(
  recordMessageReactionSchema,
  ingestionContextSchema
)(async ({ discordMessageId, emoji, reactorDiscordUserId }, context) => {
  const message = await findIngestedMessage(
    discordMessageId,
    context.owner.guildId
  )

  if (!message) return skipped('message_not_ingested')

  await db()
    .insertInto('messageReactionAdditions')
    .values({
      emoji: renderEmoji(emoji),
      id: newId(),
      messageId: message.id,
      reactorDiscordUserId,
    })
    .execute()

  return { messageId: message.id, outcome: 'recorded' as const }
})

const recordMessageReactionRemoval = applySchema(
  recordMessageReactionSchema,
  ingestionContextSchema
)(async ({ discordMessageId, emoji, reactorDiscordUserId }, context) => {
  const message = await findIngestedMessage(
    discordMessageId,
    context.owner.guildId
  )

  if (!message) return skipped('message_not_ingested')

  await db()
    .insertInto('messageReactionRemovals')
    .values({
      emoji: renderEmoji(emoji),
      id: newId(),
      messageId: message.id,
      reactorDiscordUserId,
    })
    .execute()

  return { messageId: message.id, outcome: 'recorded' as const }
})

const recordMessageReactionClearing = applySchema(
  recordMessageReactionClearingSchema,
  ingestionContextSchema
)(async ({ discordMessageId, emoji }, context) => {
  const message = await findIngestedMessage(
    discordMessageId,
    context.owner.guildId
  )

  if (!message) return skipped('message_not_ingested')

  const standing = standingReactionsOf(message.id)
  const cleared = await (emoji
    ? standing.where('emoji', '=', renderEmoji(emoji))
    : standing
  ).execute()

  if (cleared.length > 0) {
    await db()
      .insertInto('messageReactionRemovals')
      .values(
        cleared.map((reaction) => ({
          emoji: reaction.emoji,
          id: newId(),
          messageId: message.id,
          reactorDiscordUserId: reaction.reactorDiscordUserId,
        }))
      )
      .execute()
  }

  return {
    clearedReactionCount: cleared.length,
    messageId: message.id,
    outcome: 'recorded' as const,
  }
})

function newestMessageIdOf(eb: ExpressionBuilder<DB, 'channels'>) {
  return eb
    .selectFrom('messages')
    .select('messages.discordMessageId')
    .whereRef('messages.channelId', '=', 'channels.id')
    .orderBy('messages.discordCreatedAt', 'desc')
    .orderBy(sql`cast(messages.discord_message_id as integer)`, 'desc')
    .orderBy('messages.id', 'desc')
    .limit(1)
}

function runCompleted(eb: ExpressionBuilder<DB, 'backfillRuns'>) {
  return eb.exists(
    eb
      .selectFrom('backfillRunCompletions')
      .select('backfillRunCompletions.id')
      .whereRef('backfillRunCompletions.backfillRunId', '=', 'backfillRuns.id')
  )
}

function runWasRefused(eb: ExpressionBuilder<DB, 'backfillRuns'>) {
  return eb.exists(
    eb
      .selectFrom('backfillRunRefusals')
      .select('backfillRunRefusals.id')
      .whereRef('backfillRunRefusals.backfillRunId', '=', 'backfillRuns.id')
  )
}

function newestCompletedBackfillStartOf(eb: ExpressionBuilder<DB, 'channels'>) {
  return eb
    .selectFrom('backfillRuns')
    .select('backfillRuns.createdAt')
    .whereRef('backfillRuns.channelId', '=', 'channels.id')
    .where(runCompleted)
    .orderBy('backfillRuns.createdAt', 'desc')
    .orderBy('backfillRuns.id', 'desc')
    .limit(1)
}

function newestSweepStartVouchingFor({
  backfilledAt,
  channelId,
}: {
  backfilledAt: Expression<string | null>
  channelId: Expression<string>
}) {
  return db()
    .selectFrom('backfillSweepCompletions')
    .innerJoin(
      'backfillSweeps',
      'backfillSweeps.id',
      'backfillSweepCompletions.backfillSweepId'
    )
    .select('backfillSweeps.createdAt')
    .where('backfillSweepCompletions.createdAt', '>', backfilledAt)
    .where(({ eb, exists, not, or, selectFrom }) => {
      const queuedChannels = selectFrom('backfillSweepQueuedChannels')
        .select('backfillSweepQueuedChannels.id')
        .whereRef(
          'backfillSweepQueuedChannels.backfillSweepId',
          '=',
          'backfillSweeps.id'
        )

      return eb.and([
        or([
          eb('backfillSweepCompletions.queuedChannelCount', '=', 0),
          exists(queuedChannels),
        ]),
        not(
          exists(
            queuedChannels.where(
              'backfillSweepQueuedChannels.channelId',
              '=',
              channelId
            )
          )
        ),
        not(
          exists(
            selectFrom('channelArchivings')
              .select('channelArchivings.id')
              .where('channelArchivings.channelId', '=', channelId)
              .whereRef(
                'channelArchivings.createdAt',
                '<=',
                'backfillSweeps.createdAt'
              )
              .where((archiving) =>
                archiving.not(
                  archiving.exists(
                    archiving
                      .selectFrom('channelUnarchivings')
                      .select('channelUnarchivings.id')
                      .where('channelUnarchivings.channelId', '=', channelId)
                      .whereRef(
                        'channelUnarchivings.createdAt',
                        '>',
                        'channelArchivings.createdAt'
                      )
                      .whereRef(
                        'channelUnarchivings.createdAt',
                        '<',
                        'backfillSweeps.createdAt'
                      )
                  )
                )
              )
          )
        ),
      ])
    })
    .orderBy('backfillSweepCompletions.createdAt', 'desc')
    .limit(1)
}

function firstInterruptionSince({
  channelId,
  settledAt,
}: {
  channelId: Expression<string>
  settledAt: Expression<string | null>
}) {
  const connectedBefore = db()
    .selectFrom('gatewayConnections')
    .select(({ fn }) => fn.max('gatewayConnections.createdAt').as('at'))
    .where('gatewayConnections.createdAt', '<', settledAt)

  return db()
    .selectFrom(
      db()
        .selectFrom('gatewayConnections')
        .select(({ fn }) =>
          fn.min<string | null>('gatewayConnections.createdAt').as('at')
        )
        .where('gatewayConnections.createdAt', '>=', settledAt)
        .unionAll(
          db()
            .selectFrom('gatewayDisconnections')
            .select(({ fn }) =>
              fn<string | null>('max', [
                settledAt,
                fn.min('gatewayDisconnections.createdAt'),
              ]).as('at')
            )
            .where('gatewayDisconnections.createdAt', '>=', ({ fn, val }) =>
              fn.coalesce(connectedBefore, val(''))
            )
        )
        .unionAll(
          db()
            .selectFrom('backfillRuns')
            .select(({ fn }) =>
              fn.min<string | null>('backfillRuns.createdAt').as('at')
            )
            .where('backfillRuns.channelId', '=', channelId)
            .where('backfillRuns.createdAt', '>=', settledAt)
            .where(runWasRefused)
        )
        .unionAll(
          db()
            .selectFrom('channelUnarchivings')
            .select(({ fn }) =>
              fn.min<string | null>('channelUnarchivings.createdAt').as('at')
            )
            .where('channelUnarchivings.channelId', '=', channelId)
            .where('channelUnarchivings.createdAt', '>=', settledAt)
        )
        .as('interruptions')
    )
    .select(({ fn }) => fn.min<string | null>('interruptions.at').as('at'))
}

function furthestMessageIdReachedSince(
  eb: ExpressionBuilder<DB, 'channels'>,
  settledAt: Expression<string | null>
) {
  return eb
    .selectFrom('backfillRuns')
    .innerJoin(
      'backfillRunAdvances',
      'backfillRunAdvances.backfillRunId',
      'backfillRuns.id'
    )
    .select(({ cast, fn }) =>
      fn
        .max<number | null>(
          cast('backfillRunAdvances.reachedDiscordMessageId', 'integer')
        )
        .as('reached')
    )
    .whereRef('backfillRuns.channelId', '=', 'channels.id')
    .where('backfillRuns.createdAt', '>=', ({ fn, val }) =>
      fn.coalesce(settledAt, val(''))
    )
}

function backfillCursorOf(eb: ExpressionBuilder<DB, 'channels'>) {
  return db()
    .with(
      (cte) => cte('backfilled').materialized(),
      (qb) =>
        qb.selectNoFrom(newestCompletedBackfillStartOf(eb).as('backfilledAt'))
    )
    .with(
      (cte) => cte('settled').materialized(),
      (qb) =>
        qb.selectFrom('backfilled').select(({ fn, ref }) =>
          fn<string | null>('max', [
            'backfilled.backfilledAt',
            fn.coalesce(
              newestSweepStartVouchingFor({
                backfilledAt: ref('backfilled.backfilledAt'),
                channelId: eb.ref('channels.id'),
              }),
              'backfilled.backfilledAt'
            ),
          ]).as('settledAt')
        )
    )
    .with(
      (cte) => cte('interrupted').materialized(),
      (qb) =>
        qb.selectFrom('settled').select(({ ref }) => [
          'settled.settledAt',
          firstInterruptionSince({
            channelId: eb.ref('channels.id'),
            settledAt: ref('settled.settledAt'),
          }).as('interruptedAt'),
        ])
    )
    .selectFrom('interrupted')
    .select(({ cast, fn, lit, ref }) => {
      const interruptedAt = ref('interrupted.interruptedAt')
      const settledAt = ref('interrupted.settledAt')
      const newestTrustedMessageId = newestMessageIdOf(eb)
        .where(settledAt, 'is not', null)
        .where(({ eb, or }) =>
          or([
            eb(interruptedAt, 'is', null),
            eb('messages.createdAt', '<', interruptedAt),
          ])
        )

      return cast<string>(
        fn('max', [
          fn.coalesce(
            cast<number>(newestTrustedMessageId, 'integer'),
            lit(beforeTheFirstMessage)
          ),
          fn.coalesce(
            furthestMessageIdReachedSince(eb, settledAt),
            lit(beforeTheFirstMessage)
          ),
        ]),
        'text'
      ).as('discordMessageId')
    })
}

function bySnowflake(one: string, other: string) {
  if (BigInt(one) === BigInt(other)) return 0

  return BigInt(one) < BigInt(other) ? -1 : 1
}

function lastMessageOfPage(page: BackfilledMessage[]) {
  return [...page].sort(
    (one, other) =>
      one.discordCreatedAt.localeCompare(other.discordCreatedAt) ||
      bySnowflake(one.discordMessageId, other.discordMessageId)
  )[page.length - 1]
}

type ReadReactions = NonNullable<BackfilledMessage['reactions']>

type BackfillPageContext = {
  backfillRunId: string
  ownerDiscordUserId: string
}

async function insertMessageReactions(
  trx: Transaction<DB>,
  messageId: string,
  reactions: ReadReactions
) {
  const rows = reactions.flatMap(({ emoji, reactorDiscordUserIds }) =>
    reactorDiscordUserIds.map((reactorDiscordUserId) => ({
      emoji: renderEmoji(emoji),
      id: newId(),
      messageId,
      reactorDiscordUserId,
    }))
  )

  if (rows.length === 0) return

  await trx.insertInto('messageReactionAdditions').values(rows).execute()
}

async function insertBookmarkTheOwnerReactedWith(
  trx: Transaction<DB>,
  messageId: string,
  reactions: ReadReactions,
  ownerDiscordUserId: string
) {
  const bookmarked = reactions.some(
    ({ emoji, reactorDiscordUserIds }) =>
      renderEmoji(emoji) === bookmarkReactionEmoji &&
      reactorDiscordUserIds.includes(ownerDiscordUserId)
  )

  if (!bookmarked) return

  await trx
    .insertInto('bookmarkAdditions')
    .values({ id: newId(), messageId, source: 'reaction' })
    .execute()
}

async function storeBackfilledPage(
  channelId: string,
  page: BackfilledMessage[],
  { backfillRunId, ownerDiscordUserId }: BackfillPageContext
) {
  return await db()
    .transaction()
    .execute(async (trx) => {
      let storedMessageCount = 0

      for (const message of page) {
        const member = await findOrCreateMember(trx, message.author)
        const stored = await insertMessageWithFirstRevision(trx, {
          attachments: message.attachments,
          authorMemberId: member.id,
          channelId,
          content: message.content,
          discordCreatedAt: message.discordCreatedAt,
          discordMessageId: message.discordMessageId,
          embeds: message.embeds,
          mentionedDiscordUserIds: message.mentionedDiscordUserIds,
          repliedTo: message.repliedTo,
        })

        if (stored.outcome !== 'recorded') continue

        storedMessageCount += 1

        if (!message.reactions) {
          await trx
            .insertInto('backfillRunUnreadReactions')
            .values({
              backfillRunId,
              id: newId(),
              messageId: stored.messageId,
            })
            .execute()

          continue
        }

        await insertMessageReactions(trx, stored.messageId, message.reactions)
        await insertBookmarkTheOwnerReactedWith(
          trx,
          stored.messageId,
          message.reactions,
          ownerDiscordUserId
        )
      }

      const reachedDiscordMessageId = lastMessageOfPage(page).discordMessageId

      await trx
        .insertInto('backfillRunAdvances')
        .values({ backfillRunId, id: newId(), reachedDiscordMessageId })
        .execute()

      return { reachedDiscordMessageId, storedMessageCount }
    })
}

const runChannelBackfill = applySchema(
  runChannelBackfillSchema,
  backfillContextSchema
)(async ({ channelId, fetchChannelHistory, pageLimit }, context) => {
  const channel = await db()
    .selectFrom('channels')
    .innerJoin('guilds', 'guilds.id', 'channels.guildId')
    .select(['channels.discordChannelId', 'channels.id'])
    .where('channels.id', '=', channelId)
    .where('guilds.discordGuildId', '=', context.owner.guildId)
    .executeTakeFirst()

  if (!channel) {
    throw new InputError(
      'No channel with that id has been ingested. List the channels to pick one.',
      ['channelId']
    )
  }

  const run = await db()
    .insertInto('backfillRuns')
    .values({ channelId: channel.id, id: newId() })
    .returning('id')
    .executeTakeFirstOrThrow()

  let fetchedMessageCount = 0
  let storedMessageCount = 0
  let reachedTheNewestMessage = false

  try {
    const cursor = await db()
      .selectFrom('channels')
      .select((eb) => backfillCursorOf(eb).as('discordMessageId'))
      .$narrowType<{ discordMessageId: string }>()
      .where('channels.id', '=', channel.id)
      .executeTakeFirstOrThrow()
    let afterDiscordMessageId = cursor.discordMessageId

    for (let page = 0; page < pageLimit; page += 1) {
      const messages = await fetchChannelHistory({
        afterDiscordMessageId,
        discordChannelId: channel.discordChannelId,
        limit: backfillPageSize,
      })

      if (messages.length === 0) {
        reachedTheNewestMessage = true
        break
      }

      const stored = await storeBackfilledPage(channel.id, messages, {
        backfillRunId: run.id,
        ownerDiscordUserId: context.owner.discordUserId,
      })

      fetchedMessageCount += messages.length
      storedMessageCount += stored.storedMessageCount

      await db()
        .insertInto('backfillRunProgress')
        .values({
          backfillRunId: run.id,
          fetchedMessageCount,
          id: newId(),
          storedMessageCount,
        })
        .execute()

      if (stored.reachedDiscordMessageId === afterDiscordMessageId) {
        reachedTheNewestMessage = true
        break
      }

      afterDiscordMessageId = stored.reachedDiscordMessageId

      if (messages.length < backfillPageSize) {
        reachedTheNewestMessage = true
        break
      }
    }
  } catch (error) {
    const wasRefused = error instanceof ChannelHistoryRefusedError

    await db()
      .transaction()
      .execute(async (trx) => {
        await trx
          .insertInto('backfillRunFailures')
          .values({
            backfillRunId: run.id,
            errorMessage:
              error instanceof Error ? error.message : String(error),
            id: newId(),
          })
          .execute()

        if (!wasRefused) return

        await trx
          .insertInto('backfillRunRefusals')
          .values({ backfillRunId: run.id, id: newId() })
          .execute()
      })

    if (!wasRefused) throw error

    return {
      backfillRunId: run.id,
      fetchedMessageCount,
      outcome: 'refused' as const,
      storedMessageCount,
    }
  }

  if (!reachedTheNewestMessage) {
    await db()
      .insertInto('backfillRunFailures')
      .values({
        backfillRunId: run.id,
        errorMessage: pageLimitReachedMessage,
        id: newId(),
      })
      .execute()

    return {
      backfillRunId: run.id,
      fetchedMessageCount,
      outcome: 'stopped_at_the_page_limit' as const,
      storedMessageCount,
    }
  }

  await db()
    .insertInto('backfillRunCompletions')
    .values({
      backfillRunId: run.id,
      fetchedMessageCount,
      id: newId(),
      storedMessageCount,
    })
    .execute()

  return {
    backfillRunId: run.id,
    fetchedMessageCount,
    outcome: 'completed' as const,
    storedMessageCount,
  }
})

function backfillableChannels(guildId: string) {
  return db()
    .selectFrom('channels')
    .innerJoin('guilds', 'guilds.id', 'channels.guildId')
    .select('channels.id')
    .where('guilds.discordGuildId', '=', guildId)
    .where(isNotRemoved)
    .where((eb) =>
      eb.or([
        eb(latestArchivedStateOf(eb), 'is not', 1),
        eb.not(
          eb.exists(
            eb
              .selectFrom('backfillRuns')
              .select('backfillRuns.id')
              .where('backfillRuns.id', '=', newestBackfillRunOf(eb))
              .where('backfillRuns.createdAt', '>', lastArchivedAtOf(eb))
              .where((run) => run.or([runCompleted(run), runWasRefused(run)]))
          )
        ),
      ])
    )
    .orderBy('channels.createdAt', 'asc')
    .orderBy('channels.discordChannelId', 'asc')
    .orderBy('channels.id', 'asc')
}

function newestBackfillRunOf(eb: ExpressionBuilder<DB, 'channels'>) {
  return eb
    .selectFrom('backfillRuns')
    .select('backfillRuns.id')
    .whereRef('backfillRuns.channelId', '=', 'channels.id')
    .orderBy('backfillRuns.createdAt', 'desc')
    .orderBy('backfillRuns.id', 'desc')
    .limit(1)
}

function ingestedChannelsAmong(
  database: Kysely<DB>,
  discordChannelIds: string[],
  guildId: string
) {
  return database
    .selectFrom('channels')
    .innerJoin('guilds', 'guilds.id', 'channels.guildId')
    .select('channels.id')
    .where('channels.discordChannelId', 'in', discordChannelIds)
    .where('guilds.discordGuildId', '=', guildId)
    .where(isNotRemoved)
}

const listChannelsMissingHistory = applySchema(
  listChannelsMissingHistorySchema,
  ingestionContextSchema
)(
  async ({ discordChannelIds }, context) =>
    await ingestedChannelsAmong(db(), discordChannelIds, context.owner.guildId)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('backfillRuns')
              .select('backfillRuns.id')
              .where('backfillRuns.id', '=', newestBackfillRunOf(eb))
              .where(runCompleted)
              .where((run) =>
                run.not(
                  run.exists(
                    run
                      .selectFrom('channelUnarchivings')
                      .select('channelUnarchivings.id')
                      .whereRef(
                        'channelUnarchivings.channelId',
                        '=',
                        'backfillRuns.channelId'
                      )
                      .whereRef(
                        'channelUnarchivings.createdAt',
                        '>=',
                        'backfillRuns.createdAt'
                      )
                  )
                )
              )
          )
        )
      )
      .execute()
)

const recordHiddenChannels = applySchema(
  recordHiddenChannelsSchema,
  ingestionContextSchema
)(
  async ({ discordChannelIds }, context) =>
    await db()
      .transaction()
      .execute(async (trx) => {
        const channels = await ingestedChannelsAmong(
          trx,
          discordChannelIds,
          context.owner.guildId
        )
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('backfillRuns')
                  .select('backfillRuns.id')
                  .where('backfillRuns.id', '=', newestBackfillRunOf(eb))
                  .where(runWasRefused)
              )
            )
          )
          .execute()
        const runs = channels.map((channel) => ({
          channelId: channel.id,
          id: newId(),
        }))

        if (runs.length === 0) return { channelIds: [] }

        await trx.insertInto('backfillRuns').values(runs).execute()
        await trx
          .insertInto('backfillRunFailures')
          .values(
            runs.map((run) => ({
              backfillRunId: run.id,
              errorMessage: 'Discord hid the channel from the bot',
              id: newId(),
            }))
          )
          .execute()
        await trx
          .insertInto('backfillRunRefusals')
          .values(runs.map((run) => ({ backfillRunId: run.id, id: newId() })))
          .execute()

        return { channelIds: runs.map((run) => run.channelId) }
      })
)

function upToDateChannelsAmong(lastMessageIds: ChannelLastMessageId[]) {
  return db()
    .selectFrom(
      sql<ChannelLastMessageId>`(
        select
          value ->> 'discordChannelId' as discord_channel_id,
          value ->> 'lastDiscordMessageId' as last_discord_message_id
        from json_each(${JSON.stringify(lastMessageIds)})
      )`.as('listedChannels')
    )
    .innerJoin(
      'channels',
      'channels.discordChannelId',
      'listedChannels.discordChannelId'
    )
    .innerJoin('backfillRunCompletions', (join) =>
      join.on((eb) =>
        eb('backfillRunCompletions.backfillRunId', '=', newestBackfillRunOf(eb))
      )
    )
    .select('channels.id')
    .where((eb) =>
      eb(
        eb.cast<number>(backfillCursorOf(eb), 'integer'),
        '>=',
        eb.fn<number>('max', [
          eb.fn.coalesce(
            eb.cast<number>('listedChannels.lastDiscordMessageId', 'integer'),
            eb.lit(beforeTheFirstMessage)
          ),
          eb.fn.coalesce(
            eb.cast<number>(newestMessageIdOf(eb), 'integer'),
            eb.lit(beforeTheFirstMessage)
          ),
        ])
      )
    )
}

const listBackfillableChannelsSchema = z.object({})

const listBackfillableChannels = applySchema(
  listBackfillableChannelsSchema,
  ingestionContextSchema
)(
  async (_input, context) =>
    await backfillableChannels(context.owner.guildId).execute()
)

const listRefusedArchivedThreadsSchema = z.object({})

const listRefusedArchivedThreads = applySchema(
  listRefusedArchivedThreadsSchema,
  ingestionContextSchema
)(
  async (_input, context) =>
    await db()
      .selectFrom('channels')
      .innerJoin('guilds', 'guilds.id', 'channels.guildId')
      .select('channels.id')
      .where('guilds.discordGuildId', '=', context.owner.guildId)
      .where(isNotRemoved)
      .where(latestArchivedStateOf, '=', 1)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('backfillRuns')
            .select('backfillRuns.id')
            .where('backfillRuns.id', '=', newestBackfillRunOf(eb))
            .where('backfillRuns.createdAt', '>', lastArchivedAtOf(eb))
            .where(runWasRefused)
        )
      )
      .orderBy('channels.createdAt', 'asc')
      .orderBy('channels.id', 'asc')
      .execute()
)

const runBackfillSweep = applySchema(
  runBackfillSweepSchema,
  ingestionContextSchema
)(async ({ fetchLastMessageIds }, context) => {
  const sweep = await db()
    .insertInto('backfillSweeps')
    .values({ id: newId() })
    .returning('id')
    .executeTakeFirstOrThrow()

  try {
    const lastMessageIds = await fetchLastMessageIds()
    const channels = await backfillableChannels(context.owner.guildId)
      .select((eb) =>
        eb('channels.id', 'in', upToDateChannelsAmong(lastMessageIds)).as(
          'isUpToDate'
        )
      )
      .execute()
    const channelIds = channels
      .filter((channel) => !channel.isUpToDate)
      .map((channel) => channel.id)

    await db()
      .transaction()
      .execute(async (trx) => {
        await trx
          .insertInto('backfillSweepCompletions')
          .values({
            backfillSweepId: sweep.id,
            checkedChannelCount: channels.length,
            id: newId(),
            queuedChannelCount: channelIds.length,
          })
          .execute()

        if (channelIds.length === 0) return

        await trx
          .insertInto('backfillSweepQueuedChannels')
          .values(
            channelIds.map((channelId) => ({
              backfillSweepId: sweep.id,
              channelId,
              id: newId(),
            }))
          )
          .execute()
      })

    return {
      backfillSweepId: sweep.id,
      channelIds,
      outcome: 'completed' as const,
    }
  } catch (error) {
    await db()
      .insertInto('backfillSweepFailures')
      .values({
        backfillSweepId: sweep.id,
        errorMessage: error instanceof Error ? error.message : String(error),
        id: newId(),
      })
      .execute()

    const channels = await fromSuccess(listBackfillableChannels)({}, context)

    return {
      backfillSweepId: sweep.id,
      channelIds: channels.map((channel) => channel.id),
      outcome: 'failed' as const,
    }
  }
})

const backfillChannel = makeJob(
  'backfillChannel',
  async ({
    channelId,
    fetchChannelHistory,
    isChannelGone,
  }: {
    channelId: string
    fetchChannelHistory: FetchChannelHistory
    isChannelGone: IsChannelGone
  }) => {
    const { outcome } = await fromSuccess(runChannelBackfill)(
      { channelId, fetchChannelHistory },
      ownerContext()
    )

    if (outcome === 'refused') {
      await fromSuccess(recordChannelRemovalIfGone)(
        { channelId, isChannelGone },
        ownerContext()
      )
    }

    if (outcome === 'stopped_at_the_page_limit') {
      backfillChannel.enqueue({ channelId, fetchChannelHistory, isChannelGone })
    }
  },
  { dedupe: ({ channelId }) => channelId }
)

const recordRemovalsOfGoneThreads = makeJob(
  'recordRemovalsOfGoneThreads',
  async ({
    channelIds: [channelId, ...waitingChannelIds],
    isChannelGone,
  }: {
    channelIds: string[]
    isChannelGone: IsChannelGone
  }) => {
    await fromSuccess(recordChannelRemovalIfGone)(
      { channelId, isChannelGone },
      ownerContext()
    )

    if (waitingChannelIds.length === 0) return

    recordRemovalsOfGoneThreads.enqueue({
      channelIds: waitingChannelIds,
      isChannelGone,
    })
  },
  { dedupe: true }
)

const backfillIngestedChannels = makeJob(
  'backfillIngestedChannels',
  async ({
    fetchChannelHistory,
    fetchLastMessageIds,
    isChannelGone,
  }: {
    fetchChannelHistory: FetchChannelHistory
    fetchLastMessageIds: FetchLastMessageIds
    isChannelGone: IsChannelGone
  }) => {
    const { channelIds, outcome } = await fromSuccess(runBackfillSweep)(
      { fetchLastMessageIds },
      ownerContext()
    )

    for (const channelId of channelIds) {
      backfillChannel.enqueue({ channelId, fetchChannelHistory, isChannelGone })
    }

    if (outcome === 'failed') return

    const refusedThreads = await fromSuccess(listRefusedArchivedThreads)(
      {},
      ownerContext()
    )

    if (refusedThreads.length === 0) return

    recordRemovalsOfGoneThreads.enqueue({
      channelIds: refusedThreads.map((thread) => thread.id),
      isChannelGone,
    })
  },
  { dedupe: true }
)

export {
  backfillChannel,
  backfillIngestedChannels,
  listBackfillableChannels,
  listBackfillableChannelsSchema,
  listChannelsMissingHistory,
  listChannelsMissingHistorySchema,
  listRefusedArchivedThreads,
  listRefusedArchivedThreadsSchema,
  reconcileThreadArchivings,
  reconcileThreadArchivingsSchema,
  recordChannelArchiving,
  recordChannelArchivingSchema,
  recordChannelRemoval,
  recordChannelRemovalIfGone,
  recordChannelRemovalIfGoneSchema,
  recordChannelRemovalSchema,
  recordChannelSnapshot,
  recordChannelSnapshotSchema,
  recordChannelUnarchiving,
  recordChannelUnarchivingSchema,
  recordGatewayConnection,
  recordGatewayConnectionSchema,
  recordGatewayDisconnection,
  recordGatewayDisconnectionSchema,
  recordGatewayHeartbeat,
  recordGatewayHeartbeatSchema,
  recordGatewayIdentification,
  recordGatewayIdentificationSchema,
  recordHiddenChannels,
  recordHiddenChannelsSchema,
  recordIncomingMessage,
  recordIncomingMessageSchema,
  recordMessageDeletion,
  recordMessageDeletionSchema,
  recordMessageEdit,
  recordMessageEditSchema,
  recordMessageReaction,
  recordMessageReactionClearing,
  recordMessageReactionClearingSchema,
  recordMessageReactionRemoval,
  recordMessageReactionSchema,
  recordOwnerBookmarkReaction,
  recordOwnerBookmarkReactionClearing,
  recordOwnerBookmarkReactionRemoval,
  recordRemovalsOfGoneThreads,
  runBackfillSweep,
  runBackfillSweepSchema,
  runChannelBackfill,
  runChannelBackfillSchema,
}
