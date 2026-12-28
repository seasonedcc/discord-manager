import { type Result, fromSuccess } from 'composable-functions'
import {
  ChannelFlagsBitField,
  type Client,
  Collection,
  Events,
  PermissionsBitField,
} from 'discord.js'
import { ownerContext } from '~/business/auth.server'
import {
  type BackfilledMessage,
  ChannelHistoryRefusedError,
  type ChannelLastMessageId,
  type FetchChannelHistory,
} from '~/business/ingestion.common'
import {
  listChannelsMissingHistory,
  listRefusedArchivedThreads,
  reconcileThreadArchivings,
  recordChannelArchiving,
  recordChannelRemoval,
  recordChannelRemovalIfGone,
  recordChannelSnapshot,
  recordGatewayConnection,
  recordIncomingMessage,
  recordMessageDeletion,
  recordMessageEdit,
  runBackfillSweep,
  runChannelBackfill,
} from '~/business/ingestion.server'
import type {
  ObservedAttachment,
  ObservedEmbed,
} from '~/business/messages.common'
import {
  handleGatewayIdentified,
  handleReactionAdded,
  handleReactionRemoved,
  handleReactionsCleared,
  makeChannelHistoryFetcher,
  registerGatewayListeners,
} from '~/ingest/gateway.server'
import { nextDiscordId } from '../discord-ids'
import { readTheStoreInstant, waitForTheStoreClockToTick } from './clock'

const channelObfuscatedFlag = 1 << 17

type SeededMember = {
  discordUserId: string
  displayName: string
  username: string
}

type SeededChannel = {
  category?: string
  discordChannelId: string
  id: string
  isThread: boolean
  name: string
  position?: number
  topic?: string
}

type ScriptedChannel = {
  flags: ChannelFlagsBitField
  guild: { channels: { cache: Collection<string, unknown> }; id: string }
  guildId: string
  id: string
  isDMBased: () => boolean
  isTextBased: () => boolean
  isThread: () => boolean
  name: string
  parent: ScriptedChannel | null
}

type SeededMessage = {
  attachments: ObservedAttachment[]
  author: SeededMember
  channelId: string
  content: string
  discordChannelId: string
  discordCreatedAt: string
  discordMessageId: string
  id: string
  jumpUrl: string
  repliedTo: {
    discordMessageId: string
    jumpUrl: string
    messageId: string
  } | null
}

async function withADistinctInstant<Event>(recording: Promise<Event>) {
  const recorded = await recording

  await waitForTheStoreClockToTick()

  return recorded
}

function jumpUrl(discordChannelId: string, discordMessageId: string) {
  return `https://discord.com/channels/${ownerContext().owner.guildId}/${discordChannelId}/${discordMessageId}`
}

function observedReplyReference({
  discordChannelId,
  discordMessageId,
}: {
  discordChannelId: string
  discordMessageId: string
}) {
  return {
    discordChannelId,
    discordGuildId: ownerContext().owner.guildId,
    discordMessageId,
  }
}

function member({
  displayName,
  username,
}: {
  displayName: string
  username: string
}): SeededMember {
  return { discordUserId: nextDiscordId(), displayName, username }
}

async function connectGateway() {
  return await withADistinctInstant(
    fromSuccess(recordGatewayConnection)({}, ownerContext())
  )
}

async function identifyAsBot(bot: SeededMember) {
  const identified = await withADistinctInstant(
    handleGatewayIdentified(bot.discordUserId)
  )

  if (!identified?.success) {
    throw new Error(
      'The fake gateway feed could not record which bot user it authenticated as'
    )
  }

  return bot
}

type GatewayListener = (...happening: unknown[]) => Promise<unknown>

function listenToTheGateway(knownChannels: ScriptedChannel[] = []) {
  const listeners = new Map<string, GatewayListener>()
  const on = (event: string, listener: GatewayListener) => {
    listeners.set(event, listener)
  }
  const scriptedClient = {
    channels: {
      cache: new Collection(
        knownChannels.map((channel) => [channel.id, channel])
      ),
    },
    guilds: { cache: new Collection() },
    on,
    ws: { on },
  } as unknown as Client

  registerGatewayListeners(scriptedClient, {
    fetchChannelHistory: async () => [],
    fetchLastMessageIds: async () => [],
    isChannelGone: async () => false,
  })

  return async (event: string, ...happening: unknown[]) => {
    const listen = listeners.get(event)

    if (!listen) {
      throw new Error(
        `The gateway listeners ignore ${event}, so the fake feed cannot make it happen`
      )
    }

    await withADistinctInstant(listen(...happening))
  }
}

