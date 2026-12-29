import { randomInt } from 'node:crypto'
import { fromSuccess } from 'composable-functions'
import {
  ChannelType,
  Client,
  DiscordAPIError,
  Events,
  GatewayDispatchEvents,
  MessageType,
  OverwriteType,
  Partials,
  PermissionFlagsBits,
  Routes,
  Status,
  type WebSocketShard,
} from 'discord.js'
import { ownerContext } from '~/business/auth.server'
import { listChannels } from '~/business/channels.server'
import { catchUpSince } from '~/business/digests.server'
import { backfillStatusCopy } from '~/business/ingestion-status.common'
import { readIngestionStatus } from '~/business/ingestion-status.server'
import { ChannelHistoryRefusedError } from '~/business/ingestion.common'
import { makeSchedulerRunner } from '~/framework/scheduler.server'
import { afterEach, db, describe, expect, it, vi } from '~/test/prelude'
import { waitForTheStoreClockToTick } from '~/test/store-clock'
import {
  handleChannelSnapshot,
  makeChannelGoneChecker,
  makeChannelHistoryFetcher,
  makeLastMessageIdsFetcher,
  registerGatewayListeners,
} from './gateway.server'

const channelObfuscatedFlag = 1 << 17
const obfuscatedName = '___hidden___'
const botDiscordUserId = '400000000000000001'
const botRoleId = '400000000000000002'

type Refusal = { code: number; message: string; status: number }

type Question =
  | 'a channel'
  | 'the channels'
  | 'the threads'
  | 'a page of messages'

type DiscordChannel = {
  hiddenAnswer?: Refusal | 'no messages'
  id: string
  isArchived?: boolean
  isHidden?: boolean
  isListedWhileHidden?: boolean
  isMissingFromTheGateway?: boolean
  messageIds: string[]
  name: string
  parentId?: string
  topic?: string
  type: ChannelType
}

type PacketHandler = {
  handlePacket: (packet: { d: unknown; t: string }, shard: unknown) => void
}

const missingAccess = { code: 50001, message: 'Missing Access', status: 403 }
const unknownChannel = { code: 10003, message: 'Unknown Channel', status: 404 }

let issuedSnowflakes = 100000000000000000n + BigInt(randomInt(2 ** 47)) * 1000n

function nextSnowflake() {
  issuedSnowflakes += 1n

  return issuedSnowflakes.toString()
}

function aChannel(overrides: Partial<DiscordChannel> = {}): DiscordChannel {
  const id = nextSnowflake()

  return {
    id,
    messageIds: [nextSnowflake(), nextSnowflake()],
    name: `channel-${id}`,
    topic: `topic-${id}`,
    type: ChannelType.GuildText,
    ...overrides,
  }
}

function aThreadOf(
  { id: parentId }: DiscordChannel,
  overrides: Partial<DiscordChannel> = {}
) {
  return aChannel({ parentId, type: ChannelType.PublicThread, ...overrides })
}

function aCategory(overrides: Partial<DiscordChannel> = {}) {
  return aChannel({
    messageIds: [],
    type: ChannelType.GuildCategory,
    ...overrides,
  })
}

