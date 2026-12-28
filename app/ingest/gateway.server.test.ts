import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { fromSuccess } from 'composable-functions'
import {
  ChannelType,
  Client,
  Collection,
  DiscordAPIError,
  Events,
  GatewayDispatchEvents,
  HTTPError,
  type Message,
  MessageFlags,
  MessageReferenceType,
  MessageType,
  ReactionType,
  Routes,
} from 'discord.js'
import { sql } from 'kysely'
import { ownerContext } from '~/business/auth.server'
import {
  type BackfilledMessage,
  ChannelHistoryRefusedError,
  gatewayHeartbeatIntervalMinutes,
  gatewaySilenceThresholdMinutes,
} from '~/business/ingestion.common'
import {
  backfillIngestedChannels,
  runChannelBackfill,
} from '~/business/ingestion.server'
import { env } from '~/env.server'
import { newId } from '~/framework/db.server'
import { makeJob, makeSchedulerRunner } from '~/framework/scheduler.server'
import { createChannel, createMessage } from '~/test/fixtures'
import { db, describe, expect, it, vi } from '~/test/prelude'
import {
  type ObservedChannel,
  handleChannelRemoval,
  handleChannelSnapshot,
  handleGatewayConnected,
  handleGatewayDisconnected,
  handleGatewayHeartbeat,
  handleGatewayIdentified,
  handleIncomingMessage,
  handleMessageDeletion,
  handleMessageEdit,
  handleReactionAdded,
  handleReactionRemoved,
  handleReactionsCleared,
  makeChannelGoneChecker,
  makeChannelHistoryFetcher,
  makeLastMessageIdsFetcher,
  observeReactions,
  registerGatewayListeners,
  startGatewayHeartbeat,
} from './gateway.server'

function deferred() {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise
  })

  return { promise, resolve }
}

const quietDiscord = {
  fetchChannelHistory: async () => [],
  fetchLastMessageIds: async () => [],
  isChannelGone: async () => false,
}

const configuredGuildId = ownerContext().owner.guildId
const configuredOwnerId = ownerContext().owner.discordUserId

async function configuredGuild() {
  await db()
    .insertInto('guilds')
    .values({ discordGuildId: configuredGuildId, id: newId() })
    .onConflict((oc) => oc.doNothing())
    .execute()

  return await db()
    .selectFrom('guilds')
    .selectAll()
    .where('discordGuildId', '=', configuredGuildId)
    .executeTakeFirstOrThrow()
}

function observedChannel(
  overrides: Partial<ObservedChannel> = {}
): ObservedChannel {
  return {
    category: `category-${randomUUID()}`,
    discordChannelId: randomUUID(),
    discordGuildId: configuredGuildId,
    isThread: false,
    name: `channel-${randomUUID()}`,
    position: 1,
    topic: `topic-${randomUUID()}`,
    ...overrides,
  }
}

function observedMessage(
  channel: ObservedChannel,
  mentionedDiscordUserIds: string[] = []
) {
  return {
    author: {
      discordUserId: randomUUID(),
      displayName: `display-name-${randomUUID()}`,
      username: `username-${randomUUID()}`,
    },
    channel,
    content: `content-${randomUUID()}`,
    discordCreatedAt: '2026-07-30T11:00:00.000Z',
    discordMessageId: randomUUID(),
    mentionedDiscordUserIds,
  }
}

function storedMessage(discordMessageId: string) {
  return db()
    .selectFrom('messages')
    .selectAll()
    .where('discordMessageId', '=', discordMessageId)
    .executeTakeFirst()
}

async function ingest(message: ReturnType<typeof observedMessage>) {
  const result = await handleIncomingMessage(message)

  if (!result?.success)
    throw new Error('the fake gateway feed failed to ingest')

  return result.data
}

async function react(reaction: Parameters<typeof handleReactionAdded>[0]) {
  const result = await handleReactionAdded(reaction)

  if (!result?.bookmark.success || !result.reaction.success)
    throw new Error('the fake gateway feed failed to record the reaction')
}

async function removeReaction(
  reaction: Parameters<typeof handleReactionRemoved>[0]
) {
  const result = await handleReactionRemoved(reaction)

  if (!result?.bookmark.success || !result.reaction.success)
    throw new Error(
      'the fake gateway feed failed to record the reaction removal'
    )
}

async function clearReactions(
  clearing: Parameters<typeof handleReactionsCleared>[0]
) {
  const result = await handleReactionsCleared(clearing)

  if (!result?.bookmark.success || !result.reactions.success)
    throw new Error(
      'the fake gateway feed failed to record the reaction clearing'
    )
}

describe('handleIncomingMessage', () => {
  it('records a message posted in the configured server', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())

    await ingest(message)

    const stored = await storedMessage(message.discordMessageId)

    expect(stored).toBeDefined()
  })

  it('ignores a message posted in another server', async () => {
    const message = observedMessage(
      observedChannel({ discordGuildId: randomUUID() })
    )

    const result = await handleIncomingMessage(message)

    expect(result).toBeUndefined()
    expect(await storedMessage(message.discordMessageId)).toBeUndefined()
  })
})

describe('handleMessageEdit', () => {
  it('records the edited snapshot of an ingested message', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)

    await handleMessageEdit({
      attachments: [],
      content: 'the corrected wording',
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      embeds: [],
      mentionedDiscordUserIds: [],
    })

    const revisions = await db()
      .selectFrom('messageRevisions')
      .select('content')
      .where('messageId', '=', ingested.messageId)
      .execute()

    expect(revisions).toHaveLength(2)
    expect(revisions.map((revision) => revision.content)).toContain(
      'the corrected wording'
    )
  })
})

describe('handleMessageDeletion', () => {
  it('records the deletion of an ingested message', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)

    await handleMessageDeletion({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
    })

    const deletions = await db()
      .selectFrom('messageDeletions')
      .selectAll()
      .where('messageId', '=', ingested.messageId)
      .execute()

    expect(deletions).toHaveLength(1)
  })
})

function channelArchivingsOf(discordChannelId: string) {
  return db()
    .selectFrom('channelArchivings')
    .innerJoin('channels', 'channels.id', 'channelArchivings.channelId')
    .selectAll('channelArchivings')
    .where('channels.discordChannelId', '=', discordChannelId)
    .execute()
}

function channelUnarchivingsOf(discordChannelId: string) {
  return db()
    .selectFrom('channelUnarchivings')
    .innerJoin('channels', 'channels.id', 'channelUnarchivings.channelId')
    .selectAll('channelUnarchivings')
    .where('channels.discordChannelId', '=', discordChannelId)
    .execute()
}

describe('handleChannelSnapshot', () => {
  it('records that Discord archived a thread the bot watches', async () => {
    await configuredGuild()
    const thread = observedChannel({ isThread: true })

    await handleChannelSnapshot(thread)
    await handleChannelSnapshot({ ...thread, archived: true })

    expect(await channelArchivingsOf(thread.discordChannelId)).toHaveLength(1)
  })

  it('records the revival when an archived thread reports itself active', async () => {
    await configuredGuild()
    const thread = observedChannel({ archived: true, isThread: true })

    await handleChannelSnapshot(thread)
    await handleChannelSnapshot({ ...thread, archived: false })

    expect(await channelUnarchivingsOf(thread.discordChannelId)).toHaveLength(1)
  })

  it('records no archived state for a channel Discord says nothing about', async () => {
    await configuredGuild()
    const channel = observedChannel()

    await handleChannelSnapshot(channel)

    expect(await channelArchivingsOf(channel.discordChannelId)).toHaveLength(0)
    expect(await channelUnarchivingsOf(channel.discordChannelId)).toHaveLength(
      0
    )
  })
})

function removalsOf(channel: ObservedChannel) {
  return db()
    .selectFrom('channelRemovals')
    .innerJoin('channels', 'channels.id', 'channelRemovals.channelId')
    .select('channelRemovals.id')
    .where('channels.discordChannelId', '=', channel.discordChannelId)
    .execute()
}

describe('handleChannelRemoval', () => {
  it('records that a channel is gone from the server', async () => {
    await configuredGuild()
    const channel = observedChannel()

    await ingest(observedMessage(channel))
    await handleChannelRemoval(channel)

    expect(await removalsOf(channel)).toHaveLength(1)
  })
})