async function disconnectGateway({
  failedAttempts = 0,
}: { failedAttempts?: number } = {}) {
  const dispatch = listenToTheGateway()

  await dispatch(Events.ShardReconnecting)

  const lostBefore = await readTheStoreInstant()

  for (let attempt = 0; attempt < failedAttempts; attempt += 1) {
    await dispatch(Events.ShardReconnecting)
  }

  return { lostBefore }
}

async function comeBackOnlineKnowing(knownChannels: ScriptedChannel[]) {
  await listenToTheGateway(knownChannels)(Events.ShardReady)
}

function scriptChannel({
  category,
  discordChannelId = nextDiscordId(),
  holdsMessages,
  name,
}: {
  category?: ScriptedChannel
  discordChannelId?: string
  holdsMessages: boolean
  name: string
}): ScriptedChannel {
  const guildId = ownerContext().owner.guildId

  return {
    flags: new ChannelFlagsBitField(),
    guild: { channels: { cache: new Collection() }, id: guildId },
    guildId,
    id: discordChannelId,
    isDMBased: () => false,
    isTextBased: () => holdsMessages,
    isThread: () => false,
    name,
    parent: category ?? null,
  }
}

async function createInDiscord(channel: ScriptedChannel) {
  await listenToTheGateway()(Events.ChannelCreate, channel)
}

function hiddenFromTheBot(channel: ScriptedChannel): ScriptedChannel {
  return {
    ...channel,
    flags: new ChannelFlagsBitField(channelObfuscatedFlag),
    name: '___hidden___',
  }
}

async function updateInDiscord(before: ScriptedChannel, now: ScriptedChannel) {
  now.guild.channels.cache.set(now.id, now)
  await listenToTheGateway()(Events.ChannelUpdate, before, now)
}

async function hideFromTheBot(channel: ScriptedChannel) {
  await updateInDiscord(channel, hiddenFromTheBot(channel))
}

async function showToTheBot(channel: ScriptedChannel) {
  await updateInDiscord(hiddenFromTheBot(channel), channel)
}

async function observeChannel({
  category,
  isThread = false,
  name,
  position,
  topic,
}: {
  category?: string
  isThread?: boolean
  name: string
  position?: number
  topic?: string
}): Promise<SeededChannel> {
  const observed = {
    category,
    discordChannelId: nextDiscordId(),
    isThread,
    name,
    position,
    topic,
  }
  const { channelId } = await withADistinctInstant(
    fromSuccess(recordChannelSnapshot)(observed, ownerContext())
  )

  return { ...observed, id: channelId }
}

async function archiveThread(thread: SeededChannel) {
  await withADistinctInstant(
    fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      ownerContext()
    )
  )
}

async function lookUpRefusedThreads({ deleted }: { deleted: SeededChannel[] }) {
  const refused = await fromSuccess(listRefusedArchivedThreads)(
    {},
    ownerContext()
  )

  for (const { id } of refused) {
    await withADistinctInstant(
      fromSuccess(recordChannelRemovalIfGone)(
        {
          channelId: id,
          isChannelGone: async (discordChannelId: string) =>
            deleted.some(
              (channel) => channel.discordChannelId === discordChannelId
            ),
        },
        ownerContext()
      )
    )
  }
}

async function loseChannel(channel: SeededChannel) {
  await withADistinctInstant(
    fromSuccess(recordChannelRemoval)(
      { discordChannelId: channel.discordChannelId },
      ownerContext()
    )
  )

  return channel
}

async function postMessage({
  answering,
  attachments = [],
  author,
  channel,
  content,
  discordCreatedAt,
  embeds = [],
  mentioning = [],
}: {
  answering?: SeededMessage
  attachments?: ObservedAttachment[]
  author: SeededMember
  channel: SeededChannel
  content: string
  discordCreatedAt: string
  embeds?: ObservedEmbed[]
  mentioning?: SeededMember[]
}): Promise<SeededMessage> {
  const discordMessageId = nextDiscordId()
  const { messageId } = await withADistinctInstant(
    fromSuccess(recordIncomingMessage)(
      {
        attachments,
        author,
        channel: {
          category: channel.category,
          discordChannelId: channel.discordChannelId,
          isThread: channel.isThread,
          name: channel.name,
          position: channel.position,
          topic: channel.topic,
        },
        content,
        discordCreatedAt,
        discordMessageId,
        embeds,
        mentionedDiscordUserIds: mentioning.map(
          (member) => member.discordUserId
        ),
        repliedTo: answering && observedReplyReference(answering),
      },
      ownerContext()
    )
  )

  return {
    attachments,
    author,
    channelId: channel.id,
    content,
    discordChannelId: channel.discordChannelId,
    discordCreatedAt,
    discordMessageId,
    id: messageId,
    jumpUrl: jumpUrl(channel.discordChannelId, discordMessageId),
    repliedTo: answering
      ? {
          discordMessageId: answering.discordMessageId,
          jumpUrl: answering.jumpUrl,
          messageId: answering.id,
        }
      : null,
  }
}

