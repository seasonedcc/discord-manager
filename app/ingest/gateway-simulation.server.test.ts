import { createHash } from 'node:crypto'
import { setImmediate as letVitestReport } from 'node:timers/promises'
import type { Result } from 'composable-functions'
import {
  ChannelFlagsBitField,
  type Client,
  Collection,
  PermissionsBitField,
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
  backfillMissingHistory,
  handleChannelSnapshot,
  handleChannelsHidden,
  handleGatewayConnected,
  handleGatewayDisconnected,
  handleIncomingMessage,
  makeChannelHistoryFetcher,
} from './gateway.server'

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
  isArchived: boolean
  isExcusedUntilItsNextPost: boolean
  isHidden: boolean
  isKnownToBeRefused: boolean
  isRefused: boolean
  isRefusedByAnEmptyAnswer: boolean
  isThread: boolean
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
    isArchived: false,
    isExcusedUntilItsNextPost: false,
    isHidden: false,
    isKnownToBeRefused: false,
    isRefused: false,
    isRefusedByAnEmptyAnswer: false,
    isThread,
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

function observe(channel: SimulatedChannel) {
  return {
    archived: channel.isThread ? channel.isArchived : undefined,
    discordChannelId: channel.discordChannelId,
    discordGuildId: ownerContext().owner.guildId,
    isThread: channel.isThread,
    name: channel.name,
  }
}

async function recorded<Recorded>(
  handling: Promise<Result<Recorded> | undefined>
) {
  const result = await handling

  if (!result?.success) {
    throw new Error('the simulated gateway failed to record an event')
  }

  return result.data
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

  const fetchLastMessageIds: FetchLastMessageIds = async () => {
    events.push('  asks for the last message of every channel')
    answer()

    return channels.filter(isListed).map(({ discordChannelId, messages }) => ({
      discordChannelId,
      lastDiscordMessageId: messages.at(-1)?.discordMessageId ?? null,
    }))
  }

  return {
    channels,
    fetchActiveThreadDiscordChannelIds: async () =>
      threads.filter(isListed).map(({ discordChannelId }) => discordChannelId),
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
    observeChannels: () => channels.filter(isListed).map(observe),
    observeChannelsWithoutMessages: () => [],
    threads,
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
    channel.isExcusedUntilItsNextPost =
      !isDelivered && (isRevived || channel.isExcusedUntilItsNextPost)
    channel.messages.push(...messages)

    await happen(
      `${messageCount} new in ${channel.name} from ${messages[0].discordMessageId} on${isRevived ? ', reviving it' : ''}${isRevivalReported ? ' with a thread update' : ''}`,
      async () => {
        if (!isDelivered) return

        if (isRevivalReported) await update(channel)

        for (const message of messages) {
          const { revivedItsThread } = await recorded(
            handleIncomingMessage({ ...message, channel: observe(channel) })
          )

          if (revivedItsThread) await catchUpWith(channel)
        }
      }
    )
  }

  async function catchUpWith({ discordChannelId }: SimulatedChannel) {
    await recorded(
      backfillMissingHistory({
        ...discord,
        discordChannelIds: [discordChannelId],
      })
    )
  }

  async function update(channel: SimulatedChannel) {
    await recorded(handleChannelSnapshot(observe(channel)))
    await catchUpWith(channel)
  }

  async function archive(thread: SimulatedChannel) {
    if (thread.isArchived) return

    thread.isArchived = true

    await happen(`${thread.name} archives`, async () => {
      if (!isConnected || thread.isHidden) return

      await recorded(handleChannelSnapshot(observe(thread)))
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
      isConnected &&
      !channel.isArchived &&
      (channel.isHidden || wasHidden || chance(0.5))

    await happen(
      `Discord ${channel.isRefused ? 'refuses' : 'allows'} reading ${channel.name}${channel.isHidden ? ', and hides it' : ''}${channel.isRefusedByAnEmptyAnswer ? ', with an empty answer' : ''}${isAnnounced ? ', with a channel update' : ''}`,
      async () => {
        if (!isAnnounced) return
        if (!channel.isHidden) return await update(channel)

        await handleChannelsHidden([channel.discordChannelId])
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

  async function connect() {
    if (isConnected) return

    isConnected = true
    discord.learnPermissions()

    if (isUnreliable && isRunning && chance(0.3)) {
      await post(oneOf(discord.channels), 1)
    }

    isRunning = true

    await happen('the bot connects', async () => {
      await handleGatewayConnected(discord)
    })
  }

  async function disconnect() {
    if (!isConnected) return

    isConnected = false

    await happen('the bot disconnects', async () => {
      await handleGatewayDisconnected()
    })
  }

  async function kill() {
    if (!isRunning) return

    isRunning = false
    isConnected = false
    queue = []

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
    { happen: connect, weight: 3 },
    { happen: disconnect, weight: 2 },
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

describe('handleGatewayConnected', () => {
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
