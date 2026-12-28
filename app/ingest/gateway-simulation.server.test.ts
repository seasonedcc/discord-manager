import { createHash } from 'node:crypto'
import { setImmediate as letVitestReport } from 'node:timers/promises'
import {
  ChannelFlagsBitField,
  ChannelType,
  type Client,
  Collection,
  Events,
  GatewayDispatchEvents,
  MessageFlagsBitField,
  PermissionsBitField,
  Routes,
  Status,
} from 'discord.js'
import { vi } from 'vitest'
import { ownerContext } from '~/business/auth.server'
import {
  type BackfilledMessage,
  ChannelHistoryRefusedError,
  type FetchChannelHistory,
  type FetchLastMessageIds,
  type IsChannelGone,
} from '~/business/ingestion.common'
import {
  backfillChannel,
  backfillIngestedChannels,
  recordRemovalsOfGoneThreads,
} from '~/business/ingestion.server'
import { afterEach, db, describe, expect, it } from '~/test/prelude'
import { waitForTheStoreClockToTick } from '~/test/store-clock'
import {
  makeChannelHistoryFetcher,
  makeLastMessageIdsFetcher,
  registerGatewayListeners,
} from './gateway.server'

const channelObfuscatedFlag = 1 << 17
const eventsPerSequence = 70
const sequenceCount = Number(process.env.SIMULATED_SEQUENCES ?? 50)
const seeds = Array.from({ length: sequenceCount }, (_, index) => index + 1)

vi.mock('~/business/ingestion.common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/business/ingestion.common')>()),
  backfillPageLimit: 2,
  backfillPageSize: 2,
}))

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await letVitestReport()
})

type SimulatedChannel = {
  discordChannelId: string
  handed: object
  hasArchivedUnseen: boolean
  isArchived: boolean
  isExcusedUntilItsNextPost: boolean
  isHidden: boolean
  isKnownToBeRefused: boolean
  isRefused: boolean
  isRefusedByAnEmptyAnswer: boolean
  isThread: boolean
  isUnannounced: boolean
  messages: BackfilledMessage[]
  name: string
}

type QueuedJob = {
  channelId?: string
  isSweep: boolean
  run: () => Promise<void>
}

function readAnEmptyAnswer({
  isConnected,
  isKnownToBeRefused,
}: {
  isConnected: boolean
  isKnownToBeRefused: boolean
}) {
  return makeChannelHistoryFetcher({
    channels: {
      fetch: async () => ({
        flags: new ChannelFlagsBitField(),
        guild: {
          available: true,
          shard: { status: isConnected ? Status.Ready : Status.Connecting },
        },
        isDMBased: () => false,
        isTextBased: () => true,
        isThread: () => false,
        isVoiceBased: () => false,
        messages: { fetch: async () => new Collection() },
        permissionsFor: () =>
          new PermissionsBitField(
            isKnownToBeRefused ? 'ViewChannel' : 'ReadMessageHistory'
          ),
      }),
    },
    user: {},
  } as unknown as Client)
}

let issuedSnowflakes = 0

function nextSnowflake() {
  issuedSnowflakes += 1

  return (100000000000000000n + BigInt(issuedSnowflakes)).toString()
}

function seededRandom(seed: number) {
  let draws = 0

  return () => {
    draws += 1

    return (
      createHash('sha256').update(`${seed}/${draws}`).digest().readUInt32BE() /
      2 ** 32
    )
  }
}

function writeMessages(count: number) {
  return Array.from({ length: count }, (): BackfilledMessage => {
    const discordMessageId = nextSnowflake()

    return {
      attachments: [],
      author: { discordUserId: '1', displayName: 'Ada', username: 'ada' },
      content: `message ${discordMessageId}`,
      discordCreatedAt: new Date(
        Date.UTC(2026, 0, 1) + issuedSnowflakes * 1000
      ).toISOString(),
      discordMessageId,
      embeds: [],
      mentionedDiscordUserIds: [],
      reactions: [],
    }
  })
}

function openChannel(name: string, { isThread }: { isThread: boolean }) {
  return {
    discordChannelId: nextSnowflake(),
    handed: {},
    hasArchivedUnseen: false,
    isArchived: false,
    isExcusedUntilItsNextPost: false,
    isHidden: false,
    isKnownToBeRefused: false,
    isRefused: false,
    isRefusedByAnEmptyAnswer: false,
    isThread,
    isUnannounced: false,
    messages: writeMessages(5),
    name,
  }
}

function isActive({ isArchived }: SimulatedChannel) {
  return !isArchived
}