async function editMessage(
  message: SeededMessage,
  content: string,
  {
    attachments = [],
    embeds = [],
    mentioning = [],
  }: {
    attachments?: ObservedAttachment[]
    embeds?: ObservedEmbed[]
    mentioning?: SeededMember[]
  } = {}
) {
  await withADistinctInstant(
    fromSuccess(recordMessageEdit)(
      {
        attachments,
        content,
        discordMessageId: message.discordMessageId,
        embeds,
        mentionedDiscordUserIds: mentioning.map(
          (member) => member.discordUserId
        ),
      },
      ownerContext()
    )
  )

  return {
    ...message,
    attachments,
    content,
    previousContent: message.content,
  }
}

async function deleteMessage(message: SeededMessage) {
  await withADistinctInstant(
    fromSuccess(recordMessageDeletion)(
      { discordMessageId: message.discordMessageId },
      ownerContext()
    )
  )

  return message
}

function recordedByTheGateway(
  recorded: Record<string, Result<unknown>> | undefined
) {
  if (!recorded) {
    throw new Error(
      'The fake gateway feed aimed a reaction at a server this deployment does not manage'
    )
  }

  for (const [what, result] of Object.entries(recorded)) {
    if (!result.success) {
      throw new Error(
        `The fake gateway feed could not record the ${what} of a reaction: ${result.errors.map((error) => error.message).join(', ')}`
      )
    }
  }

  return recorded
}

async function reactToMessage({
  emoji,
  message,
  reactor,
}: {
  emoji: string
  message: SeededMessage
  reactor: SeededMember
}) {
  return recordedByTheGateway(
    await withADistinctInstant(
      handleReactionAdded({
        discordGuildId: ownerContext().owner.guildId,
        discordMessageId: message.discordMessageId,
        emoji: { name: emoji },
        reactorDiscordUserId: reactor.discordUserId,
      })
    )
  )
}

async function undoReaction({
  emoji,
  message,
  reactor,
}: {
  emoji: string
  message: SeededMessage
  reactor: SeededMember
}) {
  return recordedByTheGateway(
    await withADistinctInstant(
      handleReactionRemoved({
        discordGuildId: ownerContext().owner.guildId,
        discordMessageId: message.discordMessageId,
        emoji: { name: emoji },
        reactorDiscordUserId: reactor.discordUserId,
      })
    )
  )
}

async function clearReactions({
  emoji,
  message,
}: {
  emoji?: string
  message: SeededMessage
}) {
  return recordedByTheGateway(
    await withADistinctInstant(
      handleReactionsCleared({
        discordGuildId: ownerContext().owner.guildId,
        discordMessageId: message.discordMessageId,
        emoji: emoji === undefined ? undefined : { name: emoji },
      })
    )
  )
}

function draftHistory({
  answering,
  attachments = [],
  author,
  content,
  discordCreatedAt,
  embeds = [],
  mentioning = [],
  reactedTo = [],
  reactorsDiscordRefusedToList = false,
}: {
  answering?: { channel: SeededChannel; message: BackfilledMessage }
  attachments?: ObservedAttachment[]
  author: SeededMember
  content: string
  discordCreatedAt: string
  embeds?: ObservedEmbed[]
  mentioning?: SeededMember[]
  reactedTo?: { emoji: string; reactors: SeededMember[] }[]
  reactorsDiscordRefusedToList?: boolean
}): BackfilledMessage {
  return {
    attachments,
    author,
    content,
    discordCreatedAt,
    discordMessageId: nextDiscordId(),
    embeds,
    mentionedDiscordUserIds: mentioning.map((member) => member.discordUserId),
    reactions: reactorsDiscordRefusedToList
      ? undefined
      : reactedTo.map(({ emoji, reactors }) => ({
          emoji: { animated: false, name: emoji },
          reactorDiscordUserIds: reactors.map((member) => member.discordUserId),
        })),
    repliedTo:
      answering &&
      observedReplyReference({
        discordChannelId: answering.channel.discordChannelId,
        discordMessageId: answering.message.discordMessageId,
      }),
  }
}