describe('handleReactionAdded', () => {
  it('bookmarks the message when the owner reacts with the bookmark emoji', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)

    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🔖' },
      reactorDiscordUserId: configuredOwnerId,
    })

    const additions = await db()
      .selectFrom('bookmarkAdditions')
      .selectAll()
      .where('messageId', '=', ingested.messageId)
      .execute()

    expect(additions).toHaveLength(1)
    expect(additions[0].source).toBe('reaction')
  })

  it('bookmarks nothing when a teammate reacts with the bookmark emoji, and still records the reaction', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)
    const teammate = randomUUID()

    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🔖' },
      reactorDiscordUserId: teammate,
    })

    const additions = await db()
      .selectFrom('bookmarkAdditions')
      .selectAll()
      .where('messageId', '=', ingested.messageId)
      .execute()

    expect(additions).toHaveLength(0)
    expect(await reactionsOf(ingested.messageId)).toEqual([
      { emoji: '🔖', reactorDiscordUserId: teammate },
    ])
  })

  it('records a reaction nobody would bookmark with', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)
    const teammate = randomUUID()

    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '👍' },
      reactorDiscordUserId: teammate,
    })

    expect(
      await db()
        .selectFrom('bookmarkAdditions')
        .selectAll()
        .where('messageId', '=', ingested.messageId)
        .execute()
    ).toHaveLength(0)
    expect(await reactionsOf(ingested.messageId)).toEqual([
      { emoji: '👍', reactorDiscordUserId: teammate },
    ])
  })
})

describe('handleReactionRemoved', () => {
  it('removes the bookmark when the owner takes the reaction back', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)

    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🔖' },
      reactorDiscordUserId: configuredOwnerId,
    })
    await removeReaction({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🔖' },
      reactorDiscordUserId: configuredOwnerId,
    })

    const removals = await db()
      .selectFrom('bookmarkRemovals')
      .selectAll()
      .where('messageId', '=', ingested.messageId)
      .execute()

    expect(removals).toHaveLength(1)
  })

  it('records the reaction leaving the message, whoever took it back', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)
    const teammate = randomUUID()

    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🎉' },
      reactorDiscordUserId: teammate,
    })
    await removeReaction({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🎉' },
      reactorDiscordUserId: teammate,
    })

    expect(await reactionRemovalsOf(ingested.messageId)).toEqual([
      { emoji: '🎉', reactorDiscordUserId: teammate },
    ])
  })
})

describe('handleReactionsCleared', () => {
  it('takes every standing reaction off the message', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)
    const cheering = randomUUID()
    const agreeing = randomUUID()

    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🎉' },
      reactorDiscordUserId: cheering,
    })
    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '👍' },
      reactorDiscordUserId: agreeing,
    })

    await clearReactions({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
    })

    expect(await reactionRemovalsOf(ingested.messageId)).toEqual([
      { emoji: '🎉', reactorDiscordUserId: cheering },
      { emoji: '👍', reactorDiscordUserId: agreeing },
    ])
  })

  it('takes only the named emoji off when Discord clears one of them', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)
    const cheering = randomUUID()
    const agreeing = randomUUID()

    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🎉' },
      reactorDiscordUserId: cheering,
    })
    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '👍' },
      reactorDiscordUserId: agreeing,
    })

    await clearReactions({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🎉' },
    })

    expect(await reactionRemovalsOf(ingested.messageId)).toEqual([
      { emoji: '🎉', reactorDiscordUserId: cheering },
    ])
  })

  it('takes the bookmark off before the clearing wipes the reaction that made it', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)

    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🔖' },
      reactorDiscordUserId: configuredOwnerId,
    })

    await clearReactions({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
    })

    const removals = await bookmarkRemovalsOf(ingested.messageId)

    expect(removals).toHaveLength(1)
    expect(removals[0].source).toBe('reaction')
    expect(await reactionRemovalsOf(ingested.messageId)).toEqual([
      { emoji: '🔖', reactorDiscordUserId: configuredOwnerId },
    ])
  })

  it('takes the bookmark off when Discord clears the bookmark emoji alone', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)

    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🔖' },
      reactorDiscordUserId: configuredOwnerId,
    })

    await clearReactions({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🔖' },
    })

    expect(await bookmarkRemovalsOf(ingested.messageId)).toHaveLength(1)
  })

  it('leaves the bookmark standing when Discord clears another emoji', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)

    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🔖' },
      reactorDiscordUserId: configuredOwnerId,
    })
    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🎉' },
      reactorDiscordUserId: randomUUID(),
    })

    await clearReactions({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🎉' },
    })

    expect(await bookmarkRemovalsOf(ingested.messageId)).toHaveLength(0)
  })

  it('leaves the bookmark alone when the owner had already taken the reaction back', async () => {
    await configuredGuild()
    const message = observedMessage(observedChannel())
    const ingested = await ingest(message)

    await react({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🔖' },
      reactorDiscordUserId: configuredOwnerId,
    })
    await removeReaction({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
      emoji: { name: '🔖' },
      reactorDiscordUserId: configuredOwnerId,
    })

    await clearReactions({
      discordGuildId: configuredGuildId,
      discordMessageId: message.discordMessageId,
    })

    expect(await bookmarkRemovalsOf(ingested.messageId)).toHaveLength(1)
  })
})

const activeThreadsUnknown = async () => undefined

const daemonStopped = 'the daemon stopped'

function stoppableDaemon(whenItStops = () => {}) {
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    whenItStops()
    throw new Error(daemonStopped)
  })
  const report = vi.spyOn(console, 'error').mockImplementation(() => {})

  return {
    exit,
    report,
    restore: () => {
      exit.mockRestore()
      report.mockRestore()
    },
  }
}

async function whileTheStoreRefuses(table: string, act: () => Promise<void>) {
  await sql`
    create trigger refuse_the_write before insert on ${sql.table(table)}
    begin select raise(abort, 'database or disk is full'); end
  `.execute(db())

  try {
    await act()
  } finally {
    await sql`drop trigger refuse_the_write`.execute(db())
  }
}

function isSafelyStored(discordMessageId: string) {
  const store = new Database(env().databasePath, { readonly: true })

  try {
    return (
      store
        .prepare('select 1 from messages where discord_message_id = ?')
        .get(discordMessageId) !== undefined
    )
  } finally {
    store.close()
  }
}

describe('handleGatewayConnected', () => {
  it('records the link, snapshots what it can see and asks for a backfill', async () => {
    await configuredGuild()
    const channel = observedChannel()
    const channelOfAnotherServer = observedChannel({
      discordGuildId: randomUUID(),
    })
    const enqueue = vi
      .spyOn(backfillIngestedChannels, 'enqueue')
      .mockImplementation(() => {})

    const { gatewayConnectionId } = await handleGatewayConnected({
      fetchActiveThreadDiscordChannelIds: activeThreadsUnknown,
      observeChannels: () => [channel, channelOfAnotherServer],
      ...quietDiscord,
    })

    const connections = await db()
      .selectFrom('gatewayConnections')
      .selectAll()
      .where('id', '=', gatewayConnectionId)
      .execute()

    expect(connections).toHaveLength(1)

    const snapshots = await db()
      .selectFrom('channels')
      .selectAll()
      .where('discordChannelId', '=', channel.discordChannelId)
      .execute()

    expect(snapshots).toHaveLength(1)

    const ignored = await db()
      .selectFrom('channels')
      .selectAll()
      .where('discordChannelId', '=', channelOfAnotherServer.discordChannelId)
      .execute()

    expect(ignored).toHaveLength(0)
    expect(enqueue).toHaveBeenCalledWith(quietDiscord)

    enqueue.mockRestore()
  })

  it('archives the threads the server no longer lists as active before the sweep', async () => {
    await configuredGuild()
    const thread = observedChannel({ isThread: true })

    await handleChannelSnapshot(thread)

    const enqueue = vi
      .spyOn(backfillIngestedChannels, 'enqueue')
      .mockImplementation(() => {
        throw new Error('the sweep was asked for')
      })

    await expect(
      handleGatewayConnected({
        fetchActiveThreadDiscordChannelIds: async () => [],
        observeChannels: () => [],
        ...quietDiscord,
      })
    ).rejects.toThrow('the sweep was asked for')

    expect(await channelArchivingsOf(thread.discordChannelId)).toHaveLength(1)

    enqueue.mockRestore()
  })

  it('stops the daemon before anything else when the store refuses the connection', async () => {
    await configuredGuild()
    const enqueue = vi
      .spyOn(backfillIngestedChannels, 'enqueue')
      .mockImplementation(() => {})
    const daemon = stoppableDaemon()
    const fetchActiveThreadDiscordChannelIds = vi.fn(activeThreadsUnknown)
    const identificationsBefore =
      await gatewayIdentificationsOfTheConfiguredGuild()

    await whileTheStoreRefuses('gateway_connections', async () => {
      await expect(
        handleGatewayConnected({
          botDiscordUserId: randomUUID(),
          fetchActiveThreadDiscordChannelIds,
          observeChannels: () => [],
          ...quietDiscord,
        })
      ).rejects.toThrow(daemonStopped)
    })

    expect(daemon.exit.mock.calls).toEqual([[1]])
    expect(daemon.report.mock.calls).toEqual([
      [
        expect.stringMatching(
          /^The bot connected to Discord, .*the ingest daemon is stopping/
        ),
        expect.objectContaining({ message: 'database or disk is full' }),
      ],
    ])
    expect(enqueue).not.toHaveBeenCalled()
    expect(fetchActiveThreadDiscordChannelIds).not.toHaveBeenCalled()
    expect(await gatewayIdentificationsOfTheConfiguredGuild()).toHaveLength(
      identificationsBefore.length
    )

    daemon.restore()
    enqueue.mockRestore()
  })

  it.each(['gateway_identifications', 'channels', 'channel_archivings'])(
    'keeps the daemon running and still sweeps when the store refuses a later write to %s',
    async (table) => {
      await configuredGuild()
      const thread = observedChannel({ isThread: true })
      const enqueue = vi
        .spyOn(backfillIngestedChannels, 'enqueue')
        .mockImplementation(() => {})
      const daemon = stoppableDaemon()

      await handleChannelSnapshot(thread)
      await whileTheStoreRefuses(table, async () => {
        await handleGatewayConnected({
          botDiscordUserId: randomUUID(),
          fetchActiveThreadDiscordChannelIds: async () => [],
          observeChannels: () => [observedChannel()],
          ...quietDiscord,
        })
      })

      expect(daemon.exit).not.toHaveBeenCalled()
      expect(enqueue).toHaveBeenCalledTimes(1)

      daemon.restore()
      enqueue.mockRestore()
    }
  )

  it('still sweeps and marks nothing archived when the active threads are unknown', async () => {
    await configuredGuild()
    const thread = observedChannel({ isThread: true })

    await handleChannelSnapshot(thread)

    const enqueue = vi
      .spyOn(backfillIngestedChannels, 'enqueue')
      .mockImplementation(() => {})

    await handleGatewayConnected({
      fetchActiveThreadDiscordChannelIds: activeThreadsUnknown,
      observeChannels: () => [],
      ...quietDiscord,
    })

    expect(enqueue).toHaveBeenCalledWith(quietDiscord)
    expect(await channelArchivingsOf(thread.discordChannelId)).toHaveLength(0)

    enqueue.mockRestore()
  })
})