function isListed({ isArchived, isHidden }: SimulatedChannel) {
  return !isArchived && !isHidden
}

function isRemembered({ hasArchivedUnseen, isArchived }: SimulatedChannel) {
  return !isArchived || hasArchivedUnseen
}

function flagsOf({ isHidden }: SimulatedChannel) {
  return new ChannelFlagsBitField(isHidden ? channelObfuscatedFlag : 0)
}

function asDiscordHandsIt(channel: SimulatedChannel) {
  const { discordChannelId, hasArchivedUnseen, isThread, name } = channel

  return Object.assign(channel.handed, {
    archived: isThread ? channel.isArchived && !hasArchivedUnseen : undefined,
    flags: flagsOf(channel),
    guildId: ownerContext().owner.guildId,
    id: discordChannelId,
    isDMBased: () => false,
    isTextBased: () => true,
    isThread: () => isThread,
    name,
    parent: isThread ? asDiscordHandsTheForumOf(channel) : null,
    parentId: isThread ? forumOf(channel) : null,
    ...(channel.isUnannounced && {
      archived: null,
      name: undefined,
      parent: null,
      parentId: null,
    }),
  })
}

function asDiscordHandsTheForumOf(thread: SimulatedChannel) {
  return {
    flags: flagsOf(thread),
    guildId: ownerContext().owner.guildId,
    id: forumOf(thread),
    isDMBased: () => false,
    isTextBased: () => false,
    isThread: () => false,
    name: 'a forum',
    parent: null,
    parentId: null,
  }
}

function forumOf({ discordChannelId }: SimulatedChannel) {
  return `the forum of ${discordChannelId}`
}

function asDiscordUpdates(channel: SimulatedChannel) {
  const handed = asDiscordHandsIt(channel)
  const guild = {
    channels: {
      cache: new Collection(isRemembered(channel) ? [[handed.id, handed]] : []),
    },
  }

  return {
    ...(channel.isThread ? asDiscordHandsTheForumOf(channel) : handed),
    guild,
  }
}

function asDiscordLists(channel: SimulatedChannel) {
  const { discordChannelId, isThread, messages } = channel

  return {
    id: discordChannelId,
    last_message_id: messages.at(-1)?.discordMessageId ?? null,
    parent_id: isThread ? forumOf(channel) : null,
    type: isThread ? ChannelType.PublicThread : ChannelType.GuildText,
  }
}

function asDiscordDelivers(
  channel: SimulatedChannel,
  { author, content, discordCreatedAt, discordMessageId }: BackfilledMessage
) {
  return {
    attachments: new Collection(),
    author: { ...author, id: author.discordUserId },
    channel: asDiscordHandsIt(channel),
    channelId: channel.discordChannelId,
    content,
    createdAt: new Date(discordCreatedAt),
    embeds: [],
    flags: new MessageFlagsBitField(),
    id: discordMessageId,
    inGuild: () => true,
    mentions: { users: new Collection() },
  }
}

async function missingMessagesOf(channel: SimulatedChannel) {
  const stored = await db()
    .selectFrom('messages')
    .innerJoin('channels', 'channels.id', 'messages.channelId')
    .select('messages.discordMessageId')
    .where('channels.discordChannelId', '=', channel.discordChannelId)
    .execute()
  const storedIds = stored.map(({ discordMessageId }) => discordMessageId)

  return channel.messages
    .map(({ discordMessageId }) => discordMessageId)
    .filter((discordMessageId) => !storedIds.includes(discordMessageId))
    .map((discordMessageId) => `${discordMessageId} in ${channel.name}`)
}