function discordHolding(...channels: DiscordChannel[]) {
  const guildId = nextSnowflake()
  const bot = { discriminator: '0', id: botDiscordUserId, username: 'bot' }
  const isThread = ({ type }: DiscordChannel) =>
    type === ChannelType.PublicThread
  const isHidden = (channel: DiscordChannel): boolean => {
    const parent = channels.find(({ id }) => id === channel.parentId)

    return isThread(channel) && parent
      ? isHidden(parent)
      : channel.isHidden === true
  }
  const isActiveThread = (channel: DiscordChannel) =>
    isThread(channel) && !channel.isArchived && !isHidden(channel)
  const fullPayloadOf = (channel: DiscordChannel) => ({
    flags: 0,
    guild_id: guildId,
    id: channel.id,
    last_message_id: channel.messageIds.at(-1) ?? null,
    name: channel.name,
    parent_id: channel.parentId ?? null,
    permission_overwrites: [],
    position: 0,
    topic: channel.topic,
    type: channel.type,
    ...(isThread(channel) && {
      thread_metadata: {
        archive_timestamp: null,
        archived: channel.isArchived === true,
      },
    }),
  })
  const gatewayPayloadOf = (channel: DiscordChannel) =>
    isHidden(channel)
      ? {
          ...fullPayloadOf(channel),
          flags: channelObfuscatedFlag,
          last_message_id: null,
          name: obfuscatedName,
          permission_overwrites: [
            {
              allow: '0',
              deny: PermissionFlagsBits.ViewChannel.toString(),
              id: guildId,
              type: OverwriteType.Role,
            },
          ],
          topic: null,
        }
      : fullPayloadOf(channel)
  const messageIn = (channel: DiscordChannel, messageId: string) => ({
    attachments: [],
    author: { discriminator: '0', id: '1', username: 'ada' },
    channel_id: channel.id,
    channel_type: channel.type,
    content: `message ${messageId}`,
    embeds: [],
    guild_id: guildId,
    id: messageId,
    mentions: [],
    timestamp: '2026-12-01T00:00:00.000Z',
    type: MessageType.Default,
  })
  const refuse = (route: string, { code, message, status }: Refusal) =>
    new DiscordAPIError({ code, message }, code, status, 'GET', route, {})

  async function startTheBot() {
    const client = new Client({
      intents: [],
      partials: [Partials.Channel, Partials.Message, Partials.Reaction],
    })
    const link = { id: 0, status: Status.Ready }
    const asked: string[] = []
    const handling: Promise<unknown>[] = []
    const happenings = new Map<Question, () => Promise<void>>()

    async function answer<Answer>(question: Question, answered: Answer) {
      const happen = happenings.get(question)

      happenings.delete(question)
      await happen?.()

      return answered
    }

    vi.spyOn(client.rest, 'get').mockImplementation(async (route, options) => {
      if (route === Routes.guildChannels(guildId)) {
        return await answer(
          'the channels',
          channels
            .filter((channel) => !isThread(channel))
            .filter(
              (channel) => !isHidden(channel) || channel.isListedWhileHidden
            )
            .map(fullPayloadOf)
        )
      }
      if (route === Routes.guildActiveThreads(guildId)) {
        return await answer('the threads', {
          has_more: false,
          members: [],
          threads: channels
            .filter(isThread)
            .filter(
              (channel) =>
                isActiveThread(channel) || channel.isListedWhileHidden
            )
            .map(fullPayloadOf),
        })
      }

      asked.push(route)

      const channel = channels.find(({ id }) => route.includes(id))

      if (!channel) throw refuse(route, unknownChannel)
      if (route === Routes.channel(channel.id)) {
        await answer('a channel', undefined)
      }
      if (isHidden(channel)) {
        const { hiddenAnswer = missingAccess } = channel

        if (hiddenAnswer === 'no messages') return []

        throw refuse(route, hiddenAnswer)
      }
      if (route === Routes.channel(channel.id)) return fullPayloadOf(channel)

      const after = BigInt(options?.query?.get('after') ?? 0)

      return await answer(
        'a page of messages',
        channel.messageIds
          .filter((messageId) => BigInt(messageId) > after)
          .slice(0, Number(options?.query?.get('limit')))
          .map((messageId) => messageIn(channel, messageId))
      )
    })

    const listen = client.on.bind(client)
    const listenToPackets = client.ws.on.bind(client.ws)

    vi.spyOn(client, 'on').mockImplementation((event, listener) =>
      listen(event, (...args) => {
        handling.push(Promise.resolve(listener(...args)))
      })
    )
    vi.spyOn(client.ws, 'on').mockImplementation((event, listener) =>
      listenToPackets(event, (...args) => {
        handling.push(Promise.resolve(listener(...args)))
      })
    )

    const transports = {
      fetchChannelHistory: makeChannelHistoryFetcher(client),
      fetchLastMessageIds: makeLastMessageIdsFetcher(client),
      isChannelGone: makeChannelGoneChecker(client),
    }

    registerGatewayListeners(client, transports)
    client.ws.shards.set(0, link as WebSocketShard)
    Object.assign(client.ws, { status: Status.Ready })

    async function settle() {
      await Promise.all(handling.splice(0))
      await waitForTheStoreClockToTick()
    }

    function deliver(type: GatewayDispatchEvents, data: unknown) {
      const packets = client.ws as unknown as PacketHandler

      client.ws.emit(type, data, link.id)
      packets.handlePacket({ d: data, t: type }, link)
    }

    async function dispatch(type: GatewayDispatchEvents, data: unknown) {
      deliver(type, data)
      await settle()
    }

    function tellOf(
      channel: DiscordChannel,
      type: GatewayDispatchEvents = isThread(channel)
        ? GatewayDispatchEvents.ThreadUpdate
        : GatewayDispatchEvents.ChannelUpdate
    ) {
      deliver(type, gatewayPayloadOf(channel))
    }

    function tellOfThreadsIn(channel: DiscordChannel) {
      deliver(GatewayDispatchEvents.ThreadListSync, {
        channel_ids: [channel.id],
        guild_id: guildId,
        members: [],
        threads: channels
          .filter(
            ({ isArchived, parentId }) => !isArchived && parentId === channel.id
          )
          .map(fullPayloadOf),
      })
    }

    async function announce(
      channel: DiscordChannel,
      type?: GatewayDispatchEvents
    ) {
      tellOf(channel, type)
      await settle()
    }

    async function connect() {
      Object.assign(client.guilds.cache.get(guildId) ?? {}, {
        available: false,
      })
      await dispatch(GatewayDispatchEvents.GuildCreate, {
        channels: channels
          .filter((channel) => !isThread(channel))
          .map(gatewayPayloadOf),
        id: guildId,
        members: [{ roles: [botRoleId], user: bot }],
        name: 'The server',
        owner_id: '400000000000000003',
        roles: [
          { id: guildId, name: '@everyone', permissions: '0' },
          {
            id: botRoleId,
            name: 'bot',
            permissions: (
              PermissionFlagsBits.ViewChannel |
              PermissionFlagsBits.ReadMessageHistory |
              PermissionFlagsBits.Connect
            ).toString(),
          },
        ],
        threads: channels
          .filter(isActiveThread)
          .filter(({ isMissingFromTheGateway }) => !isMissingFromTheGateway)
          .map(fullPayloadOf),
        unavailable: false,
      })
      Object.assign(client, { user: client.users.cache.get(botDiscordUserId) })
      client.emit(Events.ShardReady, 0, undefined)
      await settle()
    }

    async function post(channel: DiscordChannel) {
      const messageId = nextSnowflake()

      channel.isArchived = false
      channel.messageIds.push(messageId)
      await dispatch(
        GatewayDispatchEvents.MessageCreate,
        messageIn(channel, messageId)
      )
    }

    return {
      announce,
      archive: async (thread: DiscordChannel) => {
        thread.isArchived = true
        await announce(thread)
      },
      asked,
      connect,
      dispatch,
      hide: async (channel: DiscordChannel) => {
        channel.isHidden = true
        await announce(channel)
      },
      hideRevealAndPostAtOnce: async (channel: DiscordChannel) => {
        channel.isHidden = true
        tellOf(channel)
        channel.messageIds.push(nextSnowflake())
        channel.isHidden = false
        tellOf(channel)
        await post(channel)
      },
      post,
      reveal: async (channel: DiscordChannel) => {
        channel.isHidden = false
        await announce(channel)
      },
      payloadOf: fullPayloadOf,
      resume: async () => {
        client.emit(Events.ShardResume, 0, 0)
        await settle()
      },
      settle,
      syncThreadsOf: async (channel: DiscordChannel) => {
        tellOfThreadsIn(channel)
        await settle()
      },
      tellOf,
      tellOfThreadsIn,
      transports,
      whileDiscordAnswers: (
        question: Question,
        happen: () => Promise<void>
      ) => {
        happenings.set(question, happen)
      },
    }
  }

  vi.stubEnv('DISCORD_GUILD_ID', guildId)

  return {
    delete: (channel: DiscordChannel) => {
      channels.splice(channels.indexOf(channel), 1)
    },
    startTheBot,
  }
}

async function soonAs(hasHappened: () => Promise<boolean>) {
  for (let turn = 0; turn < 1000; turn += 1) if (await hasHappened()) return

  throw new Error('expected it to happen by now')
}

async function runEveryJob() {
  vi.useFakeTimers({ toFake: ['setTimeout'] })

  const gaveUp = vi.spyOn(console, 'error').mockImplementation(() => {})
  const runner = makeSchedulerRunner([])

  runner.start()
  await vi.advanceTimersByTimeAsync(60_000)
  await runner.stop()
  vi.useRealTimers()

  expect(gaveUp).not.toHaveBeenCalled()

  gaveUp.mockRestore()
  await waitForTheStoreClockToTick()
}

async function readBackfill() {
  const { ingestion } = await fromSuccess(readIngestionStatus)(
    {},
    ownerContext()
  )

  return ingestion.backfill
}

async function listedChannels() {
  const { channels } = await fromSuccess(listChannels)({}, ownerContext())

  return channels
}

async function listedNames() {
  return (await listedChannels()).map(({ name }) => name).sort()
}

async function categoryOf({ id }: DiscordChannel) {
  return (await listedChannels()).find(
    ({ discordChannelId }) => discordChannelId === id
  )?.category
}

async function isStoredAsArchived({ id }: DiscordChannel) {
  return (await listedChannels()).find(
    ({ discordChannelId }) => discordChannelId === id
  )?.archived
}