function gatewayIdentificationsOfTheConfiguredGuild() {
  return db()
    .selectFrom('gatewayIdentifications')
    .innerJoin('guilds', 'guilds.id', 'gatewayIdentifications.guildId')
    .select('gatewayIdentifications.id')
    .where('guilds.discordGuildId', '=', configuredGuildId)
    .execute()
}

describe('handleGatewayIdentified', () => {
  it('records no bot identity while the client has not said who it is', async () => {
    await configuredGuild()
    const before = await gatewayIdentificationsOfTheConfiguredGuild()

    expect(await handleGatewayIdentified(undefined)).toBeUndefined()
    expect(await gatewayIdentificationsOfTheConfiguredGuild()).toHaveLength(
      before.length
    )
  })
})

type GatewayHandler<Fired = unknown> = (...args: never[]) => Promise<Fired>

async function fire<Fired>(
  handlers: Map<string, GatewayHandler<Fired>[]>,
  event: string,
  ...args: unknown[]
) {
  const fired: Fired[] = []

  for (const handler of handlers.get(event) ?? []) {
    fired.push(await handler(...(args as never[])))
  }

  return fired
}

function deliveredEmbed({
  authorName,
  description,
  fields = [],
  footerText,
  imageUrl,
  thumbnailUrl,
  timestamp,
  title,
  url,
}: {
  authorName?: string
  description?: string
  fields?: { name: string; value: string }[]
  footerText?: string
  imageUrl?: string
  thumbnailUrl?: string
  timestamp?: string
  title?: string
  url?: string
}) {
  return {
    author: authorName ? { name: authorName } : null,
    description: description ?? null,
    fields,
    footer: footerText ? { text: footerText } : null,
    image: imageUrl ? { url: imageUrl } : null,
    thumbnail: thumbnailUrl ? { url: thumbnailUrl } : null,
    timestamp: timestamp ?? null,
    title: title ?? null,
    url: url ?? null,
  }
}

function deliveredMessage({
  attachments = [],
  content = `content-${randomUUID()}`,
  discordMessageId = randomUUID(),
  embeds = [],
  mentions = [],
  reference,
  suppressesEmbeds = false,
  type = MessageType.Default,
}: {
  attachments?: { name: string; size: number; url: string }[]
  content?: string
  discordMessageId?: string
  embeds?: ReturnType<typeof deliveredEmbed>[]
  mentions?: string[]
  reference?: {
    channelId?: string
    guildId?: string
    messageId?: string
    type?: MessageReferenceType
  }
  suppressesEmbeds?: boolean
  type?: MessageType
} = {}) {
  return {
    reference: reference
      ? {
          channelId: reference.channelId,
          guildId: reference.guildId,
          messageId: reference.messageId,
          type: reference.type ?? MessageReferenceType.Default,
        }
      : null,
    type,
    attachments: new Collection(
      attachments.map(({ name, size, url }) => {
        const id = randomUUID()

        return [id, { id, name, size, url }]
      })
    ),
    embeds,
    flags: {
      has: (flag: MessageFlags) =>
        suppressesEmbeds && flag === MessageFlags.SuppressEmbeds,
    },
    author: {
      displayName: `display-name-${randomUUID()}`,
      id: randomUUID(),
      username: `username-${randomUUID()}`,
    },
    channel: {
      guildId: configuredGuildId,
      id: randomUUID(),
      isTextBased: () => true,
      isThread: () => false,
      name: `channel-${randomUUID()}`,
      parent: null,
    },
    content,
    createdAt: new Date('2026-07-30T11:00:00.000Z'),
    guildId: configuredGuildId,
    id: discordMessageId,
    inGuild: () => true,
    mentions: {
      users: new Collection(mentions.map((userId) => [userId, { id: userId }])),
    },
    partial: false,
  }
}

function latestRevisionOf(discordMessageId: string) {
  return db()
    .selectFrom('messages')
    .innerJoin('messageRevisions', 'messageRevisions.messageId', 'messages.id')
    .select('messageRevisions.id')
    .where('messages.discordMessageId', '=', discordMessageId)
    .orderBy('messageRevisions.createdAt', 'desc')
    .orderBy('messageRevisions.id', 'desc')
    .limit(1)
    .executeTakeFirstOrThrow()
}

async function embedsOf(discordMessageId: string) {
  const revision = await latestRevisionOf(discordMessageId)

  return await db()
    .selectFrom('messageRevisionEmbeds')
    .select('content')
    .where('messageRevisionId', '=', revision.id)
    .orderBy('position', 'asc')
    .execute()
    .then((rows) => rows.map((row) => row.content))
}

async function attachmentsOf(discordMessageId: string) {
  const revision = await latestRevisionOf(discordMessageId)

  return await db()
    .selectFrom('messageRevisionAttachments')
    .select(['filename', 'position', 'size', 'url'])
    .where('messageRevisionId', '=', revision.id)
    .orderBy('position', 'asc')
    .execute()
}

function deliveredReaction({
  emoji,
  message,
  partial = false,
}: {
  emoji: { animated?: boolean; id?: string; name?: string | null }
  message: ReturnType<typeof deliveredMessage>
  partial?: boolean
}) {
  return {
    emoji: {
      animated: emoji.animated ?? null,
      id: emoji.id ?? null,
      name: emoji.name ?? null,
    },
    fetch: () => {
      throw new Error('a reaction handler asked Discord for the reaction')
    },
    message,
    partial,
  }
}

function messageIdOf(discordMessageId: string) {
  return db()
    .selectFrom('messages')
    .select('id')
    .where('discordMessageId', '=', discordMessageId)
    .executeTakeFirstOrThrow()
    .then(({ id }) => id)
}

