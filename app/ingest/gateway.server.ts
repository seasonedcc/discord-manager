import type { Result } from 'composable-functions'
import type {
  AnyThreadChannel,
  Channel,
  ChannelType,
  Client,
  Emoji,
  GatewayThreadDeleteDispatchData,
  GatewayThreadListSyncDispatchData,
  Guild,
  GuildBasedChannel,
  GuildTextBasedChannel,
  Message,
  MessageReaction,
  PartialMessage,
} from 'discord.js'
import {
  Constants,
  DiscordAPIError,
  Events,
  GatewayDispatchEvents,
  MessageFlags,
  MessageType,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  ReactionType,
  Routes,
  Status,
} from 'discord.js'
import type { z } from 'zod'
import { ownerContext } from '~/business/auth.server'
import {
  ChannelHistoryRefusedError,
  type FetchChannelHistory,
  type FetchLastMessageIds,
  type IsChannelGone,
  gatewayHeartbeatIntervalMinutes,
} from '~/business/ingestion.common'
import {
  backfillChannel,
  backfillIngestedChannels,
  listChannelsMissingHistory,
  reconcileThreadArchivings,
  recordChannelArchiving,
  recordChannelRemoval,
  recordChannelSnapshot,
  type recordChannelSnapshotSchema,
  recordChannelUnarchiving,
  recordGatewayConnection,
  recordGatewayDisconnection,
  recordGatewayHeartbeat,
  recordGatewayIdentification,
  recordHiddenChannels,
  recordIncomingMessage,
  type recordIncomingMessageSchema,
  recordMessageDeletion,
  recordMessageEdit,
  type recordMessageEditSchema,
  recordMessageReaction,
  recordMessageReactionClearing,
  type recordMessageReactionClearingSchema,
  recordMessageReactionRemoval,
  type recordMessageReactionSchema,
  recordOwnerBookmarkReaction,
  recordOwnerBookmarkReactionClearing,
  recordOwnerBookmarkReactionRemoval,
} from '~/business/ingestion.server'

type ObservedChannel = z.input<typeof recordChannelSnapshotSchema> & {
  archived?: boolean
  discordGuildId: string
}

type ObservedChannelReference = Pick<
  ObservedChannel,
  'discordChannelId' | 'discordGuildId'
>

type ObservedMessage = z.input<typeof recordIncomingMessageSchema> & {
  channel: ObservedChannel
}

type ObservedMessageReference = {
  discordGuildId: string
  discordMessageId: string
}

type ObservedEditedMessage = ObservedMessageReference &
  z.input<typeof recordMessageEditSchema>

type ObservedReaction = ObservedMessageReference &
  z.input<typeof recordMessageReactionSchema>

type ObservedReactionClearing = ObservedMessageReference &
  z.input<typeof recordMessageReactionClearingSchema>

function observeEmoji(emoji: Emoji) {
  return {
    animated: emoji.animated ?? false,
    id: emoji.id ?? undefined,
    name: emoji.name ?? '',
  }
}

const reactorPageSize = 100

async function fetchReactorDiscordUserIdsOfType(
  reaction: MessageReaction,
  type: ReactionType
) {
  const reactorDiscordUserIds: string[] = []
  let after: string | undefined

  for (;;) {
    const page = await reaction.users.fetch({
      after,
      limit: reactorPageSize,
      type,
    })
    const newestReactorId = [...page.keys()].at(-1)

    if (!newestReactorId || newestReactorId === after) {
      return reactorDiscordUserIds
    }

    reactorDiscordUserIds.push(...page.keys())
    after = newestReactorId

    if (page.size < reactorPageSize) return reactorDiscordUserIds
  }
}

async function fetchReactorDiscordUserIds(reaction: MessageReaction) {
  const reacting = await fetchReactorDiscordUserIdsOfType(
    reaction,
    ReactionType.Normal
  )
  const bursting = await fetchReactorDiscordUserIdsOfType(
    reaction,
    ReactionType.Burst
  )

  return [...new Set([...reacting, ...bursting])]
}