async function readMessagesOf({ id }: DiscordChannel) {
  const channel = (await listedChannels()).find(
    ({ discordChannelId }) => discordChannelId === id
  )

  if (!channel) throw new Error('expected the channel to be listed')

  const { messages } = await fromSuccess(catchUpSince)(
    { channelId: channel.channelId, since: '2015-01-01T00:00:00.000Z' },
    ownerContext()
  )

  return {
    channelNames: [...new Set(messages.map(({ channelName }) => channelName))],
    messageIds: messages.map(({ discordMessageId }) => discordMessageId).sort(),
  }
}

function storedUnder({ id }: DiscordChannel) {
  return db()
    .selectFrom('channels')
    .leftJoin('channelRemovals', 'channelRemovals.channelId', 'channels.id')
    .select('channelRemovals.id as removalId')
    .where('channels.discordChannelId', '=', id)
    .execute()
}

function categoriesStoredFor({ id }: DiscordChannel) {
  return db()
    .selectFrom('channelCategoryChanges')
    .innerJoin('channels', 'channels.id', 'channelCategoryChanges.channelId')
    .select('channelCategoryChanges.category')
    .where('channels.discordChannelId', '=', id)
    .execute()
}

async function outcomesOfRunsOn({ id }: DiscordChannel) {
  const runs = await db()
    .selectFrom('backfillRuns')
    .innerJoin('channels', 'channels.id', 'backfillRuns.channelId')
    .leftJoin(
      'backfillRunCompletions as completions',
      'completions.backfillRunId',
      'backfillRuns.id'
    )
    .leftJoin(
      'backfillRunFailures as failures',
      'failures.backfillRunId',
      'backfillRuns.id'
    )
    .leftJoin(
      'backfillRunRefusals as refusals',
      'refusals.backfillRunId',
      'backfillRuns.id'
    )
    .select([
      'completions.id as completionId',
      'failures.id as failureId',
      'refusals.id as refusalId',
    ])
    .where('channels.discordChannelId', '=', id)
    .orderBy('backfillRuns.createdAt', 'asc')
    .orderBy('backfillRuns.id', 'asc')
    .execute()

  return runs.map(({ completionId, failureId, refusalId }) => {
    if (completionId) return 'completed'
    if (refusalId && failureId) return 'refused'

    return failureId ? 'failed' : 'unfinished'
  })
}

async function countSweeps() {
  const sweeps = await db().selectFrom('backfillSweeps').select('id').execute()

  return sweeps.length
}

async function saveAsAnEarlierVersionDid(channel: DiscordChannel) {
  await handleChannelSnapshot({
    category: undefined,
    discordChannelId: channel.id,
    discordGuildId: ownerContext().owner.guildId,
    isThread: false,
    name: obfuscatedName,
    position: 0,
    topic: undefined,
  })
  await waitForTheStoreClockToTick()
}