function reactionsOf(messageId: string) {
  return db()
    .selectFrom('messageReactionAdditions')
    .select(['emoji', 'reactorDiscordUserId'])
    .where('messageId', '=', messageId)
    .orderBy('emoji', 'asc')
    .orderBy('reactorDiscordUserId', 'asc')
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

function revisionsOf(discordMessageId: string) {
  return db()
    .selectFrom('messages')
    .innerJoin('messageRevisions', 'messageRevisions.messageId', 'messages.id')
    .select('messageRevisions.id')
    .where('messages.discordMessageId', '=', discordMessageId)
    .execute()
}

function bookmarkRemovalsOf(messageId: string) {
  return db()
    .selectFrom('bookmarkRemovals')
    .select(['id', 'source'])
    .where('messageId', '=', messageId)
    .execute()
}

function mentionedUserIdsOf(discordMessageId: string) {
  return db()
    .selectFrom('messages')
    .innerJoin('messageRevisions', 'messageRevisions.messageId', 'messages.id')
    .innerJoin(
      'messageRevisionUserMentions',
      'messageRevisionUserMentions.messageRevisionId',
      'messageRevisions.id'
    )
    .select('messageRevisionUserMentions.mentionedDiscordUserId')
    .where('messages.discordMessageId', '=', discordMessageId)
    .orderBy('messageRevisions.createdAt', 'desc')
    .orderBy('messageRevisions.id', 'desc')
    .execute()
    .then((rows) => rows.map((row) => row.mentionedDiscordUserId))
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

function fakeGatewayClient<Fired>({
  botDiscordUserId,
  fetchActiveThreads,
  handlers,
}: {
  botDiscordUserId?: string
  fetchActiveThreads: () => Promise<{ threads: Collection<string, unknown> }>
  handlers: Map<string, GatewayHandler<Fired>[]>
}) {
  const on = (event: string, handler: GatewayHandler<Fired>) => {
    handlers.set(event, [...(handlers.get(event) ?? []), handler])
  }

  return {
    channels: { cache: new Collection() },
    guilds: {
      cache: new Collection([
        [configuredGuildId, { channels: { fetchActiveThreads } }],
      ]),
    },
    on,
    user: botDiscordUserId ? { id: botDiscordUserId } : undefined,
    ws: { on },
  } as unknown as Client
}

type RecordedConnection = Awaited<ReturnType<typeof handleGatewayConnected>>
type RecordedDrop = Awaited<ReturnType<typeof handleGatewayDisconnected>>

describe('registerGatewayListeners', () => {
  it('records one connection when a fresh start announces the shard and then the client', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler<RecordedConnection>[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const enqueue = vi
      .spyOn(backfillIngestedChannels, 'enqueue')
      .mockImplementation(() => {})

    registerGatewayListeners(client, quietDiscord)

    const startup = [
      ...(await fire(handlers, Events.ShardReady, 0)),
      ...(await fire(handlers, Events.ClientReady, client)),
    ]

    expect(startup).toHaveLength(1)

    const [connection] = startup

    if (!connection) throw new Error('expected the connection to be recorded')

    expect(
      await db()
        .selectFrom('gatewayConnections')
        .selectAll()
        .where('id', '=', connection.gatewayConnectionId)
        .execute()
    ).toHaveLength(1)
    expect(enqueue).toHaveBeenCalledTimes(1)

    enqueue.mockRestore()
  })

  it('records which bot user the ready shard authenticated as', async () => {
    const guild = await configuredGuild()
    const botDiscordUserId = randomUUID()
    const handlers = new Map<string, GatewayHandler<RecordedConnection>[]>()
    const client = fakeGatewayClient({
      botDiscordUserId,
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const enqueue = vi
      .spyOn(backfillIngestedChannels, 'enqueue')
      .mockImplementation(() => {})

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.ShardReady, 0)

    const identifications = await db()
      .selectFrom('gatewayIdentifications')
      .selectAll()
      .where('botDiscordUserId', '=', botDiscordUserId)
      .execute()

    expect(identifications).toHaveLength(1)
    expect(identifications[0].guildId).toBe(guild.id)

    enqueue.mockRestore()
  })

  it('records the drop when a shard starts reconnecting after a transient close', async () => {
    const handlers = new Map<string, GatewayHandler<RecordedDrop>[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })

    registerGatewayListeners(client, quietDiscord)

    const [drop] = await fire(handlers, Events.ShardReconnecting, 0)

    if (!drop) throw new Error('expected the drop to be recorded')

    expect(
      await db()
        .selectFrom('gatewayDisconnections')
        .selectAll()
        .where('id', '=', drop.gatewayDisconnectionId)
        .execute()
    ).toHaveLength(1)
  })

  it('records the drop when a shard closes for good', async () => {
    const handlers = new Map<string, GatewayHandler<RecordedDrop>[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })

    registerGatewayListeners(client, quietDiscord)

    const [drop] = await fire(
      handlers,
      Events.ShardDisconnect,
      { code: 4004, reason: '', wasClean: true },
      0
    )

    if (!drop) throw new Error('expected the drop to be recorded')

    expect(
      await db()
        .selectFrom('gatewayDisconnections')
        .selectAll()
        .where('id', '=', drop.gatewayDisconnectionId)
        .execute()
    ).toHaveLength(1)
  })

  it('records the connection before it waits for Discord, so a live message never lands ahead of it', async () => {
    await configuredGuild()
    const activeThreads = deferred()
    const handlers = new Map<string, GatewayHandler<RecordedConnection>[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => {
        await activeThreads.promise

        return { threads: new Collection() }
      },
      handlers,
    })
    const enqueue = vi
      .spyOn(backfillIngestedChannels, 'enqueue')
      .mockImplementation(() => {})

    registerGatewayListeners(client, quietDiscord)

    const reconnecting = fire(handlers, Events.ShardReady, 0)
    const live = await handleIncomingMessage(observedMessage(observedChannel()))

    activeThreads.resolve()

    const [connection] = await reconnecting

    if (!connection || !live?.success) {
      throw new Error('expected the connection and the message to be recorded')
    }

    expect(connection.gatewayConnectionId < live.data.messageId).toBe(true)

    enqueue.mockRestore()
  })

  it.each([
    { event: Events.ShardReady, table: 'gateway_connections' },
    { event: Events.ShardResume, table: 'gateway_connections' },
    { event: Events.ShardReconnecting, table: 'gateway_disconnections' },
    { event: Events.ShardDisconnect, table: 'gateway_disconnections' },
  ])(
    'stops the daemon on $event before a message arriving with it is stored, when the store refuses to record it',
    async ({ event, table }) => {
      await configuredGuild()
      const handlers = new Map<string, GatewayHandler<unknown>[]>()
      const client = fakeGatewayClient({
        botDiscordUserId: randomUUID(),
        fetchActiveThreads: async () => ({ threads: new Collection() }),
        handlers,
      })
      const live = deliveredMessage({})
      const storedWhenItStopped: boolean[] = []
      const daemon = stoppableDaemon(() =>
        storedWhenItStopped.push(isSafelyStored(live.id))
      )

      registerGatewayListeners(client, quietDiscord)

      await whileTheStoreRefuses(table, async () => {
        const [recording] = await Promise.allSettled([
          fire(handlers, event, 0),
          fire(handlers, Events.MessageCreate, live),
        ])

        expect(recording.status).toBe('rejected')
      })

      expect(storedWhenItStopped).toEqual([false])
      expect(isSafelyStored(live.id)).toBe(true)

      daemon.restore()
    }
  )

  it.each([
    { arrival: 'before', order: ['update', 'message'] },
    { arrival: 'after', order: ['message', 'update'] },
  ])(
    'records one revival when the thread update arrives $arrival the live message',
    async ({ order }) => {
      await configuredGuild()

      for (const waitsBetweenEvents of [true, false]) {
        const handlers = new Map<string, GatewayHandler<unknown>[]>()
        const client = fakeGatewayClient({
          fetchActiveThreads: async () => ({ threads: new Collection() }),
          handlers,
        })
        const live = deliveredMessage()
        const thread = {
          ...live.channel,
          archived: false,
          isThread: () => true,
        }
        const arrivals: Record<string, () => Promise<unknown>> = {
          message: () =>
            fire(handlers, Events.MessageCreate, { ...live, channel: thread }),
          update: () => fire(handlers, Events.ThreadUpdate, thread, thread),
        }

        registerGatewayListeners(client, quietDiscord)

        await handleChannelSnapshot(
          observedChannel({
            archived: true,
            discordChannelId: thread.id,
            isThread: true,
          })
        )

        const arriving = []

        for (const event of order) {
          const arrival = arrivals[event]()

          if (waitsBetweenEvents) await arrival
          arriving.push(arrival)
        }

        await Promise.all(arriving)

        expect(await storedMessage(live.id)).toBeDefined()
        expect(await channelArchivingsOf(thread.id)).toHaveLength(1)
        expect(await channelUnarchivingsOf(thread.id)).toHaveLength(1)
      }
    }
  )

  it('treats a fresh identify like a resume, so the gaps still close', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const enqueue = vi
      .spyOn(backfillIngestedChannels, 'enqueue')
      .mockImplementation(() => {})

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.ShardReady, client)

    expect(handlers.has(Events.ShardResume)).toBe(true)
    expect(enqueue).toHaveBeenCalledWith(quietDiscord)

    enqueue.mockRestore()
  })

  it('asks Discord what is new when the sweep runs, so a second reconnect while it waits misses nothing', async () => {
    const guild = await configuredGuild()
    const channel = await createChannel({ guildId: guild.id })
    const { discordMessageId } = await createMessage({ channelId: channel.id })
    const missed: BackfilledMessage = {
      attachments: [],
      author: {
        discordUserId: randomUUID(),
        displayName: `display-name-${randomUUID()}`,
        username: `username-${randomUUID()}`,
      },
      content: `content-${randomUUID()}`,
      discordCreatedAt: new Date().toISOString(),
      discordMessageId: (BigInt(discordMessageId) + 1n).toString(),
      embeds: [],
      mentionedDiscordUserIds: [],
      reactions: [],
    }

    await fromSuccess(runChannelBackfill)(
      { channelId: channel.id, fetchChannelHistory: async () => [] },
      ownerContext()
    )

    let lastDiscordMessageId = discordMessageId
    const fetchLastMessageIds = vi.fn(async () => [
      { discordChannelId: channel.discordChannelId, lastDiscordMessageId },
    ])
    const handlers = new Map<string, GatewayHandler[]>()

    registerGatewayListeners(
      fakeGatewayClient({
        fetchActiveThreads: async () => ({ threads: new Collection() }),
        handlers,
      }),
      {
        fetchChannelHistory: async ({ discordChannelId }) =>
          discordChannelId === channel.discordChannelId ? [missed] : [],
        fetchLastMessageIds,
        isChannelGone: async () => false,
      }
    )

    await fire(handlers, Events.ShardResume, 0)
    lastDiscordMessageId = missed.discordMessageId
    await fire(handlers, Events.ShardResume, 0)

    const everyBackfillRan = deferred()
    const afterTheBackfills = makeJob('afterTheBackfills', async () =>
      everyBackfillRan.resolve()
    )
    const afterTheSweep = makeJob('afterTheSweep', async () =>
      afterTheBackfills.enqueue(undefined)
    )
    const runner = makeSchedulerRunner([
      backfillIngestedChannels,
      afterTheSweep,
      afterTheBackfills,
    ])

    afterTheSweep.enqueue(undefined)
    runner.start()
    await everyBackfillRan.promise
    await runner.stop()

    expect(fetchLastMessageIds).toHaveBeenCalledTimes(1)
    expect(
      await db()
        .selectFrom('messages')
        .select('channelId')
        .where('discordMessageId', '=', missed.discordMessageId)
        .execute()
    ).toEqual([{ channelId: channel.id }])
  })

  it('reads the active threads from Discord on every reconnect', async () => {
    await configuredGuild()
    const stillActive = observedChannel({ isThread: true })
    const goneQuiet = observedChannel({ isThread: true })

    await handleChannelSnapshot(stillActive)
    await handleChannelSnapshot(goneQuiet)

    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({
        threads: new Collection([[stillActive.discordChannelId, {}]]),
      }),
      handlers,
    })
    const enqueue = vi
      .spyOn(backfillIngestedChannels, 'enqueue')
      .mockImplementation(() => {})

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.ShardResume, client)

    expect(await channelArchivingsOf(goneQuiet.discordChannelId)).toHaveLength(
      1
    )
    expect(
      await channelArchivingsOf(stillActive.discordChannelId)
    ).toHaveLength(0)

    enqueue.mockRestore()
  })

  it('sweeps without marking anything archived when Discord refuses the active threads', async () => {
    await configuredGuild()
    const thread = observedChannel({ isThread: true })

    await handleChannelSnapshot(thread)

    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => {
        throw new Error('Missing Access')
      },
      handlers,
    })
    const enqueue = vi
      .spyOn(backfillIngestedChannels, 'enqueue')
      .mockImplementation(() => {})

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.ShardReady, client)

    expect(enqueue).toHaveBeenCalledWith(quietDiscord)
    expect(await channelArchivingsOf(thread.discordChannelId)).toHaveLength(0)

    enqueue.mockRestore()
  })

  it('records the users Discord itself says a live message mentions', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const pinged = randomUUID()
    const delivered = deliveredMessage({ mentions: [pinged] })

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)

    expect(await mentionedUserIdsOf(delivered.id)).toEqual([pinged])
  })

  it('reads a live mention set from Discord, never from the message text', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const quoted = randomUUID()
    const delivered = deliveredMessage({
      content: `a reply to <@${quoted}> with the ping suppressed`,
      mentions: [],
    })

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)

    expect(await mentionedUserIdsOf(delivered.id)).toHaveLength(0)
  })

  it('records the whole locator of the message a live reply answers', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const answered = {
      channelId: randomUUID(),
      guildId: configuredGuildId,
      messageId: randomUUID(),
    }
    const delivered = deliveredMessage({
      reference: answered,
      type: MessageType.Reply,
    })

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)

    expect(await replyReferencesOf(delivered.id)).toEqual([
      {
        repliedToDiscordChannelId: answered.channelId,
        repliedToDiscordGuildId: answered.guildId,
        repliedToDiscordMessageId: answered.messageId,
      },
    ])
  })

  it('records no reply reference for a live message that only forwards another', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage({
      reference: {
        channelId: randomUUID(),
        guildId: configuredGuildId,
        messageId: randomUUID(),
        type: MessageReferenceType.Forward,
      },
    })

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)

    expect(await replyReferencesOf(delivered.id)).toHaveLength(0)
  })

  it('records no reply reference for a live reply whose reference names no message', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage({
      reference: { channelId: randomUUID(), guildId: configuredGuildId },
      type: MessageType.Reply,
    })

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)

    expect(await revisionsOf(delivered.id)).toHaveLength(1)
    expect(await replyReferencesOf(delivered.id)).toHaveLength(0)
  })

  it('records what a live message carries in its embeds and attachments', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage({
      attachments: [
        {
          name: 'latency.png',
          size: 51200,
          url: 'https://cdn.example.test/latency.png',
        },
      ],
      content: '',
      embeds: [
        deliveredEmbed({
          description: 'Response times crossed the alert threshold',
          title: 'Checkout latency is high',
        }),
      ],
    })

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)

    expect(await embedsOf(delivered.id)).toEqual([
      'Checkout latency is high\nResponse times crossed the alert threshold',
    ])
    expect(await attachmentsOf(delivered.id)).toEqual([
      {
        filename: 'latency.png',
        position: 0,
        size: 51200,
        url: 'https://cdn.example.test/latency.png',
      },
    ])
  })

  it('records both files of a message that attached the same filename twice', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage({
      attachments: [
        {
          name: 'screenshot.png',
          size: 12000,
          url: 'https://cdn.example.test/before/screenshot.png',
        },
        {
          name: 'screenshot.png',
          size: 13500,
          url: 'https://cdn.example.test/after/screenshot.png',
        },
      ],
      content: 'before and after',
    })

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)

    expect(await attachmentsOf(delivered.id)).toEqual([
      {
        filename: 'screenshot.png',
        position: 0,
        size: 12000,
        url: 'https://cdn.example.test/before/screenshot.png',
      },
      {
        filename: 'screenshot.png',
        position: 1,
        size: 13500,
        url: 'https://cdn.example.test/after/screenshot.png',
      },
    ])
  })

  it('records nothing for the embeds Discord was told to suppress', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage({
      content: 'a link nobody wants previewed',
      embeds: [deliveredEmbed({ title: 'The preview Discord hid' })],
      suppressesEmbeds: true,
    })

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)

    expect(await embedsOf(delivered.id)).toHaveLength(0)
  })

  it('records the preview and the files an edit brought with it', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage({ content: 'the decision log moved' })

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)

    expect(await embedsOf(delivered.id)).toHaveLength(0)

    await fire(
      handlers,
      Events.MessageUpdate,
      delivered,
      deliveredMessage({
        attachments: [
          {
            name: 'decisions.pdf',
            size: 8400,
            url: 'https://cdn.example.test/decisions.pdf',
          },
        ],
        content: 'the decision log moved to https://handbook.example.test',
        discordMessageId: delivered.id,
        embeds: [
          deliveredEmbed({
            description: 'Every decision the team agreed to keep.',
            title: 'Decisions',
          }),
        ],
      })
    )

    expect(await embedsOf(delivered.id)).toEqual([
      'Decisions\nEvery decision the team agreed to keep.',
    ])
    expect(await attachmentsOf(delivered.id)).toEqual([
      {
        filename: 'decisions.pdf',
        position: 0,
        size: 8400,
        url: 'https://cdn.example.test/decisions.pdf',
      },
    ])
  })

  it('records the mention set Discord stamped on an edited message', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const pinged = randomUUID()
    const delivered = deliveredMessage({ mentions: [] })

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)
    await fire(
      handlers,
      Events.MessageUpdate,
      delivered,
      deliveredMessage({
        content: 'now it pings somebody',
        discordMessageId: delivered.id,
        mentions: [pinged],
      })
    )

    expect(await mentionedUserIdsOf(delivered.id)).toEqual([pinged])
  })

  it('keeps every part of a custom emoji Discord delivers, animated or not', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage()
    const shipping = randomUUID()
    const partying = randomUUID()

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)
    await fire(
      handlers,
      Events.MessageReactionAdd,
      deliveredReaction({
        emoji: { id: '1234567890123456789', name: 'shipit' },
        message: delivered,
      }),
      { id: shipping }
    )
    await fire(
      handlers,
      Events.MessageReactionAdd,
      deliveredReaction({
        emoji: { animated: true, id: '9876543210987654321', name: 'party' },
        message: delivered,
      }),
      { id: partying }
    )

    expect(await reactionsOf(await messageIdOf(delivered.id))).toEqual([
      {
        emoji: 'a:party:9876543210987654321',
        reactorDiscordUserId: partying,
      },
      {
        emoji: 'shipit:1234567890123456789',
        reactorDiscordUserId: shipping,
      },
    ])
  })

  it('takes every reaction off a message Discord cleared', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage()
    const cheering = randomUUID()

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)
    await fire(
      handlers,
      Events.MessageReactionAdd,
      deliveredReaction({ emoji: { name: '🎉' }, message: delivered }),
      { id: cheering }
    )
    await fire(handlers, Events.MessageReactionRemoveAll, delivered)

    expect(await reactionRemovalsOf(await messageIdOf(delivered.id))).toEqual([
      { emoji: '🎉', reactorDiscordUserId: cheering },
    ])
  })

  it('takes only the cleared emoji off when Discord clears one of them', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage()
    const cheering = randomUUID()
    const agreeing = randomUUID()

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)
    await fire(
      handlers,
      Events.MessageReactionAdd,
      deliveredReaction({ emoji: { name: '🎉' }, message: delivered }),
      { id: cheering }
    )
    await fire(
      handlers,
      Events.MessageReactionAdd,
      deliveredReaction({ emoji: { name: '👍' }, message: delivered }),
      { id: agreeing }
    )
    await fire(
      handlers,
      Events.MessageReactionRemoveEmoji,
      deliveredReaction({
        emoji: { name: '🎉' },
        message: delivered,
        partial: true,
      })
    )

    expect(await reactionRemovalsOf(await messageIdOf(delivered.id))).toEqual([
      { emoji: '🎉', reactorDiscordUserId: cheering },
    ])
  })

  it('records a reaction on a message it never cached, without asking Discord for it', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage()
    const agreeing = randomUUID()

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)
    await fire(
      handlers,
      Events.MessageReactionAdd,
      deliveredReaction({
        emoji: { name: '👍' },
        message: delivered,
        partial: true,
      }),
      { id: agreeing }
    )

    expect(await reactionsOf(await messageIdOf(delivered.id))).toEqual([
      { emoji: '👍', reactorDiscordUserId: agreeing },
    ])
  })

  it('records a reaction taken back off a message it never cached, without asking Discord for it', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage()
    const agreeing = randomUUID()

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)
    await fire(
      handlers,
      Events.MessageReactionAdd,
      deliveredReaction({ emoji: { name: '👍' }, message: delivered }),
      { id: agreeing }
    )
    await fire(
      handlers,
      Events.MessageReactionRemove,
      deliveredReaction({
        emoji: { name: '👍' },
        message: delivered,
        partial: true,
      }),
      { id: agreeing }
    )

    expect(await reactionRemovalsOf(await messageIdOf(delivered.id))).toEqual([
      { emoji: '👍', reactorDiscordUserId: agreeing },
    ])
  })

  it('names a custom emoji Discord has forgotten by its id alone', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage()
    const reacting = randomUUID()

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)
    await fire(
      handlers,
      Events.MessageReactionAdd,
      deliveredReaction({
        emoji: { id: '41771983429993937', name: null },
        message: delivered,
      }),
      { id: reacting }
    )

    expect(await reactionsOf(await messageIdOf(delivered.id))).toEqual([
      { emoji: ':41771983429993937', reactorDiscordUserId: reacting },
    ])
  })

  it('records nothing when Discord will not hand over the message that was edited', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const delivered = deliveredMessage()

    registerGatewayListeners(client, quietDiscord)

    await fire(handlers, Events.MessageCreate, delivered)
    await fire(handlers, Events.MessageUpdate, delivered, {
      ...deliveredMessage({
        content: 'an edit nobody can read any more',
        discordMessageId: delivered.id,
      }),
      fetch: async () => {
        throw new Error('Unknown Message')
      },
      partial: true,
    })

    expect(await revisionsOf(delivered.id)).toHaveLength(1)
  })

  it('records one removal for a deleted thread, whether or not the bot still remembers it', async () => {
    await configuredGuild()
    const handlers = new Map<string, GatewayHandler[]>()
    const client = fakeGatewayClient({
      fetchActiveThreads: async () => ({ threads: new Collection() }),
      handlers,
    })
    const forgotten = observedChannel({ isThread: true })
    const remembered = observedChannel({ isThread: true })
    const elsewhere = observedChannel({ isThread: true })
    const deletionOf = (
      thread: ObservedChannel,
      discordGuildId = configuredGuildId
    ) => ({
      guild_id: discordGuildId,
      id: thread.discordChannelId,
      parent_id: randomUUID(),
      type: ChannelType.PublicThread,
    })

    registerGatewayListeners(client, quietDiscord)

    for (const thread of [forgotten, remembered, elsewhere]) {
      await handleChannelSnapshot(thread)
    }

    await fire(
      handlers,
      GatewayDispatchEvents.ThreadDelete,
      deletionOf(forgotten),
      0
    )
    await fire(
      handlers,
      GatewayDispatchEvents.ThreadDelete,
      deletionOf(remembered),
      0
    )
    await fire(handlers, Events.ThreadDelete, {
      guildId: configuredGuildId,
      id: remembered.discordChannelId,
      isThread: () => true,
      name: remembered.name,
    })
    await fire(
      handlers,
      GatewayDispatchEvents.ThreadDelete,
      deletionOf(elsewhere, '100000000000000009'),
      0
    )

    expect(await removalsOf(forgotten)).toHaveLength(1)
    expect(await removalsOf(remembered)).toHaveLength(1)
    expect(await removalsOf(elsewhere)).toHaveLength(0)
  })
})