function observeReactions(message: Message) {
  return Promise.all(
    message.reactions.cache.map(async (reaction) => ({
      emoji: observeEmoji(reaction.emoji),
      reactorDiscordUserIds: await fetchReactorDiscordUserIds(reaction),
    }))
  )
}

async function observeReactionsUnlessDiscordRefuses(message: Message) {
  try {
    return await observeReactions(message)
  } catch {
    return undefined
  }
}

function observeEmbeds(message: Message) {
  if (message.flags.has(MessageFlags.SuppressEmbeds)) return []

  return message.embeds.map((embed) => ({
    authorName: embed.author?.name,
    description: embed.description ?? undefined,
    fields: embed.fields.map(({ name, value }) => ({ name, value })),
    footerText: embed.footer?.text,
    imageUrl: embed.image?.url,
    thumbnailUrl: embed.thumbnail?.url,
    timestamp: embed.timestamp ?? undefined,
    title: embed.title ?? undefined,
    url: embed.url ?? undefined,
  }))
}

function observeAttachments(message: Message) {
  return [...message.attachments.values()].map(({ name, size, url }) => ({
    filename: name,
    size,
    url,
  }))
}

function observeRepliedTo(message: Message) {
  if (message.type !== MessageType.Reply) return undefined

  const { channelId, guildId, messageId } = message.reference ?? {}

  if (!channelId || !guildId || !messageId) return undefined

  return {
    discordChannelId: channelId,
    discordGuildId: guildId,
    discordMessageId: messageId,
  }
}

async function wholeMessage(message: Message | PartialMessage) {
  if (!message.partial) return message

  try {
    return await message.fetch()
  } catch {
    return undefined
  }
}

function belongsToTheOwnersGuild(discordGuildId: string) {
  return discordGuildId === ownerContext().owner.guildId
}

async function handleIncomingMessage(message: ObservedMessage) {
  if (!belongsToTheOwnersGuild(message.channel.discordGuildId)) return

  return await recordIncomingMessage(message, ownerContext())
}

async function handleMessageEdit(message: ObservedEditedMessage) {
  if (!belongsToTheOwnersGuild(message.discordGuildId)) return

  return await recordMessageEdit(
    {
      attachments: message.attachments,
      content: message.content,
      discordMessageId: message.discordMessageId,
      embeds: message.embeds,
      mentionedDiscordUserIds: message.mentionedDiscordUserIds,
    },
    ownerContext()
  )
}

async function handleMessageDeletion(message: ObservedMessageReference) {
  if (!belongsToTheOwnersGuild(message.discordGuildId)) return

  return await recordMessageDeletion(
    { discordMessageId: message.discordMessageId },
    ownerContext()
  )
}

async function handleChannelSnapshot(channel: ObservedChannel) {
  if (!belongsToTheOwnersGuild(channel.discordGuildId)) return

  const snapshot = await recordChannelSnapshot(channel, ownerContext())

  if (channel.archived !== undefined) {
    await handleArchivedState(channel.discordChannelId, channel.archived)
  }

  return snapshot
}

async function handleArchivedState(
  discordChannelId: string,
  isArchived: boolean
) {
  const recordArchivedState = isArchived
    ? recordChannelArchiving
    : recordChannelUnarchiving

  return await recordArchivedState({ discordChannelId }, ownerContext())
}

async function handleChannelRemoval(channel: ObservedChannelReference) {
  if (!belongsToTheOwnersGuild(channel.discordGuildId)) return

  return await recordChannelRemoval(
    { discordChannelId: channel.discordChannelId },
    ownerContext()
  )
}

async function handleReactionAdded(reaction: ObservedReaction) {
  if (!belongsToTheOwnersGuild(reaction.discordGuildId)) return

  const observed = {
    discordMessageId: reaction.discordMessageId,
    emoji: reaction.emoji,
    reactorDiscordUserId: reaction.reactorDiscordUserId,
  }

  return {
    bookmark: await recordOwnerBookmarkReaction(observed, ownerContext()),
    reaction: await recordMessageReaction(observed, ownerContext()),
  }
}