function simulateDiscord(events: string[], isConnected: () => boolean) {
  const channels = [
    openChannel('the channel', { isThread: false }),
    openChannel('thread A', { isThread: true }),
    openChannel('thread B', { isThread: true }),
  ]
  const threads = channels.filter(({ isThread }) => isThread)
  let answersLeft = Number.POSITIVE_INFINITY

  function answer() {
    if (answersLeft === 0) throw new Error('Discord answered 500')

    answersLeft -= 1
  }

  function channelUnder(discordChannelId: string) {
    const channel = channels.find(
      (candidate) => candidate.discordChannelId === discordChannelId
    )

    if (!channel) throw new Error('Discord never had that channel')

    return channel
  }

  const fetchChannelHistory: FetchChannelHistory = async (request) => {
    const { afterDiscordMessageId, discordChannelId, limit } = request
    const channel = channelUnder(discordChannelId)

    events.push(`  asks for ${channel.name} after ${afterDiscordMessageId}`)
    answer()

    if (channel.isRefused && !channel.isRefusedByAnEmptyAnswer) {
      channel.isExcusedUntilItsNextPost ||= !isListed(channel)

      throw new ChannelHistoryRefusedError('Missing Access')
    }

    const page = channel.isRefused
      ? []
      : channel.messages
          .filter(
            ({ discordMessageId }) =>
              BigInt(discordMessageId) > BigInt(afterDiscordMessageId)
          )
          .slice(0, limit)

    if (page.length > 0) return page

    channel.isExcusedUntilItsNextPost ||=
      channel.isArchived && channel.isKnownToBeRefused

    return await readAnEmptyAnswer({
      isConnected: isConnected(),
      isKnownToBeRefused: channel.isKnownToBeRefused,
    })(request)
  }

  const isChannelGone: IsChannelGone = async (discordChannelId) => {
    events.push(`  asks if ${channelUnder(discordChannelId).name} still exists`)
    answer()

    return false
  }

  const memory = {
    _add: ({ id }: ReturnType<typeof asDiscordLists>) => {
      channelUnder(id).isUnannounced = false
    },
    get cache() {
      return new Collection<string, unknown>([
        ...threads.map(
          (thread) =>
            [forumOf(thread), asDiscordHandsTheForumOf(thread)] as const
        ),
        ...channels
          .filter(isRemembered)
          .map(
            (channel) =>
              [channel.discordChannelId, asDiscordHandsIt(channel)] as const
          ),
      ])
    },
  }

  async function list(route: string) {
    return route === Routes.guildActiveThreads(ownerContext().owner.guildId)
      ? { threads: threads.filter(isActive).map(asDiscordLists) }
      : channels
          .filter(({ isHidden, isThread }) => !isHidden && !isThread)
          .map(asDiscordLists)
  }

  const client = {
    channels: memory,
    guilds: {
      cache: {
        get: () => ({
          channels: memory,
          id: ownerContext().owner.guildId,
        }),
      },
    },
    rest: { get: list },
  }

  const fetchLastMessageIds: FetchLastMessageIds = async () => {
    events.push('  asks for the last message of every channel')
    answer()

    return await makeLastMessageIdsFetcher(client as unknown as Client)()
  }

  return {
    channels,
    client,
    fetchChannelHistory,
    fetchLastMessageIds,
    goDownAfter: (answers: number) => {
      answersLeft = answers
    },
    isChannelGone,
    isDown: () => answersLeft === 0,
    learnPermissions: () => {
      if (!isConnected()) return

      for (const channel of channels) {
        channel.isKnownToBeRefused = channel.isRefusedByAnEmptyAnswer
      }
    },
    threads,
  }
}

type GatewayListener = (...happening: unknown[]) => Promise<unknown>

function startADaemon(discord: ReturnType<typeof simulateDiscord>) {
  const listeners = new Map<string, GatewayListener>()
  const on = (event: string, listener: GatewayListener) =>
    listeners.set(event, listener)

  registerGatewayListeners(
    { ...discord.client, on, ws: { on } } as unknown as Client,
    discord
  )

  return async (event: string, ...happening: unknown[]) => {
    const listen = listeners.get(event)

    if (!listen) throw new Error(`the daemon does not listen for ${event}`)

    await listen(...happening)
  }
}