describe('makeChannelGoneChecker', () => {
  const threadId = '200000000000000006'
  const thread = {
    guild_id: configuredGuildId,
    id: threadId,
    name: 'incident-review',
    parent_id: '200000000000000001',
    type: ChannelType.PublicThread,
  }

  function answeredWith(code: number, message: string, status: number) {
    return new DiscordAPIError(
      { code, message },
      code,
      status,
      'GET',
      `https://discord.com/api/v10${Routes.channel(threadId)}`,
      {}
    )
  }

  async function clientHearing(answer: () => unknown) {
    const client = new Client({ intents: [] })
    const get = vi
      .spyOn(client.rest, 'get')
      .mockImplementation(async (route) => {
        if (route === Routes.guild(configuredGuildId)) {
          return { id: configuredGuildId, name: 'The configured server' }
        }
        if (route === Routes.channel(threadId)) return answer()

        throw new Error(`Nothing answers ${route}`)
      })

    await client.guilds.fetch(configuredGuildId)
    get.mockClear()

    return { client, get }
  }

  it('takes Unknown Channel for a channel that is gone', async () => {
    const { client } = await clientHearing(() => {
      throw answeredWith(10003, 'Unknown Channel', 404)
    })

    expect(await makeChannelGoneChecker(client)(threadId)).toBe(true)
  })

  it.each([
    { error: answeredWith(50001, 'Missing Access', 403) },
    { error: answeredWith(50013, 'Missing Permissions', 403) },
    { error: answeredWith(0, '404: Not Found', 404) },
    { error: answeredWith(10004, 'Unknown Guild', 404) },
    { error: answeredWith(0, '401: Unauthorized', 401) },
    {
      error: new HTTPError(
        500,
        'Internal Server Error',
        'GET',
        `https://discord.com/api/v10${Routes.channel(threadId)}`,
        {}
      ),
    },
    { error: new Error('This operation was aborted') },
  ])('never takes $error for a channel that is gone', async ({ error }) => {
    const { client } = await clientHearing(() => {
      throw error
    })

    await expect(makeChannelGoneChecker(client)(threadId)).rejects.toBe(error)
  })

  it('takes a channel Discord hands over for one that exists, whether or not discord.js can read it', async () => {
    const known = await clientHearing(() => thread)
    const ofAServerTheBotLeft = await clientHearing(() => ({
      ...thread,
      guild_id: '100000000000000009',
    }))

    expect(await makeChannelGoneChecker(known.client)(threadId)).toBe(false)
    expect(
      await ofAServerTheBotLeft.client.channels
        .fetch(threadId)
        .catch(() => null)
    ).toBeNull()
    expect(
      await makeChannelGoneChecker(ofAServerTheBotLeft.client)(threadId)
    ).toBe(false)
  })

  it('asks Discord again about a channel it still remembers', async () => {
    let isDeleted = false
    const { client, get } = await clientHearing(() => {
      if (isDeleted) throw answeredWith(10003, 'Unknown Channel', 404)

      return thread
    })

    await client.channels.fetch(threadId)
    isDeleted = true

    expect(client.channels.cache.has(threadId)).toBe(true)
    expect(await makeChannelGoneChecker(client)(threadId)).toBe(true)
    expect(get).toHaveBeenCalledTimes(2)
  })
})