afterEach(async () => {
  await runEveryJob()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('registerGatewayListeners', () => {
  it.each([
    { answer: missingAccess, event: 'a new connection' },
    { answer: unknownChannel, event: 'a new connection' },
    { answer: missingAccess, event: 'a restart of the daemon' },
    { answer: unknownChannel, event: 'a restart of the daemon' },
  ])(
    'keeps the name and the messages of a channel $event finds hidden, whatever Discord would answer about it: $answer.message',
    async ({ answer, event }) => {
      const open = aChannel()
      const known = aChannel({ hiddenAnswer: answer })
      const discord = discordHolding(open, known)
      const bot = await discord.startTheBot()

      await bot.connect()
      await runEveryJob()

      expect(await readBackfill()).toMatchObject({
        status: 'completed',
        unavailableChannelNames: [],
      })

      const saved = await readMessagesOf(known)
      const nextBot =
        event === 'a new connection' ? bot : await discord.startTheBot()

      known.isHidden = true
      await nextBot.connect()
      await runEveryJob()

      expect(await listedNames()).toEqual([open.name, known.name].sort())
      expect(await readBackfill()).toMatchObject({
        status: 'unavailable',
        unavailableChannelNames: [known.name],
      })
      expect(await readMessagesOf(known)).toEqual(saved)
      expect(saved).toEqual({
        channelNames: [known.name],
        messageIds: known.messageIds,
      })
      expect(await storedUnder(known)).toEqual([{ removalId: null }])
    }
  )

  it('leaves a channel the bot has never seen out of the store until access is granted', async () => {
    const open = aChannel()
    const secret = aChannel({ isHidden: true })
    const bot = await discordHolding(open, secret).startTheBot()

    await bot.connect()
    await runEveryJob()

    expect(await storedUnder(secret)).toEqual([])
    expect(await listedNames()).toEqual([open.name])
    expect(await readBackfill()).toMatchObject({
      channels: { completed: 1, unavailable: 0 },
      neverRanChannelCount: 0,
      status: 'completed',
    })

    await bot.reveal(secret)
    await runEveryJob()

    expect(await listedNames()).toEqual([open.name, secret.name].sort())
    expect(await readMessagesOf(secret)).toEqual({
      channelNames: [secret.name],
      messageIds: secret.messageIds,
    })
    expect(await readBackfill()).toMatchObject({
      channels: { completed: 2 },
      neverRanChannelCount: 0,
      status: 'completed',
    })
  })

  it('warns that the bot can read nothing when Discord hides every channel from it', async () => {
    const bot = await discordHolding(
      aChannel({ isHidden: true }),
      aCategory({ isHidden: true })
    ).startTheBot()

    await bot.connect()
    await runEveryJob()

    expect(await listedNames()).toEqual([])
    expect(await readBackfill()).toMatchObject({
      status: 'nothingReadable',
      ...backfillStatusCopy.nothingReadable,
    })
  })

  it('reads a channel as unavailable as soon as Discord hides it, and brings back what it missed as soon as access returns', async () => {
    const open = aChannel()
    const known = aChannel()
    const bot = await discordHolding(open, known).startTheBot()

    await bot.connect()
    await runEveryJob()
    await bot.hide(known)
    await runEveryJob()

    expect(await listedNames()).toEqual([open.name, known.name].sort())
    expect(await readBackfill()).toMatchObject({
      status: 'unavailable',
      unavailableChannelNames: [known.name],
    })
    expect(await storedUnder(known)).toEqual([{ removalId: null }])

    known.messageIds.push(nextSnowflake())
    await bot.reveal(known)
    await bot.post(known)
    await runEveryJob()

    expect(await readMessagesOf(known)).toEqual({
      channelNames: [known.name],
      messageIds: known.messageIds,
    })
    expect(await readBackfill()).toMatchObject({
      channels: { completed: 2, unavailable: 0 },
      status: 'completed',
    })
  })

  it('stores nothing that arrives about a channel while Discord hides it', async () => {
    const secret = aChannel({ isHidden: true })
    const thread = aThreadOf(secret)
    const bot = await discordHolding(secret, thread).startTheBot()

    await bot.connect()
    await bot.announce(secret, GatewayDispatchEvents.ChannelCreate)
    await bot.announce(secret)
    await bot.dispatch(GatewayDispatchEvents.ThreadCreate, {
      flags: 0,
      guild_id: ownerContext().owner.guildId,
      id: thread.id,
      name: thread.name,
      parent_id: secret.id,
      type: thread.type,
    })
    await bot.dispatch(GatewayDispatchEvents.ThreadUpdate, {
      flags: 0,
      guild_id: ownerContext().owner.guildId,
      id: thread.id,
      name: 'renamed',
      parent_id: secret.id,
      type: thread.type,
    })
    await bot.post(secret)
    await bot.post(thread)

    expect(await storedUnder(secret)).toEqual([])
    expect(await storedUnder(thread)).toEqual([])
  })

  it('keeps the threads of a channel Discord hides, and brings them back with it', async () => {
    const known = aChannel({ hiddenAnswer: unknownChannel })
    const thread = aThreadOf(known, { hiddenAnswer: unknownChannel })
    const bot = await discordHolding(aChannel(), known, thread).startTheBot()

    await bot.connect()
    await runEveryJob()
    await bot.hide(known)
    await runEveryJob()

    expect((await readBackfill()).unavailableChannelNames.sort()).toEqual(
      [known.name, thread.name].sort()
    )

    await bot.connect()
    await runEveryJob()

    expect((await readBackfill()).unavailableChannelNames.sort()).toEqual(
      [known.name, thread.name].sort()
    )
    expect(await storedUnder(thread)).toEqual([{ removalId: null }])

    thread.messageIds.push(nextSnowflake())
    await bot.reveal(known)
    await bot.syncThreadsOf(known)
    await runEveryJob()

    expect(await readBackfill()).toMatchObject({
      status: 'completed',
      unavailableChannelNames: [],
    })
    expect(await readMessagesOf(thread)).toEqual({
      channelNames: [thread.name],
      messageIds: thread.messageIds,
    })
  })

  it.each([
    { revival: 'a message' },
    { revival: 'a message, after a restart' },
    { revival: 'an update' },
  ])(
    'brings back what a finished archived thread missed while its channel was hidden as soon as $revival revives it',
    async ({ revival }) => {
      const known = aChannel()
      const thread = aThreadOf(known)
      const discord = discordHolding(known, thread)
      let bot = await discord.startTheBot()

      await bot.connect()
      await bot.archive(thread)
      await runEveryJob()

      if (revival === 'a message, after a restart') {
        bot = await discord.startTheBot()
        await bot.connect()
        await runEveryJob()
      }

      await bot.hide(known)
      await runEveryJob()

      thread.messageIds.push(nextSnowflake())
      await bot.reveal(known)
      await runEveryJob()

      expect(await isStoredAsArchived(thread)).toBe(true)

      thread.isArchived = false

      if (revival !== 'a message') await bot.announce(thread)
      if (revival !== 'an update') await bot.post(thread)

      await runEveryJob()

      expect(await readMessagesOf(thread)).toEqual({
        channelNames: [thread.name],
        messageIds: thread.messageIds,
      })
      expect(await isStoredAsArchived(thread)).toBe(false)
    }
  )

  it('asks for the history of a revived thread once, however many messages follow', async () => {
    const thread = aThreadOf(aChannel())
    const bot = await discordHolding(thread).startTheBot()

    await bot.connect()
    await bot.archive(thread)
    await runEveryJob()
    await bot.post(thread)
    await bot.post(thread)
    await runEveryJob()
    await bot.post(thread)
    await runEveryJob()

    expect(await outcomesOfRunsOn(thread)).toEqual(['completed', 'completed'])
  })

  it('queues nothing for a new thread, or for what is said in it', async () => {
    const thread = aThreadOf(aChannel(), { isMissingFromTheGateway: true })
    const bot = await discordHolding(thread).startTheBot()

    thread.isArchived = true
    await bot.connect()
    await runEveryJob()

    thread.isArchived = false
    await bot.dispatch(GatewayDispatchEvents.ThreadCreate, {
      ...bot.payloadOf(thread),
      newly_created: true,
    })
    await bot.post(thread)
    await runEveryJob()

    expect(await outcomesOfRunsOn(thread)).toEqual([])
    expect((await readMessagesOf(thread)).messageIds).toHaveLength(1)
  })

  it('brings back what a thread missed before the bot was added to it', async () => {
    const thread = aThreadOf(aChannel())
    const bot = await discordHolding(aChannel(), thread).startTheBot()

    thread.isMissingFromTheGateway = true
    thread.isArchived = true
    await bot.connect()
    await runEveryJob()

    thread.isArchived = false
    await bot.announce(thread, GatewayDispatchEvents.ThreadCreate)
    await bot.post(thread)
    await runEveryJob()

    expect(await readMessagesOf(thread)).toMatchObject({
      messageIds: thread.messageIds,
    })
  })

  it('keeps a channel hidden when the answer to a sweep was written before Discord hid it', async () => {
    const known = aChannel({ hiddenAnswer: 'no messages' })
    const bot = await discordHolding(aChannel(), known).startTheBot()

    await bot.connect()
    await runEveryJob()
    await bot.connect()
    bot.whileDiscordAnswers('the channels', () => bot.hide(known))
    bot.asked.length = 0
    await runEveryJob()

    expect(bot.asked).toEqual([])
    expect(await readBackfill()).toMatchObject({
      status: 'unavailable',
      unavailableChannelNames: [known.name],
    })

    known.messageIds.push(nextSnowflake())
    await bot.reveal(known)
    await bot.post(known)
    await runEveryJob()

    expect(await readMessagesOf(known)).toMatchObject({
      messageIds: known.messageIds,
    })
  })

  it.each([{ asking: 'connecting' }, { asking: 'a sweep' }])(
    'does not take a thread for active because of an answer to $asking written before it archived',
    async ({ asking }) => {
      const known = aChannel()
      const thread = aThreadOf(known)
      const bot = await discordHolding(known, thread).startTheBot()

      await bot.connect()
      await runEveryJob()

      if (asking === 'a sweep') await bot.connect()

      bot.whileDiscordAnswers('the threads', async () => {
        thread.isArchived = true
        bot.tellOf(thread)
      })

      if (asking === 'connecting') await bot.resume()

      await runEveryJob()
      await bot.settle()
      await bot.hide(known)

      expect(await outcomesOfRunsOn(thread)).not.toContain('refused')
    }
  )

  it('stores an active thread the gateway did not mention, and hears what is said in it', async () => {
    const known = aChannel()
    const thread = aThreadOf(known, { isMissingFromTheGateway: true })
    const bot = await discordHolding(known, thread).startTheBot()

    await bot.connect()
    await runEveryJob()
    await bot.post(thread)

    expect(await readMessagesOf(thread)).toEqual({
      channelNames: [thread.name],
      messageIds: thread.messageIds,
    })
  })

  it.each([
    { moment: 'before Discord lists it' },
    { moment: 'before the connection resumes' },
  ])(
    'hears what is said in an active thread whose first sign was a message $moment',
    async ({ moment }) => {
      const known = aChannel()
      const thread = aThreadOf(known, { isMissingFromTheGateway: true })
      const bot = await discordHolding(known, thread).startTheBot()

      if (moment === 'before Discord lists it') {
        bot.whileDiscordAnswers('the threads', () => bot.post(thread))
        await bot.connect()
      } else {
        thread.isArchived = true
        await bot.connect()
        await bot.post(thread)
        await bot.resume()
      }

      await runEveryJob()
      await bot.post(thread)

      expect(await readMessagesOf(thread)).toEqual({
        channelNames: [thread.name],
        messageIds: thread.messageIds,
      })
      expect(await categoryOf(thread)).toBe(known.name)
    }
  )

  it.each([{ kept: 'a channel' }, { kept: 'an active thread' }])(
    'marks the gap of $kept hidden while the bot was away, although Discord still lists it',
    async ({ kept }) => {
      const known = aChannel({ isListedWhileHidden: kept === 'a channel' })
      const thread = aThreadOf(known, {
        isListedWhileHidden: kept === 'an active thread',
      })
      const listed = kept === 'a channel' ? known : thread
      const discord = discordHolding(aChannel(), known, thread)

      await (await discord.startTheBot()).connect()

      const bot = await discord.startTheBot()

      await bot.connect()
      await runEveryJob()

      known.isHidden = true
      await bot.connect()
      bot.asked.length = 0
      await runEveryJob()

      expect(bot.asked).toEqual([])
      expect((await readBackfill()).unavailableChannelNames).toContain(
        listed.name
      )

      listed.messageIds.push(nextSnowflake())
      await bot.reveal(known)
      await bot.syncThreadsOf(known)
      await bot.post(listed)
      await runEveryJob()

      expect(await readMessagesOf(listed)).toMatchObject({
        messageIds: listed.messageIds,
      })
    }
  )

  it.each([{ kept: 'a channel' }, { kept: 'an active thread' }])(
    'brings back what was missed in $kept that is shown while a sweep asks what Discord lists',
    async ({ kept }) => {
      const known = aChannel({ isListedWhileHidden: kept === 'a channel' })
      const thread = aThreadOf(known, {
        isListedWhileHidden: kept === 'an active thread',
      })
      const listed = kept === 'a channel' ? known : thread
      const discord = discordHolding(aChannel(), known, thread)
      const lastSession = await discord.startTheBot()

      await lastSession.connect()
      await runEveryJob()
      known.isHidden = true

      const bot = await discord.startTheBot()

      await bot.connect()
      bot.whileDiscordAnswers(
        kept === 'a channel' ? 'the channels' : 'the threads',
        async () => {
          listed.messageIds.push(nextSnowflake())
          await bot.reveal(known)
          await bot.syncThreadsOf(known)
        }
      )
      await runEveryJob()
      await bot.post(listed)
      await runEveryJob()

      expect(await readMessagesOf(listed)).toMatchObject({
        messageIds: listed.messageIds,
      })
    }
  )

  it('leaves a channel hidden while Discord answers, and its thread, out of what a sweep compares with', async () => {
    const open = aChannel()
    const known = aChannel()
    const thread = aThreadOf(known)
    const bot = await discordHolding(open, known, thread).startTheBot()

    await bot.connect()
    bot.whileDiscordAnswers('the threads', () => bot.hide(known))

    expect(await bot.transports.fetchLastMessageIds()).toEqual([
      {
        discordChannelId: open.id,
        lastDiscordMessageId: open.messageIds.at(-1),
      },
    ])
  })

  it('leaves a quiet channel alone when only its category is hidden', async () => {
    const category = aCategory({ isHidden: true })
    const open = aChannel({ parentId: category.id })
    const bot = await discordHolding(category, open).startTheBot()

    await bot.connect()
    await runEveryJob()
    await bot.connect()
    await runEveryJob()

    expect(await outcomesOfRunsOn(open)).toEqual(['completed'])
  })

  it('stores nothing about an archived thread it has never seen when its channel is edited', async () => {
    const known = aChannel()
    const thread = aThreadOf(known, { isArchived: true })
    const bot = await discordHolding(known, thread).startTheBot()

    await bot.connect()
    await bot.announce(thread)
    await runEveryJob()
    await bot.announce(known)
    await runEveryJob()

    expect(await storedUnder(thread)).toEqual([])
    expect(await readBackfill()).toMatchObject({ status: 'completed' })
  })

  it('keeps a thread that is hidden while Discord is asked whether it still exists', async () => {
    const known = aChannel()
    const thread = aThreadOf(known, { hiddenAnswer: unknownChannel })
    const bot = await discordHolding(known, thread).startTheBot()

    await bot.connect()
    bot.whileDiscordAnswers('a channel', () => bot.hide(known))

    expect(await bot.transports.isChannelGone(thread.id)).toBe(false)
  })

  it('asks nothing about the threads it already holds, or those of a hidden channel, when it connects', async () => {
    const open = aChannel()
    const secret = aChannel({ isHidden: true })
    const held = aThreadOf(open)
    const kept = aThreadOf(secret, { isListedWhileHidden: true })
    const bot = await discordHolding(open, secret, held, kept).startTheBot()

    await bot.connect()

    expect(bot.asked).toEqual([])
    expect(await listedNames()).toEqual([open.name, held.name].sort())
  })

  it.each([{ told: 'the channel' }, { told: 'the threads' }])(
    'keeps the newer name and state of a thread when they arrive together with $told',
    async ({ told }) => {
      const known = aChannel()
      const threads = [aThreadOf(known), aThreadOf(known), aThreadOf(known)]
      const last = threads[2]
      const bot = await discordHolding(known, ...threads).startTheBot()

      await bot.connect()
      await runEveryJob()
      await bot.hide(known)

      known.isHidden = false
      bot.tellOf(known)
      if (told === 'the threads') bot.tellOfThreadsIn(known)
      last.name = `renamed-${last.id}`
      last.isArchived = true
      bot.tellOf(last)
      await bot.settle()

      expect(await listedNames()).toContain(last.name)
      expect(await isStoredAsArchived(last)).toBe(true)
    }
  )

  it('records each thread as it is when its turn comes after an edit of its channel', async () => {
    const known = aChannel()
    const threads = Array.from({ length: 6 }, () => aThreadOf(known))
    const [first] = threads
    const last = threads[5]
    const bot = await discordHolding(known, ...threads).startTheBot()

    await bot.connect()

    known.name = `renamed-${known.id}`
    bot.tellOf(known)

    await soonAs(async () => (await categoryOf(first)) === known.name)

    expect(await categoryOf(last)).not.toBe(known.name)

    last.name = `renamed-${last.id}`
    bot.tellOf(last)
    await bot.settle()

    expect(await listedNames()).toContain(last.name)
  })

  it('leaves out a thread that is hidden again before its turn comes', async () => {
    const secret = aChannel({ isHidden: true })
    const threads = [aThreadOf(secret), aThreadOf(secret)]
    const bot = await discordHolding(secret, ...threads).startTheBot()

    await bot.connect()

    secret.isHidden = false
    bot.tellOf(secret)
    bot.tellOfThreadsIn(secret)
    secret.isHidden = true
    bot.tellOf(secret)
    await bot.settle()

    expect(await listedNames()).toEqual([secret.name])
  })

  it('leaves out a thread deleted before its turn comes', async () => {
    const known = aChannel()
    const thread = aThreadOf(known)
    const discord = discordHolding(known, thread)
    const bot = await discord.startTheBot()

    await bot.connect()
    await bot.hide(known)

    known.isHidden = false
    bot.tellOf(known)
    bot.tellOf(thread, GatewayDispatchEvents.ThreadDelete)
    discord.delete(thread)
    await bot.settle()
    await runEveryJob()

    expect(await listedNames()).toEqual([known.name])
  })

  it('records each channel as it is when its turn comes on a new connection', async () => {
    const channels = Array.from({ length: 6 }, () => aChannel())
    const [first] = channels
    const last = channels[5]
    const bot = await discordHolding(...channels).startTheBot()
    const connecting = bot.connect()

    await soonAs(async () => (await storedUnder(first)).length > 0)

    expect(await storedUnder(last)).toEqual([])

    last.name = `renamed-${last.id}`
    bot.tellOf(last)
    await connecting
    await bot.settle()

    expect(await listedNames()).toContain(last.name)
  })

  it.each([{ first: 'the channel' }, { first: 'the thread list' }])(
    'learns which threads archived while their channel was hidden, and what was said in them, when $first arrives first',
    async ({ first }) => {
      const known = aChannel()
      const archivedMeanwhile = aThreadOf(known)
      const stillActive = aThreadOf(known)
      const elsewhere = aThreadOf(aChannel())
      const bot = await discordHolding(
        known,
        archivedMeanwhile,
        stillActive,
        elsewhere
      ).startTheBot()

      await bot.connect()
      await runEveryJob()
      await bot.hide(known)

      for (const thread of [archivedMeanwhile, stillActive]) {
        thread.messageIds.push(nextSnowflake())
      }
      archivedMeanwhile.isArchived = true

      if (first === 'the thread list') await bot.syncThreadsOf(known)

      await bot.reveal(known)
      await bot.syncThreadsOf(known)
      await runEveryJob()

      expect(await isStoredAsArchived(archivedMeanwhile)).toBe(true)
      expect(await isStoredAsArchived(stillActive)).toBe(false)
      expect(await isStoredAsArchived(elsewhere)).toBe(false)

      for (const thread of [archivedMeanwhile, stillActive]) {
        expect(await readMessagesOf(thread)).toMatchObject({
          messageIds: thread.messageIds,
        })
      }
    }
  )

  it('does not archive a thread that is active again by the time its turn comes', async () => {
    const known = aChannel()
    const threads = Array.from({ length: 6 }, () => aThreadOf(known))
    const [first] = threads
    const last = threads[5]
    const bot = await discordHolding(known, ...threads).startTheBot()

    await bot.connect()

    for (const thread of threads) thread.isArchived = true
    bot.tellOfThreadsIn(known)
    await soonAs(async () => (await isStoredAsArchived(first)) === true)

    expect(await isStoredAsArchived(last)).toBe(false)

    last.isArchived = false
    bot.tellOf(last)
    bot.tellOf(threads[4])
    await bot.settle()

    expect(await isStoredAsArchived(last)).toBe(false)
    expect(await isStoredAsArchived(threads[4])).toBe(true)
  })

  it('follows the newer of two thread lists that arrive together', async () => {
    const known = aChannel()
    const threads = Array.from({ length: 6 }, () => aThreadOf(known))
    const [first] = threads
    const last = threads[5]
    const bot = await discordHolding(known, ...threads).startTheBot()

    await bot.connect()

    for (const thread of threads) await bot.archive(thread)
    for (const thread of threads) thread.isArchived = false
    bot.tellOfThreadsIn(known)
    await soonAs(async () => (await isStoredAsArchived(first)) === false)

    expect(await isStoredAsArchived(last)).toBe(true)

    last.isArchived = true
    bot.tellOfThreadsIn(known)
    await bot.settle()

    expect(await isStoredAsArchived(last)).toBe(true)
    expect(await isStoredAsArchived(threads[4])).toBe(false)
  })

  it('settles every thread of the server when the thread list names no channel, and none when it is about another server', async () => {
    const archivedMeanwhile = aThreadOf(aChannel())
    const stillActive = aThreadOf(aChannel())
    const bot = await discordHolding(
      archivedMeanwhile,
      stillActive
    ).startTheBot()

    await bot.connect()
    await bot.dispatch(GatewayDispatchEvents.ThreadListSync, {
      guild_id: nextSnowflake(),
      members: [],
      threads: [],
    })

    expect(await isStoredAsArchived(archivedMeanwhile)).toBe(false)
    expect(await isStoredAsArchived(stillActive)).toBe(false)

    archivedMeanwhile.isArchived = true
    await bot.dispatch(GatewayDispatchEvents.ThreadListSync, {
      guild_id: ownerContext().owner.guildId,
      members: [],
      threads: [bot.payloadOf(stillActive)],
    })

    expect(await isStoredAsArchived(archivedMeanwhile)).toBe(true)
    expect(await isStoredAsArchived(stillActive)).toBe(false)
  })

  it.each([{ first: 'the channel' }, { first: 'the thread list' }])(
    'does not take a remembered thread for active when the channel is shown after a resumed connection, with $first first',
    async ({ first }) => {
      const known = aChannel()
      const archivedMeanwhile = aThreadOf(known)
      const stillActive = aThreadOf(known)
      const bot = await discordHolding(
        known,
        archivedMeanwhile,
        stillActive
      ).startTheBot()

      await bot.connect()
      await runEveryJob()
      await bot.hide(known)
      archivedMeanwhile.isArchived = true
      await bot.resume()
      await runEveryJob()

      if (first === 'the thread list') await bot.syncThreadsOf(known)

      await bot.reveal(known)

      expect(await isStoredAsArchived(archivedMeanwhile)).toBe(true)

      if (first === 'the channel') await bot.syncThreadsOf(known)

      expect(await isStoredAsArchived(archivedMeanwhile)).toBe(true)
      expect(await isStoredAsArchived(stillActive)).toBe(false)
    }
  )

  it.each([{ first: 'the channel' }, { first: 'the thread list' }])(
    'finds the threads of a channel the bot has never seen when $first arrives first',
    async ({ first }) => {
      const secret = aChannel({ isHidden: true })
      const thread = aThreadOf(secret)
      const bot = await discordHolding(secret, thread).startTheBot()

      await bot.connect()
      await runEveryJob()

      if (first === 'the channel') await bot.reveal(secret)

      await bot.syncThreadsOf(secret)
      await runEveryJob()
      await bot.reveal(secret)
      await runEveryJob()

      expect(await listedNames()).toEqual([secret.name, thread.name].sort())
      expect(await readMessagesOf(thread)).toMatchObject({
        messageIds: thread.messageIds,
      })
      expect(await readBackfill()).toMatchObject({ status: 'completed' })
    }
  )

  it.each([
    { first: 'the channel' as const },
    { first: 'the category' as const },
  ])(
    'never names a hidden category, and names it once Discord shows it, with $first first',
    async ({ first }) => {
      const category = aCategory({ isHidden: true })
      const open = aChannel({ parentId: category.id })
      const secret = aChannel({ isHidden: true, parentId: category.id })
      const bot = await discordHolding(category, open, secret).startTheBot()

      await bot.connect()

      expect(await listedNames()).toEqual([open.name])
      expect(await categoryOf(open)).toBeUndefined()
      expect(await categoriesStoredFor(open)).toEqual([])

      if (first === 'the channel') await bot.reveal(secret)

      await bot.reveal(category)

      if (first === 'the category') await bot.reveal(secret)

      expect(await categoryOf(open)).toBe(category.name)
      expect(await categoryOf(secret)).toBe(category.name)
    }
  )

  it('reads a channel as unavailable the moment Discord hides it, without a sweep or a question to Discord', async () => {
    const known = aChannel()
    const thread = aThreadOf(known)
    const finished = aThreadOf(known)
    const open = aChannel()
    const bot = await discordHolding(
      open,
      aThreadOf(open),
      known,
      thread,
      finished
    ).startTheBot()

    await bot.connect()
    await bot.archive(finished)
    await runEveryJob()

    const sweeps = await countSweeps()

    bot.asked.length = 0
    await bot.hide(known)

    expect(await readBackfill()).toMatchObject({
      channels: { completed: 3, unavailable: 2 },
      status: 'unavailable',
    })
    expect((await readBackfill()).unavailableChannelNames.sort()).toEqual(
      [known.name, thread.name].sort()
    )

    await bot.announce(known)
    await bot.announce(known)
    await runEveryJob()

    expect(await outcomesOfRunsOn(known)).toEqual(['completed', 'refused'])
    expect(await outcomesOfRunsOn(thread)).toEqual(['completed', 'refused'])
    expect(await outcomesOfRunsOn(finished)).toEqual(['completed'])
    expect(await countSweeps()).toBe(sweeps)
    expect(bot.asked).toEqual([])
  })

  it('brings back what was missed when access returns before anything has run', async () => {
    const known = aChannel()
    const bot = await discordHolding(known).startTheBot()

    await bot.connect()
    await runEveryJob()
    await bot.hide(known)
    known.messageIds.push(nextSnowflake())
    await bot.reveal(known)
    await bot.post(known)
    await runEveryJob()

    expect(await readMessagesOf(known)).toMatchObject({
      messageIds: known.messageIds,
    })
    expect(await readBackfill()).toMatchObject({ status: 'completed' })
  })

  it('brings back what was missed when hiding, revealing and a message arrive together', async () => {
    const known = aChannel()
    const bot = await discordHolding(known).startTheBot()

    await bot.connect()
    await runEveryJob()
    await bot.hideRevealAndPostAtOnce(known)
    await runEveryJob()

    expect(await readMessagesOf(known)).toMatchObject({
      messageIds: known.messageIds,
    })
    expect(await readBackfill()).toMatchObject({ status: 'completed' })
  })

  it('brings back what was missed when a backfill was running all along', async () => {
    const known = aChannel()
    const bot = await discordHolding(known).startTheBot()

    await bot.connect()
    bot.whileDiscordAnswers('a page of messages', async () => {
      await bot.hide(known)
      known.messageIds.push(nextSnowflake())
      await bot.reveal(known)
      await bot.post(known)
    })
    await runEveryJob()

    expect(await outcomesOfRunsOn(known)).toEqual([
      'completed',
      'refused',
      'completed',
    ])
    expect(await readMessagesOf(known)).toMatchObject({
      messageIds: known.messageIds,
    })
    expect(await readBackfill()).toMatchObject({ status: 'completed' })
  })

  it.each([{ hidden: 'while it waits' }, { hidden: 'when it starts' }])(
    'brings back what was missed when a backfill was already queued and the channel is hidden again $hidden',
    async ({ hidden }) => {
      const known = aChannel()
      const bot = await discordHolding(known).startTheBot()

      await bot.connect()
      await runEveryJob()
      await bot.hide(known)
      await bot.reveal(known)
      await bot.hide(known)
      known.messageIds.push(nextSnowflake())

      if (hidden === 'when it starts') await runEveryJob()

      await bot.reveal(known)
      await bot.post(known)
      await runEveryJob()

      expect(await readMessagesOf(known)).toMatchObject({
        messageIds: known.messageIds,
      })
      expect(await readBackfill()).toMatchObject({ status: 'completed' })
    }
  )

  it.each([{ seen: 'has never seen' }, { seen: 'used to see' }])(
    'fetches the history of a channel the bot $seen even when a sweep learns of the access first',
    async ({ seen }) => {
      const channel = aChannel({ isHidden: seen === 'has never seen' })
      const bot = await discordHolding(aChannel(), channel).startTheBot()

      await bot.connect()
      await runEveryJob()

      if (seen === 'used to see') await bot.hide(channel)

      channel.messageIds.push(nextSnowflake())
      channel.isHidden = false
      await bot.transports.fetchLastMessageIds()
      await bot.reveal(channel)
      await bot.post(channel)
      await runEveryJob()

      expect(await readMessagesOf(channel)).toEqual({
        channelNames: [channel.name],
        messageIds: channel.messageIds,
      })
      expect(await readBackfill()).toMatchObject({
        channels: { completed: 2 },
        neverRanChannelCount: 0,
        status: 'completed',
      })
    }
  )

  it('backfills what was revealed once, however many updates announce it, and nothing else', async () => {
    const secret = aChannel({ isHidden: true })
    const thread = aThreadOf(secret)
    const lost = aChannel()
    const refusedThread = aThreadOf(lost)
    const bot = await discordHolding(
      aChannel(),
      secret,
      thread,
      lost,
      refusedThread
    ).startTheBot()

    await bot.connect()
    await runEveryJob()
    await bot.hide(lost)
    await bot.archive(refusedThread)
    await bot.connect()
    await runEveryJob()

    const sweeps = await countSweeps()

    bot.asked.length = 0
    await bot.reveal(secret)
    await bot.syncThreadsOf(secret)
    await bot.announce(secret)
    await bot.syncThreadsOf(secret)
    await runEveryJob()

    expect(await outcomesOfRunsOn(secret)).toEqual(['completed'])
    expect(await outcomesOfRunsOn(thread)).toEqual(['completed'])
    expect(await countSweeps()).toBe(sweeps)
    expect(
      bot.asked.filter(
        (route) => !route.includes(secret.id) && !route.includes(thread.id)
      )
    ).toEqual([])
  })

  it('keeps one more backfill waiting at most when a channel is edited during its first one', async () => {
    const secret = aChannel({ isHidden: true })
    const bot = await discordHolding(secret).startTheBot()

    await bot.connect()
    await runEveryJob()
    await bot.reveal(secret)
    bot.whileDiscordAnswers('a page of messages', async () => {
      await bot.announce(secret)
      await bot.announce(secret)
      await bot.announce(secret)
    })
    await runEveryJob()

    expect(await outcomesOfRunsOn(secret)).toEqual(['completed', 'completed'])
  })

  it('asks Discord nothing when a channel that is not missing anything is edited', async () => {
    const open = aChannel()
    const thread = aThreadOf(open)
    const bot = await discordHolding(open, thread).startTheBot()

    await bot.connect()
    await runEveryJob()

    open.name = `renamed-${open.id}`
    await bot.announce(open)
    await runEveryJob()

    expect(await listedNames()).toEqual([open.name, thread.name].sort())
    expect(await outcomesOfRunsOn(open)).toEqual(['completed'])
    expect(await outcomesOfRunsOn(thread)).toEqual(['completed'])
  })

  it('brings back at once what an archived thread missed when it is active again by the time access returns', async () => {
    const known = aChannel()
    const thread = aThreadOf(known)
    const bot = await discordHolding(known, thread).startTheBot()

    await bot.connect()
    await bot.archive(thread)
    await runEveryJob()
    await bot.hide(known)

    thread.isArchived = false
    thread.messageIds.push(nextSnowflake())
    await bot.reveal(known)
    await bot.syncThreadsOf(known)
    await runEveryJob()

    expect(await readMessagesOf(thread)).toMatchObject({
      messageIds: thread.messageIds,
    })
  })

  it('keeps the threads of a forum Discord hides, and brings them back with it', async () => {
    const forum = aChannel({ messageIds: [], type: ChannelType.GuildForum })
    const thread = aThreadOf(forum)
    const bot = await discordHolding(aChannel(), forum, thread).startTheBot()

    await bot.connect()
    await runEveryJob()
    await bot.hide(forum)

    expect(await readBackfill()).toMatchObject({
      unavailableChannelNames: [thread.name],
    })

    thread.messageIds.push(nextSnowflake())
    await bot.reveal(forum)
    await runEveryJob()

    expect(await readMessagesOf(thread)).toMatchObject({
      messageIds: thread.messageIds,
    })
    expect(await readBackfill()).toMatchObject({ status: 'completed' })
  })

  it('keeps the category of a channel when the category is hidden first', async () => {
    const category = aCategory()
    const known = aChannel({ parentId: category.id })
    const open = aChannel({ parentId: category.id })
    const bot = await discordHolding(category, known, open).startTheBot()

    await bot.connect()
    await bot.hide(category)
    await bot.announce(open)
    await bot.post(open)
    await bot.hide(known)

    expect(await categoryOf(open)).toBe(category.name)
    expect(await categoryOf(known)).toBe(category.name)

    open.parentId = undefined
    await bot.announce(open)

    expect(await categoryOf(open)).toBeUndefined()
  })

  it('does nothing when another server hides a channel or shows it', async () => {
    const elsewhere = aChannel()
    const bot = await discordHolding(elsewhere).startTheBot()

    await bot.connect()
    await runEveryJob()
    discordHolding()
    await bot.hide(elsewhere)
    await bot.reveal(elsewhere)
    await runEveryJob()

    expect(await outcomesOfRunsOn(elsewhere)).toEqual(['completed'])
  })

  it('gives a channel an earlier version renamed to the placeholder its name back, before and after it connects', async () => {
    const open = aChannel()
    const known = aChannel()
    const discord = discordHolding(open, known)
    const bot = await discord.startTheBot()

    await bot.connect()
    await runEveryJob()
    await saveAsAnEarlierVersionDid(known)

    expect(await listedNames()).toEqual([open.name, known.name].sort())
    expect((await readMessagesOf(known)).channelNames).toEqual([known.name])

    known.isHidden = true

    const upgraded = await discord.startTheBot()

    await upgraded.connect()
    await runEveryJob()

    expect(await listedNames()).toEqual([open.name, known.name].sort())
    expect(await readBackfill()).toMatchObject({
      status: 'unavailable',
      unavailableChannelNames: [known.name],
    })

    await upgraded.reveal(known)
    await runEveryJob()

    expect(await listedNames()).toEqual([open.name, known.name].sort())
    expect(await readBackfill()).toMatchObject({ status: 'completed' })
  })

  it('forgets a channel an earlier version stored only under the placeholder until access is granted', async () => {
    const open = aChannel()
    const secret = aChannel({ isHidden: true })
    const discord = discordHolding(open, secret)

    await saveAsAnEarlierVersionDid(secret)

    expect(await listedNames()).toEqual([])
    expect(await readBackfill()).toMatchObject({ neverRanChannelCount: 0 })

    const bot = await discord.startTheBot()

    await bot.connect()
    await runEveryJob()

    expect(await listedNames()).toEqual([open.name])
    expect(await readBackfill()).toMatchObject({
      channels: { completed: 1, unavailable: 0 },
      status: 'completed',
    })

    await bot.reveal(secret)
    await runEveryJob()

    expect(await listedNames()).toEqual([open.name, secret.name].sort())
    expect(await readMessagesOf(secret)).toMatchObject({
      messageIds: secret.messageIds,
    })
  })

  it('removes a hidden channel once Discord no longer has it', async () => {
    const known = aChannel()
    const discord = discordHolding(aChannel(), known)
    const bot = await discord.startTheBot()

    await bot.connect()
    await runEveryJob()
    await bot.hide(known)
    await runEveryJob()

    expect(await storedUnder(known)).toEqual([{ removalId: null }])

    discord.delete(known)
    await bot.connect()
    await runEveryJob()

    expect(await storedUnder(known)).toEqual([
      { removalId: expect.any(String) },
    ])
  })
})

describe('makeChannelHistoryFetcher', () => {
  it('refuses a hidden channel without asking Discord', async () => {
    const secret = aChannel({ isHidden: true })
    const thread = aThreadOf(secret)
    const bot = await discordHolding(secret, thread).startTheBot()

    await bot.connect()

    await expect(
      bot.transports.fetchChannelHistory({
        afterDiscordMessageId: '0',
        discordChannelId: secret.id,
        limit: 100,
      })
    ).rejects.toBeInstanceOf(ChannelHistoryRefusedError)
    expect(bot.asked).toEqual([])
  })
})