async function simulate(seed: number) {
  const random = seededRandom(seed)
  const chance = (probability: number) => random() < probability
  const oneOf = <Item>(items: Item[]) =>
    items[Math.floor(random() * items.length)]

  const events: string[] = []
  const discord = simulateDiscord(events, () => isConnected)
  const forgetsUnfinishedRuns = chance(0.5)
  let hear = startADaemon(discord)
  let isUnreliable = true
  let isRunning = false
  let isConnected = false
  let queue: QueuedJob[] = []
  let lookUpGoneThreads: QueuedJob['run'] | undefined

  function enqueue(job: QueuedJob) {
    const isWaiting = queue.some(
      ({ channelId, isSweep }) =>
        channelId === job.channelId && isSweep === job.isSweep
    )

    if (!isWaiting) queue.push(job)
  }

  vi.stubEnv('DISCORD_GUILD_ID', nextSnowflake())
  vi.spyOn(backfillIngestedChannels, 'enqueue').mockImplementation((sweep) => {
    enqueue({
      isSweep: true,
      run: () => backfillIngestedChannels.run(sweep),
    })
  })
  vi.spyOn(backfillChannel, 'enqueue').mockImplementation((backfill) => {
    enqueue({
      channelId: backfill.channelId,
      isSweep: false,
      run: () => backfillChannel.run(backfill),
    })
  })

  vi.spyOn(recordRemovalsOfGoneThreads, 'enqueue').mockImplementation(
    (lookup) => {
      lookUpGoneThreads = () => recordRemovalsOfGoneThreads.run(lookup)
    }
  )

  async function happen(event: string, act = async () => {}) {
    events.push(event)
    await act()
    await waitForTheStoreClockToTick()
  }

  async function post(channel: SimulatedChannel, messageCount: number) {
    const messages = writeMessages(messageCount)
    const isRevived = channel.isArchived
    const isDelivered = isConnected && !channel.isHidden
    const isRevivalReported = isRevived && isDelivered && chance(0.5)

    channel.isArchived = false
    channel.hasArchivedUnseen = false
    channel.isExcusedUntilItsNextPost =
      !isDelivered && (isRevived || channel.isExcusedUntilItsNextPost)
    channel.messages.push(...messages)

    await happen(
      `${messageCount} new in ${channel.name} from ${messages[0].discordMessageId} on${isRevived ? ', reviving it' : ''}${isRevivalReported ? ' with a thread update' : ''}`,
      async () => {
        if (!isDelivered) return

        if (isRevivalReported) await hearAnUpdateOf(channel)

        for (const message of messages) {
          await hear(Events.MessageCreate, asDiscordDelivers(channel, message))
        }
      }
    )
  }

  async function hearAnUpdateOf(thread: SimulatedChannel) {
    thread.isUnannounced = false
    await hear(Events.ThreadUpdate, undefined, asDiscordHandsIt(thread))
  }

  async function hearTheThreadListOf(channel: SimulatedChannel) {
    const active = [channel].filter(isListed)

    await hear(GatewayDispatchEvents.ThreadListSync, {
      channel_ids: [forumOf(channel)],
      guild_id: ownerContext().owner.guildId,
      threads: active.map(({ discordChannelId }) => ({ id: discordChannelId })),
    })
    channel.hasArchivedUnseen = false
    if (isListed(channel)) channel.isUnannounced = false
    await hear(
      Events.ThreadListSync,
      new Collection(
        active.map((thread) => [
          thread.discordChannelId,
          asDiscordHandsIt(thread),
        ])
      )
    )
  }

  async function archive(thread: SimulatedChannel) {
    if (thread.isArchived) return

    const isSeen = isConnected && !thread.isHidden

    thread.isArchived = true
    thread.hasArchivedUnseen = !isSeen

    await happen(`${thread.name} archives`, async () => {
      if (isSeen) await hearAnUpdateOf(thread)
    })
  }

  async function changeAccess(
    channel: SimulatedChannel,
    hidesWhatItRefuses = chance(0.5)
  ) {
    const wasHidden = channel.isHidden

    channel.isRefused = !channel.isRefused
    channel.isHidden = channel.isRefused && hidesWhatItRefuses
    channel.isRefusedByAnEmptyAnswer =
      channel.isRefused && !channel.isHidden && chance(0.5)
    discord.learnPermissions()

    const isAnnounced =
      isConnected && (channel.isHidden || wasHidden || chance(0.5))
    const isRevealed = isAnnounced && wasHidden
    const bringsThreadsFirst = isRevealed && channel.isThread && chance(0.5)

    await happen(
      `Discord ${channel.isRefused ? 'refuses' : 'allows'} reading ${channel.name}${channel.isHidden ? ', and hides it' : ''}${channel.isRefusedByAnEmptyAnswer ? ', with an empty answer' : ''}${isAnnounced ? ', with a channel update' : ''}${bringsThreadsFirst ? ' after the thread list' : ''}`,
      async () => {
        if (!isAnnounced) return
        if (bringsThreadsFirst) await hearTheThreadListOf(channel)

        await hear(Events.ChannelUpdate, undefined, asDiscordUpdates(channel))

        if (isRevealed && channel.isThread && !bringsThreadsFirst) {
          await hearTheThreadListOf(channel)
        }
      }
    )
  }

  async function hideForAMoment(channel: SimulatedChannel) {
    if (channel.isRefused) return

    await changeAccess(channel, true)
    await post(channel, 1)
    if (channel.isThread && chance(0.5)) await archive(channel)
    await changeAccess(channel)
    await post(channel, 1)
  }

  async function hideWhileAway(channel: SimulatedChannel) {
    if (channel.isRefused) return

    await disconnect()
    await changeAccess(channel, true)
    await connect()
    await runEveryJob()
    await post(channel, 1)
    await changeAccess(channel)
    await post(channel, 1)
  }

  async function connect() {
    if (isConnected) return

    isConnected = true
    for (const thread of discord.threads) {
      thread.hasArchivedUnseen = false
      thread.isUnannounced = isListed(thread) && chance(0.5)
    }
    discord.learnPermissions()

    if (isUnreliable && isRunning && chance(0.3)) {
      await post(oneOf(discord.channels), 1)

      if (chance(0.3)) return await disconnect()
    }

    isRunning = true

    await happen('the bot connects', () => hear(Events.ShardReady))
  }

  async function disconnect() {
    if (!isConnected) return

    isConnected = false

    await happen('the bot disconnects', () => hear(Events.ShardReconnecting))
  }

  async function failToReconnect() {
    if (isConnected) return

    await happen('an attempt to reconnect fails', () =>
      hear(Events.ShardReconnecting)
    )
  }

  async function kill() {
    if (!isRunning) return

    isRunning = false
    isConnected = false
    queue = []
    hear = startADaemon(discord)

    await happen('the daemon is killed')
  }

  async function runNextJob() {
    const job = queue.shift()

    if (!job) return

    const others = [...queue]
    const answers =
      isUnreliable && chance(0.4) ? oneOf([0, 1]) : Number.POSITIVE_INFINITY

    discord.goDownAfter(answers)

    await happen(
      `a ${job.isSweep ? 'sweep' : 'backfill'} runs${Number.isFinite(answers) ? ` while Discord goes down, answers left: ${answers}` : ''}`,
      async () => {
        try {
          await job.run()

          while (lookUpGoneThreads) {
            const lookUp = lookUpGoneThreads

            lookUpGoneThreads = undefined
            await lookUp()
          }
        } catch (error) {
          if (!discord.isDown() && isConnected) throw error

          enqueue(job)
        }
      }
    )

    if (isUnreliable && forgetsUnfinishedRuns && !job.isSweep) queue = others
  }

  async function runEveryJob() {
    for (let turn = 0; turn < 50; turn += 1) await runNextJob()
  }

  const happenings: { happen: () => Promise<void>; weight: number }[] = [
    {
      happen: () =>
        post(
          oneOf([...discord.channels, ...discord.channels.filter(isActive)]),
          oneOf([1, 1, 2, 2, 5])
        ),
      weight: 5,
    },
    { happen: () => archive(oneOf(discord.threads)), weight: 6 },
    { happen: () => changeAccess(oneOf(discord.channels)), weight: 2 },
    { happen: () => hideForAMoment(oneOf(discord.channels)), weight: 2 },
    { happen: () => hideWhileAway(oneOf(discord.channels)), weight: 2 },
    { happen: connect, weight: 3 },
    { happen: disconnect, weight: 2 },
    { happen: failToReconnect, weight: 3 },
    { happen: kill, weight: 1 },
    { happen: runNextJob, weight: 2 },
    { happen: runEveryJob, weight: 6 },
  ]
  const weightedHappenings = happenings.flatMap(({ happen, weight }) =>
    Array.from({ length: weight }, () => happen)
  )

  async function reconnect() {
    await disconnect()
    await connect()
  }

  async function becomeReliable() {
    isUnreliable = false

    for (const channel of discord.channels) {
      if (channel.isRefused) await changeAccess(channel)
    }
  }

  async function reviveArchivedThreads() {
    for (const thread of discord.threads) {
      if (!thread.isArchived) continue
      if (!thread.isExcusedUntilItsNextPost && chance(0.5)) continue

      await post(thread, 1)
      if (chance(0.5)) await archive(thread)
    }
  }

  await connect()

  while (events.length < eventsPerSequence) await oneOf(weightedHappenings)()

  await becomeReliable()
  await connect()
  await reviveArchivedThreads()
  await reconnect()
  await runEveryJob()
  await reconnect()
  await runEveryJob()

  for (const channel of discord.channels) {
    if (channel.isThread) await archive(channel)

    await runEveryJob()
    await hideForAMoment(channel)
  }

  await runEveryJob()

  const missing = await Promise.all(discord.channels.map(missingMessagesOf))

  await reconnect()
  await runNextJob()

  return {
    events,
    missing: missing.flat(),
    queuedByAQuietSweep: queue.length,
  }
}

describe('registerGatewayListeners', () => {
  it.each(seeds)(
    'leaves no message missing after the random events of seed %i',
    async (seed) => {
      const { events, ...outcome } = await simulate(seed)

      expect(outcome, `Seed ${seed}:\n${events.join('\n')}`).toEqual({
        missing: [],
        queuedByAQuietSweep: 0,
      })
    }
  )
})