describe('observeReactions', () => {
  it('counts the reactors who burst an emoji alongside those who simply left it', async () => {
    const reacting = randomUUID()
    const bursting = randomUUID()
    const message = {
      reactions: {
        cache: new Collection([
          [
            '🎉',
            {
              emoji: { animated: false, id: null, name: '🎉' },
              users: {
                fetch: async ({ type }: { type: ReactionType }) =>
                  type === ReactionType.Burst
                    ? new Collection([[bursting, { id: bursting }]])
                    : new Collection([[reacting, { id: reacting }]]),
              },
            },
          ],
        ]),
      },
    } as unknown as Message

    expect(await observeReactions(message)).toEqual([
      {
        emoji: { animated: false, id: undefined, name: '🎉' },
        reactorDiscordUserIds: [reacting, bursting],
      },
    ])
  })

  it('keeps a reactor who both left and burst the same emoji once', async () => {
    const enthusiastic = randomUUID()
    const message = {
      reactions: {
        cache: new Collection([
          [
            '🔥',
            {
              emoji: { animated: false, id: null, name: '🔥' },
              users: {
                fetch: async () =>
                  new Collection([[enthusiastic, { id: enthusiastic }]]),
              },
            },
          ],
        ]),
      },
    } as unknown as Message

    expect(await observeReactions(message)).toEqual([
      {
        emoji: { animated: false, id: undefined, name: '🔥' },
        reactorDiscordUserIds: [enthusiastic],
      },
    ])
  })
})