async function handleReactionRemoved(reaction: ObservedReaction) {
  if (!belongsToTheOwnersGuild(reaction.discordGuildId)) return

  const observed = {
    discordMessageId: reaction.discordMessageId,
    emoji: reaction.emoji,
    reactorDiscordUserId: reaction.reactorDiscordUserId,
  }

  return {
    bookmark: await recordOwnerBookmarkReactionRemoval(
      observed,
      ownerContext()
    ),
    reaction: await recordMessageReactionRemoval(observed, ownerContext()),
  }
}

async function handleReactionsCleared(clearing: ObservedReactionClearing) {
  if (!belongsToTheOwnersGuild(clearing.discordGuildId)) return

  const observed = {
    discordMessageId: clearing.discordMessageId,
    emoji: clearing.emoji,
  }
  const bookmark = await recordOwnerBookmarkReactionClearing(
    observed,
    ownerContext()
  )
  const reactions = await recordMessageReactionClearing(
    observed,
    ownerContext()
  )

  return { bookmark, reactions }
}

async function recordedOrStopTheDaemon<Recorded>(
  whatHappened: string,
  recording: Promise<Result<Recorded>>
) {
  const result = await recording

  if (!result.success) {
    console.error(
      `${whatHappened}, but the store could not record it, so the ingest daemon is stopping. Check that the disk has room and that the store file can be written, then start it again with pnpm run ingest: the next start records its own connection and brings back what was missed.`,
      ...result.errors
    )
    process.exit(1)
  }

  return result.data
}

async function handleChannelsHidden(discordChannelIds: string[]) {
  return await recordedOrStopTheDaemon(
    'Discord hid a channel from the bot',
    recordHiddenChannels({ discordChannelIds }, ownerContext())
  )
}

async function backfillMissingHistory({
  discordChannelIds,
  fetchChannelHistory,
  isChannelGone,
}: {
  discordChannelIds: string[]
  fetchChannelHistory: FetchChannelHistory
  isChannelGone: IsChannelGone
}) {
  const missingHistory = await listChannelsMissingHistory(
    { discordChannelIds },
    ownerContext()
  )

  if (missingHistory.success) {
    for (const { id: channelId } of missingHistory.data) {
      backfillChannel.enqueue({ channelId, fetchChannelHistory, isChannelGone })
    }
  }

  return missingHistory
}

async function handleGatewayConnected({
  botDiscordUserId,
  fetchActiveThreadDiscordChannelIds,
  fetchChannelHistory,
  fetchLastMessageIds,
  isChannelGone,
  observeChannels,
  observeChannelsWithoutMessages,
}: {
  botDiscordUserId?: string
  fetchActiveThreadDiscordChannelIds: () => Promise<string[] | undefined>
  fetchChannelHistory: FetchChannelHistory
  fetchLastMessageIds: FetchLastMessageIds
  isChannelGone: IsChannelGone
  observeChannels: () => Iterable<ObservedChannel>
  observeChannelsWithoutMessages: () => ObservedChannelReference[]
}) {
  const connection = await recordedOrStopTheDaemon(
    'The bot connected to Discord',
    recordGatewayConnection({}, ownerContext())
  )

  await handleGatewayIdentified(botDiscordUserId)

  const activeThreadDiscordChannelIds =
    await fetchActiveThreadDiscordChannelIds()

  for (const channel of observeChannels()) {
    await handleChannelSnapshot(channel)
  }

  for (const channel of observeChannelsWithoutMessages()) {
    await handleChannelRemoval(channel)
  }

  if (activeThreadDiscordChannelIds) {
    await reconcileThreadArchivings(
      { activeThreadDiscordChannelIds },
      ownerContext()
    )
  }

  backfillIngestedChannels.enqueue({
    fetchChannelHistory,
    fetchLastMessageIds,
    isChannelGone,
  })

  return connection
}