const readWithoutReadMessageHistory = makeChannelHistoryFetcher({
  channels: {
    fetch: async () => ({
      flags: new ChannelFlagsBitField(),
      isDMBased: () => false,
      isTextBased: () => true,
      isThread: () => false,
      isVoiceBased: () => false,
      messages: { fetch: async () => new Collection() },
      permissionsFor: () => new PermissionsBitField('ViewChannel'),
    }),
  },
  user: {},
} as unknown as Client)

async function backfillChannel({
  channel,
  history,
  pageLimit,
  refusedByDiscord = false,
  withoutReadMessageHistory = false,
}: {
  channel: SeededChannel
  history: BackfilledMessage[]
  pageLimit?: number
  refusedByDiscord?: boolean
  withoutReadMessageHistory?: boolean
}) {
  const fetchChannelHistory: FetchChannelHistory = async (request) => {
    const { afterDiscordMessageId, limit } = request

    if (refusedByDiscord) throw new ChannelHistoryRefusedError('Missing Access')
    if (withoutReadMessageHistory) {
      return await readWithoutReadMessageHistory(request)
    }

    return history
      .filter(
        ({ discordMessageId }) =>
          BigInt(discordMessageId) > BigInt(afterDiscordMessageId)
      )
      .slice(0, limit)
  }

  const run = await withADistinctInstant(
    fromSuccess(runChannelBackfill)(
      { channelId: channel.id, fetchChannelHistory, pageLimit },
      ownerContext()
    )
  )

  return {
    ...run,
    messages: history.map((message) => ({
      ...message,
      channelId: channel.id,
      discordChannelId: channel.discordChannelId,
      jumpUrl: jumpUrl(channel.discordChannelId, message.discordMessageId),
    })),
  }
}

async function backfillWhatIsMissingFrom(
  walk: Parameters<typeof backfillChannel>[0]
) {
  const missingHistory = await fromSuccess(listChannelsMissingHistory)(
    { discordChannelIds: [walk.channel.discordChannelId] },
    ownerContext()
  )

  if (missingHistory.length === 0) return undefined

  return await backfillChannel(walk)
}

type Sweep = {
  lastMessageIds: ChannelLastMessageId[]
  walkingTheHistoryOf?: {
    channel: SeededChannel
    history: BackfilledMessage[]
    pageLimit?: number
    refusedByDiscord?: boolean
  }[]
}

async function sweepChannels({
  lastMessageIds,
  walkingTheHistoryOf = [],
}: Sweep) {
  const { channelIds: sweptChannelIds } = await withADistinctInstant(
    fromSuccess(runBackfillSweep)(
      { fetchLastMessageIds: async () => lastMessageIds },
      ownerContext()
    )
  )
  const walked = []

  for (const walk of walkingTheHistoryOf) {
    if (!sweptChannelIds.includes(walk.channel.id)) continue

    walked.push(await backfillChannel(walk))
  }

  return {
    messages: walked.flatMap((run) => run.messages),
    runs: walked,
    sweptChannelIds,
  }
}

async function reconnectGateway({
  activeThreadDiscordChannelIds,
  ...sweep
}: Sweep & { activeThreadDiscordChannelIds: string[] }) {
  await connectGateway()
  await withADistinctInstant(
    fromSuccess(reconcileThreadArchivings)(
      { activeThreadDiscordChannelIds },
      ownerContext()
    )
  )

  return await sweepChannels(sweep)
}

const feed = {
  archiveThread,
  backfillChannel,
  backfillWhatIsMissingFrom,
  clearReactions,
  comeBackOnlineKnowing,
  connectGateway,
  createInDiscord,
  deleteMessage,
  disconnectGateway,
  draftHistory,
  editMessage,
  hiddenFromTheBot,
  hideFromTheBot,
  identifyAsBot,
  lookUpRefusedThreads,
  loseChannel,
  member,
  observeChannel,
  postMessage,
  reactToMessage,
  reconnectGateway,
  scriptChannel,
  showToTheBot,
  sweepChannels,
  undoReaction,
}

export { feed }
export type { SeededChannel, SeededMember, SeededMessage }