describe('makeChannelHistoryFetcher', () => {
  function fetchedMessage({
    discordMessageId,
    reactors,
    reference,
    type = MessageType.Default,
  }: {
    discordMessageId: string
    reactors: (() => Promise<Collection<string, { id: string }>>) | undefined
    reference?: { channelId?: string; guildId?: string; messageId?: string }
    type?: MessageType
  }) {
    return {
      reference: reference ?? null,
      type,
      attachments: new Collection(),
      author: {
        displayName: `display-name-${randomUUID()}`,
        id: randomUUID(),
        username: `username-${randomUUID()}`,
      },
      content: `content-${randomUUID()}`,
      createdAt: new Date('2026-07-30T11:00:00.000Z'),
      embeds: [],
      flags: { has: () => false },
      id: discordMessageId,
      mentions: { users: new Collection() },
      reactions: {
        cache: reactors
          ? new Collection([
              [
                '🎉',
                {
                  emoji: { animated: false, id: null, name: '🎉' },
                  users: { fetch: reactors },
                },
              ],
            ])
          : new Collection(),
      },
    } as unknown as Message
  }

  function clientHolding(messages: Message[]) {
    return {
      channels: {
        fetch: async () => ({
          isTextBased: () => true,
          messages: {
            fetch: async () =>
              new Collection(
                messages.map((message) => [message.id, message] as const)
              ),
          },
        }),
      },
    } as unknown as Client
  }

  const historyUrl = 'https://discord.com/api/v10/channels/1/messages'

  function refusedWith(code: number, message: string, status = 403) {
    return new DiscordAPIError(
      { code, message },
      code,
      status,
      'GET',
      historyUrl,
      {}
    )
  }

  function clientFailingToRead(what: 'channel' | 'messages', error: Error) {
    const fail = async () => {
      throw error
    }

    return {
      channels: {
        fetch:
          what === 'channel'
            ? fail
            : async () => ({
                isTextBased: () => true,
                messages: { fetch: fail },
              }),
      },
    } as unknown as Client
  }

  function readHistoryThrough(client: Client) {
    return makeChannelHistoryFetcher(client)({
      afterDiscordMessageId: '0',
      discordChannelId: randomUUID(),
      limit: 100,
    }).catch((error: unknown) => error)
  }

  it.each(
    [
      { error: refusedWith(10003, 'Unknown Channel', 404) },
      { error: refusedWith(50001, 'Missing Access') },
      { error: refusedWith(50013, 'Missing Permissions') },
    ].flatMap(({ error }) => [
      { error, message: error.message, what: 'channel' as const },
      { error, message: error.message, what: 'messages' as const },
    ])
  )(
    'reads $message on the $what as a refusal of the history',
    async ({ error, message, what }) => {
      const thrown = await readHistoryThrough(clientFailingToRead(what, error))

      expect(thrown).toBeInstanceOf(ChannelHistoryRefusedError)
      expect(thrown).toHaveProperty('message', message)
    }
  )

  it.each([
    {
      error: new HTTPError(500, 'Internal Server Error', 'GET', historyUrl, {}),
      what: 'a server error',
    },
    {
      error: refusedWith(40001, 'Unauthorized', 401),
      what: 'a token Discord does not take',
    },
    {
      error: refusedWith(50024, 'Cannot execute action on this channel type'),
      what: 'a code that says nothing about access',
    },
    { error: new Error('This operation was aborted'), what: 'a timeout' },
  ])('passes $what on untouched', async ({ error }) => {
    for (const what of ['channel', 'messages'] as const) {
      expect(await readHistoryThrough(clientFailingToRead(what, error))).toBe(
        error
      )
    }
  })

  it('keeps every message Discord handed over when it refuses to list one of their reactors', async () => {
    const reactor = randomUUID()
    const listed = fetchedMessage({
      discordMessageId: randomUUID(),
      reactors: async () => new Collection([[reactor, { id: reactor }]]),
    })
    const refused = fetchedMessage({
      discordMessageId: randomUUID(),
      reactors: async () => {
        throw new Error('Missing Access')
      },
    })

    const page = await makeChannelHistoryFetcher(
      clientHolding([listed, refused])
    )({
      afterDiscordMessageId: '0',
      discordChannelId: randomUUID(),
      limit: 100,
    })

    expect(page.map(({ discordMessageId }) => discordMessageId)).toEqual([
      listed.id,
      refused.id,
    ])
    expect(page[0].reactions).toEqual([
      {
        emoji: { animated: false, id: undefined, name: '🎉' },
        reactorDiscordUserIds: [reactor],
      },
    ])
    expect(page[1].reactions).toBeUndefined()
  })

  it('tells a message with no reactions apart from one whose reactors it could not read', async () => {
    const quiet = fetchedMessage({
      discordMessageId: randomUUID(),
      reactors: undefined,
    })

    const [observed] = await makeChannelHistoryFetcher(clientHolding([quiet]))({
      afterDiscordMessageId: '0',
      discordChannelId: randomUUID(),
      limit: 100,
    })

    expect(observed.reactions).toEqual([])
  })

  it('reads the whole locator of the message a backfilled reply answers', async () => {
    const answered = {
      channelId: randomUUID(),
      guildId: configuredGuildId,
      messageId: randomUUID(),
    }
    const answer = fetchedMessage({
      discordMessageId: randomUUID(),
      reactors: undefined,
      reference: answered,
      type: MessageType.Reply,
    })

    const [observed] = await makeChannelHistoryFetcher(clientHolding([answer]))(
      {
        afterDiscordMessageId: '0',
        discordChannelId: randomUUID(),
        limit: 100,
      }
    )

    expect(observed.repliedTo).toEqual({
      discordChannelId: answered.channelId,
      discordGuildId: answered.guildId,
      discordMessageId: answered.messageId,
    })
  })

  it('reads no reply reference off a backfilled message that only forwards another', async () => {
    const forwarded = fetchedMessage({
      discordMessageId: randomUUID(),
      reactors: undefined,
      reference: {
        channelId: randomUUID(),
        guildId: configuredGuildId,
        messageId: randomUUID(),
      },
    })

    const [observed] = await makeChannelHistoryFetcher(
      clientHolding([forwarded])
    )({
      afterDiscordMessageId: '0',
      discordChannelId: randomUUID(),
      limit: 100,
    })

    expect(observed.repliedTo).toBeUndefined()
  })

  it('reads no reply reference off a backfilled reply whose reference names no message', async () => {
    const unnamed = fetchedMessage({
      discordMessageId: randomUUID(),
      reactors: undefined,
      reference: { channelId: randomUUID(), guildId: configuredGuildId },
      type: MessageType.Reply,
    })

    const [observed] = await makeChannelHistoryFetcher(
      clientHolding([unnamed])
    )({
      afterDiscordMessageId: '0',
      discordChannelId: randomUUID(),
      limit: 100,
    })

    expect(observed.repliedTo).toBeUndefined()
  })
})