async function handleGatewayIdentified(botDiscordUserId: string | undefined) {
  if (!botDiscordUserId) return

  return await recordGatewayIdentification({ botDiscordUserId }, ownerContext())
}

async function handleGatewayDisconnected() {
  return await recordedOrStopTheDaemon(
    'The bot lost its connection to Discord',
    recordGatewayDisconnection({}, ownerContext())
  )
}

async function handleGatewayHeartbeat() {
  return await recordGatewayHeartbeat({}, ownerContext())
}

function gatewayLinkIsUp(client: Client) {
  return client.ws.shards.first()?.status === Status.Ready
}

function startGatewayHeartbeat(client: Client) {
  const timer = setInterval(
    () => (gatewayLinkIsUp(client) ? handleGatewayHeartbeat() : undefined),
    gatewayHeartbeatIntervalMinutes * 60_000
  )

  return () => clearInterval(timer)
}

const historyRefusalCodes: (number | string)[] = [
  RESTJSONErrorCodes.UnknownChannel,
  RESTJSONErrorCodes.MissingAccess,
  RESTJSONErrorCodes.MissingPermissions,
]

function asChannelHistoryError(error: unknown) {
  if (!(error instanceof DiscordAPIError)) return error
  if (!historyRefusalCodes.includes(error.code)) return error

  return new ChannelHistoryRefusedError(error.message)
}

function holdsMessages(channel: Channel): channel is GuildTextBasedChannel {
  return !channel.isDMBased() && channel.isTextBased()
}

function isOfAKindThatHoldsMessages({ type }: { type: ChannelType }) {
  return Constants.GuildTextBasedChannelTypes.some((kind) => kind === type)
}

const channelObfuscatedFlag = 1 << 17

function isHiddenFromTheBot(channel: GuildBasedChannel) {
  const viewed = channel.isThread() ? channel.parent : channel

  return viewed?.flags.has(channelObfuscatedFlag) ?? false
}

function canBeObserved(channel: Channel): channel is GuildTextBasedChannel {
  return holdsMessages(channel) && !isHiddenFromTheBot(channel)
}

function refuseWithoutPermission(
  client: Client,
  channel: GuildTextBasedChannel
) {
  const permissions = client.user && channel.permissionsFor(client.user)
  const required = channel.isVoiceBased()
    ? [PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.Connect]
    : PermissionFlagsBits.ReadMessageHistory

  if (!isHiddenFromTheBot(channel) && permissions?.has(required) !== false) {
    return
  }

  throw new ChannelHistoryRefusedError(
    'The bot lacks a permission that reading the history requires'
  )
}

function permissionsAreCurrent({ guild }: GuildTextBasedChannel) {
  return guild.available && guild.shard.status === Status.Ready
}

async function fetchMessagesAfter(
  client: Client,
  {
    afterDiscordMessageId,
    discordChannelId,
    limit,
  }: Parameters<FetchChannelHistory>[0]
) {
  try {
    const channel = await client.channels.fetch(discordChannelId)

    if (!channel || !holdsMessages(channel)) {
      throw new ChannelHistoryRefusedError('The channel holds no messages')
    }

    refuseWithoutPermission(client, channel)

    const messages = await channel.messages.fetch({
      after: afterDiscordMessageId,
      limit,
    })

    if (messages.size === 0) {
      refuseWithoutPermission(client, channel)

      if (!permissionsAreCurrent(channel)) {
        throw new Error(
          'Discord answered with no messages while the bot could not hear about permission changes, so the history may be there and out of reach'
        )
      }
    }

    return [...messages.values()]
  } catch (error) {
    throw asChannelHistoryError(error)
  }
}

function makeChannelHistoryFetcher(client: Client): FetchChannelHistory {
  return async (request) => {
    const messages = await fetchMessagesAfter(client, request)

    return await Promise.all(
      messages.map(async (message) => ({
        attachments: observeAttachments(message),
        author: {
          discordUserId: message.author.id,
          displayName: message.author.displayName,
          username: message.author.username,
        },
        content: message.content,
        discordCreatedAt: message.createdAt.toISOString(),
        discordMessageId: message.id,
        embeds: observeEmbeds(message),
        mentionedDiscordUserIds: [...message.mentions.users.keys()],
        reactions: await observeReactionsUnlessDiscordRefuses(message),
        repliedTo: observeRepliedTo(message),
      }))
    )
  }
}