describe('makeLastMessageIdsFetcher', () => {
  const textChannelId = '200000000000000001'
  const emptyChannelId = '200000000000000002'
  const forumId = '200000000000000003'
  const categoryId = '200000000000000004'
  const unknownKindId = '200000000000000005'
  const threadId = '200000000000000006'

  async function clientInTheConfiguredServer(answers: {
    channels: () => unknown[]
    threads: () => unknown[]
  }) {
    const client = new Client({ intents: [] })

    vi.spyOn(client.rest, 'get').mockImplementation(async (route) => {
      if (route === Routes.guild(configuredGuildId)) {
        return { id: configuredGuildId, name: 'The configured server' }
      }
      if (route === Routes.guildChannels(configuredGuildId)) {
        return answers.channels()
      }
      if (route === Routes.guildActiveThreads(configuredGuildId)) {
        return { has_more: false, members: [], threads: answers.threads() }
      }

      throw new Error(`Nothing answers ${route}`)
    })

    await client.guilds.fetch(configuredGuildId)

    return client
  }

  function listed(
    id: string,
    type: ChannelType,
    lastMessageId?: string | null
  ) {
    return {
      guild_id: configuredGuildId,
      id,
      last_message_id: lastMessageId,
      name: `channel-${id}`,
      parent_id: type === ChannelType.PublicThread ? textChannelId : null,
      permission_overwrites: [],
      position: 0,
      type,
    }
  }

  it('reads the last message of every channel and active thread, and none for what holds no messages of its own', async () => {
    const client = await clientInTheConfiguredServer({
      channels: () => [
        listed(textChannelId, ChannelType.GuildText, '300000000000000001'),
        listed(emptyChannelId, ChannelType.GuildVoice, null),
        listed(forumId, ChannelType.GuildForum, threadId),
        listed(categoryId, ChannelType.GuildCategory),
      ],
      threads: () => [
        listed(threadId, ChannelType.PublicThread, '300000000000000003'),
      ],
    })

    expect(await makeLastMessageIdsFetcher(client)()).toEqual([
      {
        discordChannelId: textChannelId,
        lastDiscordMessageId: '300000000000000001',
      },
      { discordChannelId: emptyChannelId, lastDiscordMessageId: null },
      { discordChannelId: forumId, lastDiscordMessageId: null },
      { discordChannelId: categoryId, lastDiscordMessageId: null },
      {
        discordChannelId: threadId,
        lastDiscordMessageId: '300000000000000003',
      },
    ])
  })

  it('leaves out a channel of a kind discord.js does not know and still answers for the rest', async () => {
    const client = await clientInTheConfiguredServer({
      channels: () => [
        listed(unknownKindId, 20 as ChannelType, '300000000000000002'),
        listed(textChannelId, ChannelType.GuildText, '300000000000000001'),
      ],
      threads: () => [],
    })

    expect(await makeLastMessageIdsFetcher(client)()).toEqual([
      {
        discordChannelId: textChannelId,
        lastDiscordMessageId: '300000000000000001',
      },
    ])
  })

  it('asks Discord again every time instead of trusting what the client remembers', async () => {
    let lastMessageId = '300000000000000001'
    const client = await clientInTheConfiguredServer({
      channels: () => [
        listed(textChannelId, ChannelType.GuildText, lastMessageId),
      ],
      threads: () => [
        listed(threadId, ChannelType.PublicThread, lastMessageId),
      ],
    })
    const fetchLastMessageIds = makeLastMessageIdsFetcher(client)

    await fetchLastMessageIds()
    lastMessageId = '300000000000000009'

    expect(await fetchLastMessageIds()).toEqual([
      { discordChannelId: textChannelId, lastDiscordMessageId: lastMessageId },
      { discordChannelId: threadId, lastDiscordMessageId: lastMessageId },
    ])
  })

  it('answers nothing at all when Discord refuses either half of the listing', async () => {
    const refuse = () => {
      throw new Error('Discord answered 500')
    }

    for (const answers of [
      { channels: refuse, threads: () => [] },
      { channels: () => [], threads: refuse },
    ]) {
      const client = await clientInTheConfiguredServer(answers)

      await expect(makeLastMessageIdsFetcher(client)()).rejects.toThrow(
        'Discord answered 500'
      )
    }
  })

  it('refuses to answer for a server the bot is not in', async () => {
    await expect(
      makeLastMessageIdsFetcher(new Client({ intents: [] }))()
    ).rejects.toThrow('The bot is not in the configured server')
  })
})

describe('startGatewayHeartbeat', () => {
  it('records the daemon liveness while a backfill occupies the work queue', async () => {
    const started = deferred()
    const released = deferred()
    const occupyTheQueue = makeJob('occupyTheQueue', async () => {
      started.resolve()
      await released.promise
    })
    const runner = makeSchedulerRunner([occupyTheQueue])

    runner.start()
    occupyTheQueue.enqueue(undefined)
    await started.promise

    const beaten = await handleGatewayHeartbeat()

    released.resolve()
    await runner.stop()

    if (!beaten.success)
      throw new Error('expected the heartbeat to be recorded')

    expect(
      await db()
        .selectFrom('gatewayHeartbeats')
        .selectAll()
        .where('id', '=', beaten.data.gatewayHeartbeatId)
        .execute()
    ).toHaveLength(1)
  })

  it('beats on a timer of its own, well inside the silence the status reads as quiet', () => {
    const startTimer = vi
      .spyOn(globalThis, 'setInterval')
      .mockReturnValue(0 as unknown as NodeJS.Timeout)

    startGatewayHeartbeat(() => true)()

    expect(startTimer).toHaveBeenCalledWith(
      expect.any(Function),
      gatewayHeartbeatIntervalMinutes * 60_000
    )
    expect(gatewayHeartbeatIntervalMinutes).toBeLessThan(
      gatewaySilenceThresholdMinutes
    )

    startTimer.mockRestore()
  })

  it('stays silent while the link to Discord is down, and records once it is up', async () => {
    type Beat = () => ReturnType<typeof handleGatewayHeartbeat> | undefined
    let beat: Beat = () => undefined
    const startTimer = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      tick: Beat
    ) => {
      beat = tick

      return 0 as unknown as NodeJS.Timeout
    }) as unknown as typeof setInterval)

    startGatewayHeartbeat(() => false)

    const skipped = await beat()

    startGatewayHeartbeat(() => true)

    const recorded = await beat()

    startTimer.mockRestore()

    expect(skipped).toBeUndefined()

    if (!recorded?.success) {
      throw new Error('expected the heartbeat to be recorded')
    }

    expect(
      await db()
        .selectFrom('gatewayHeartbeats')
        .selectAll()
        .where('id', '=', recorded.data.gatewayHeartbeatId)
        .execute()
    ).toHaveLength(1)
  })
})

describe('handleGatewayDisconnected', () => {
  it('records that the bot lost its link to Discord', async () => {
    const { gatewayDisconnectionId } = await handleGatewayDisconnected()

    const disconnections = await db()
      .selectFrom('gatewayDisconnections')
      .selectAll()
      .where('id', '=', gatewayDisconnectionId)
      .execute()

    expect(disconnections).toHaveLength(1)
  })

  it('stops the daemon when the store refuses the drop', async () => {
    const daemon = stoppableDaemon()

    await whileTheStoreRefuses('gateway_disconnections', async () => {
      await expect(handleGatewayDisconnected()).rejects.toThrow(daemonStopped)
    })

    expect(daemon.exit.mock.calls).toEqual([[1]])
    expect(daemon.report.mock.calls).toEqual([
      [
        expect.stringMatching(
          /^The bot lost its connection to Discord, .*the ingest daemon is stopping/
        ),
        expect.objectContaining({ message: 'database or disk is full' }),
      ],
    ])

    daemon.restore()
  })
})