type ListedChannel = {
  id: string
  last_message_id?: string | null
  parent_id?: string | null
  type: ChannelType
}

async function listChannels(client: Client, guildId: string) {
  return (await client.rest.get(
    Routes.guildChannels(guildId)
  )) as ListedChannel[]
}

async function listActiveThreads(client: Client, guildId: string) {
  const { threads } = (await client.rest.get(
    Routes.guildActiveThreads(guildId)
  )) as { threads: ListedChannel[] }

  return threads
}

function makeLastMessageIdsFetcher(client: Client): FetchLastMessageIds {
  return async () => {
    const guild = client.guilds.cache.get(ownerContext().owner.guildId)

    if (!guild) throw new Error('The bot is not in the configured server')

    const hiddenBefore = guild.channels.cache.filter(isHiddenFromTheBot)
    const channels = await listChannels(client, guild.id)
    const threads = await listActiveThreads(client, guild.id)
    const hidden = hiddenBefore.concat(
      guild.channels.cache.filter(isHiddenFromTheBot)
    )

    return [
      ...channels.filter(({ id }) => !hidden.has(id)),
      ...threads.filter(
        ({ parent_id: parentId }) => !hidden.has(parentId ?? '')
      ),
    ]
      .filter(isOfAKindThatHoldsMessages)
      .map((channel) => ({
        discordChannelId: channel.id,
        lastDiscordMessageId: channel.last_message_id ?? null,
      }))
  }
}

function gatewayStillLists(client: Client, discordChannelId: string) {
  const channel = client.channels.cache.get(discordChannelId)

  if (!channel || channel.isDMBased()) return false
  if (channel.isThread()) return isHiddenFromTheBot(channel)

  return channel.guild.channels.cache.has(discordChannelId)
}

function makeChannelGoneChecker(client: Client): IsChannelGone {
  return async (discordChannelId) => {
    if (gatewayStillLists(client, discordChannelId)) return false

    try {
      await client.channels.fetch(discordChannelId, { force: true })

      return false
    } catch (error) {
      if (
        error instanceof DiscordAPIError &&
        error.code === RESTJSONErrorCodes.UnknownChannel
      ) {
        return !gatewayStillLists(client, discordChannelId)
      }

      throw error
    }
  }
}

function observeChannel(channel: GuildBasedChannel): ObservedChannel {
  const { parent } = channel

  return {
    archived:
      'archived' in channel ? (channel.archived ?? undefined) : undefined,
    category: parent?.name,
    discordChannelId: channel.id,
    discordGuildId: channel.guildId,
    isCategoryHidden: parent !== null && isHiddenFromTheBot(parent),
    isThread: channel.isThread(),
    name: channel.name,
    position: 'position' in channel ? channel.position : undefined,
    topic: 'topic' in channel ? (channel.topic ?? undefined) : undefined,
  }
}

function isActiveThread(channel: Channel): channel is AnyThreadChannel {
  return channel.isThread() && !channel.archived
}

function* observableChannels(client: Client) {
  for (const channel of client.channels.cache.values()) {
    if (canBeObserved(channel)) yield observeChannel(channel)
  }
}

function channelsWithoutMessages(client: Client): ObservedChannelReference[] {
  return client.channels.cache
    .filter((channel) => !channel.isDMBased() && !holdsMessages(channel))
    .map(observeChannel)
}

function rememberThread(client: Client, guild: Guild, thread: ListedChannel) {
  const channels = client.channels as unknown as {
    _add: (channel: ListedChannel, guild: Guild) => void
  }

  channels._add(thread, guild)
}

async function fetchActiveThreadDiscordChannelIds(client: Client) {
  try {
    const guild = client.guilds.cache.get(ownerContext().owner.guildId)

    if (!guild) return undefined

    const threads = await listActiveThreads(client, guild.id)

    for (const thread of threads) {
      if (!guild.channels.cache.get(thread.id)?.parentId) {
        rememberThread(client, guild, thread)
      }
    }

    return threads.map(({ id }) => id)
  } catch {
    return undefined
  }
}

function registerGatewayListeners(
  client: Client,
  {
    fetchChannelHistory,
    fetchLastMessageIds,
    isChannelGone,
  }: {
    fetchChannelHistory: FetchChannelHistory
    fetchLastMessageIds: FetchLastMessageIds
    isChannelGone: IsChannelGone
  }
) {
  async function reconnect() {
    return await handleGatewayConnected({
      botDiscordUserId: client.user?.id,
      fetchActiveThreadDiscordChannelIds: () =>
        fetchActiveThreadDiscordChannelIds(client),
      fetchChannelHistory,
      fetchLastMessageIds,
      isChannelGone,
      observeChannels: () => observableChannels(client),
      observeChannelsWithoutMessages: () => channelsWithoutMessages(client),
    })
  }

  async function snapshot(channel: Channel) {
    if (!canBeObserved(channel)) return

    return await handleChannelSnapshot(observeChannel(channel))
  }

  async function snapshotAsRemembered(discordChannelId: string) {
    const channel = client.channels.cache.get(discordChannelId)

    if (!channel || !canBeObserved(channel)) return
    if (channel.isThread() && channel.archived) return

    await handleChannelSnapshot({
      ...observeChannel(channel),
      archived: undefined,
    })
  }

  async function backfillWhatIsMissingFrom(discordChannelIds: string[]) {
    await backfillMissingHistory({
      discordChannelIds,
      fetchChannelHistory,
      isChannelGone,
    })
  }

  client.on(Events.ShardDisconnect, handleGatewayDisconnected)

  client.on(Events.ShardReconnecting, handleGatewayDisconnected)

  client.on(Events.ShardReady, reconnect)

  client.on(Events.ShardResume, reconnect)

  client.on(Events.MessageCreate, async (message) => {
    if (!message.inGuild() || !canBeObserved(message.channel)) return

    const recorded = await handleIncomingMessage({
      attachments: observeAttachments(message),
      author: {
        discordUserId: message.author.id,
        displayName: message.author.displayName,
        username: message.author.username,
      },
      channel: observeChannel(message.channel),
      content: message.content,
      discordCreatedAt: message.createdAt.toISOString(),
      discordMessageId: message.id,
      embeds: observeEmbeds(message),
      mentionedDiscordUserIds: [...message.mentions.users.keys()],
      repliedTo: observeRepliedTo(message),
    })

    if (recorded?.success && recorded.data.revivedItsThread) {
      await backfillWhatIsMissingFrom([message.channelId])
    }
  })

  client.on(Events.MessageUpdate, async (_oldMessage, newMessage) => {
    const message = await wholeMessage(newMessage)

    if (!message?.inGuild()) return

    await handleMessageEdit({
      attachments: observeAttachments(message),
      content: message.content,
      discordGuildId: message.guildId,
      discordMessageId: message.id,
      embeds: observeEmbeds(message),
      mentionedDiscordUserIds: [...message.mentions.users.keys()],
    })
  })

  client.on(Events.MessageDelete, async (message) => {
    if (!message.guildId) return

    await handleMessageDeletion({
      discordGuildId: message.guildId,
      discordMessageId: message.id,
    })
  })

  client.on(Events.MessageReactionAdd, async (reaction, user) => {
    if (!reaction.message.guildId) return

    await handleReactionAdded({
      discordGuildId: reaction.message.guildId,
      discordMessageId: reaction.message.id,
      emoji: observeEmoji(reaction.emoji),
      reactorDiscordUserId: user.id,
    })
  })

  client.on(Events.MessageReactionRemove, async (reaction, user) => {
    if (!reaction.message.guildId) return

    await handleReactionRemoved({
      discordGuildId: reaction.message.guildId,
      discordMessageId: reaction.message.id,
      emoji: observeEmoji(reaction.emoji),
      reactorDiscordUserId: user.id,
    })
  })

  client.on(Events.MessageReactionRemoveAll, async (message) => {
    if (!message.guildId) return

    await handleReactionsCleared({
      discordGuildId: message.guildId,
      discordMessageId: message.id,
    })
  })

  client.on(Events.MessageReactionRemoveEmoji, async (reaction) => {
    if (!reaction.message.guildId) return

    await handleReactionsCleared({
      discordGuildId: reaction.message.guildId,
      discordMessageId: reaction.message.id,
      emoji: observeEmoji(reaction.emoji),
    })
  })

  client.on(Events.ChannelCreate, snapshot)

  client.on(Events.ChannelUpdate, async (_oldChannel, channel) => {
    if (channel.isDMBased()) return

    const channelsUnderIt = channel.guild.channels.cache.filter(
      ({ parentId }) => parentId === channel.id
    )
    const withActiveThreads = [
      channel.id,
      ...channelsUnderIt.filter(isActiveThread).keys(),
    ]

    if (isHiddenFromTheBot(channel)) {
      await handleChannelsHidden(withActiveThreads)

      return
    }

    await snapshot(channel)

    for (const id of channelsUnderIt.keys()) await snapshotAsRemembered(id)

    await backfillWhatIsMissingFrom(withActiveThreads)
  })

  client.on(Events.ChannelDelete, async (channel) => {
    if (channel.isDMBased()) return

    await handleChannelRemoval(observeChannel(channel))
  })

  client.on(Events.ThreadCreate, async (thread, isNew) => {
    await snapshot(thread)

    if (!isNew) await backfillWhatIsMissingFrom([thread.id])
  })

  client.on(Events.ThreadUpdate, async (_oldThread, newThread) => {
    await snapshot(newThread)
    await backfillWhatIsMissingFrom([newThread.id])
  })

  client.ws.on(
    GatewayDispatchEvents.ThreadListSync,
    async ({
      channel_ids: parentIds,
      guild_id: discordGuildId,
      threads,
    }: GatewayThreadListSyncDispatchData) => {
      const active = new Set(threads.map(({ id }) => id))
      const archived = client.channels.cache.filter(
        (channel) =>
          isActiveThread(channel) &&
          channel.guildId === discordGuildId &&
          !active.has(channel.id) &&
          (parentIds?.includes(channel.parentId ?? '') ?? true)
      )

      for (const [id, remembered] of archived) {
        const channel = client.channels.cache.get(id)
        const isBack =
          channel && channel !== remembered && isActiveThread(channel)

        if (!isBack) await handleArchivedState(id, true)
      }

      await backfillWhatIsMissingFrom([...archived.keys()])
    }
  )

  client.on(Events.ThreadListSync, async (threads) => {
    for (const id of threads.keys()) {
      const thread = client.channels.cache.get(id)

      if (!thread) continue

      await handleArchivedState(id, !isActiveThread(thread))
      await snapshotAsRemembered(id)
    }

    await backfillWhatIsMissingFrom([...threads.keys()])
  })

  client.ws.on(
    GatewayDispatchEvents.ThreadDelete,
    async (thread: GatewayThreadDeleteDispatchData) => {
      await handleChannelRemoval({
        discordChannelId: thread.id,
        discordGuildId: thread.guild_id,
      })
    }
  )
}

export {
  backfillMissingHistory,
  handleChannelRemoval,
  handleChannelSnapshot,
  handleChannelsHidden,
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
  observeAttachments,
  observeEmbeds,
  observeReactions,
  registerGatewayListeners,
  startGatewayHeartbeat,
}
export type {
  ObservedChannel,
  ObservedEditedMessage,
  ObservedMessage,
  ObservedMessageReference,
  ObservedReaction,
  ObservedReactionClearing,
}
