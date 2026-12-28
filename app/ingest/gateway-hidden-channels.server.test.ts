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

type DiscordChannel = {
  hiddenAnswer?: { code: number; message: string; status: number }
  id: string
  isArchived?: boolean
  isHidden?: boolean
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
    content: `message ${messageId}`,
    embeds: [],
    guild_id: guildId,
    id: messageId,
    mentions: [],
    timestamp: '2026-12-01T00:00:00.000Z',
    type: MessageType.Default,
  })
  const refuse = (
    route: string,
    { code, message, status }: NonNullable<DiscordChannel['hiddenAnswer']>
  ) => new DiscordAPIError({ code, message }, code, status, 'GET', route, {})

  async function startTheBot() {
    const client = new Client({ intents: [] })
    const link = { id: 0, status: Status.Ready }
    const asked: string[] = []
    const handling: Promise<unknown>[] = []
    let whileAnswering: (() => Promise<void>) | undefined

    vi.spyOn(client.rest, 'get').mockImplementation(async (route, options) => {
      if (route === Routes.guildChannels(guildId)) {
        return channels
          .filter((channel) => !isThread(channel) && !isHidden(channel))
          .map(fullPayloadOf)
      }
      if (route === Routes.guildActiveThreads(guildId)) {
        return {
          has_more: false,
          members: [],
          threads: channels.filter(isActiveThread).map(fullPayloadOf),
        }
      }

      asked.push(route)

      const channel = channels.find(({ id }) => route.includes(id))

      if (!channel) throw refuse(route, unknownChannel)
      if (isHidden(channel)) {
        throw refuse(route, channel.hiddenAnswer ?? missingAccess)
      }
      if (route === Routes.channel(channel.id)) return fullPayloadOf(channel)

      const after = BigInt(options?.query?.get('after') ?? 0)

      const answer = channel.messageIds
        .filter((messageId) => BigInt(messageId) > after)
        .slice(0, Number(options?.query?.get('limit')))
        .map((messageId) => messageIn(channel, messageId))
      const happen = whileAnswering

      whileAnswering = undefined
      await happen?.()

      return answer
    })

    const listen = client.on.bind(client)

    vi.spyOn(client, 'on').mockImplementation((event, listener) =>
      listen(event, (...args) => {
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

      packets.handlePacket({ d: data, t: type }, link)
    }

    async function dispatch(type: GatewayDispatchEvents, data: unknown) {
      deliver(type, data)
      await settle()
    }

    async function announce(
      channel: DiscordChannel,
      type: GatewayDispatchEvents = GatewayDispatchEvents.ChannelUpdate
    ) {
      await dispatch(type, gatewayPayloadOf(channel))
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
        threads: channels.filter(isActiveThread).map(fullPayloadOf),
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
        await announce(thread, GatewayDispatchEvents.ThreadUpdate)
      },
      asked,
      connect,
      dispatch,
      hide: async (channel: DiscordChannel) => {
        channel.isHidden = true
        await announce(channel)
      },
      hideRevealAndPostAtOnce: async (channel: DiscordChannel) => {
        const update = GatewayDispatchEvents.ChannelUpdate

        channel.isHidden = true
        deliver(update, gatewayPayloadOf(channel))
        channel.messageIds.push(nextSnowflake())
        channel.isHidden = false
        deliver(update, gatewayPayloadOf(channel))
        await post(channel)
      },
      post,
      reveal: async (channel: DiscordChannel) => {
        channel.isHidden = false
        await announce(channel)
      },
      syncThreadsOf: async (channel: DiscordChannel) => {
        await dispatch(GatewayDispatchEvents.ThreadListSync, {
          channel_ids: [channel.id],
          guild_id: guildId,
          members: [],
          threads: channels
            .filter(
              ({ isArchived, parentId }) =>
                !isArchived && parentId === channel.id
            )
            .map(fullPayloadOf),
        })
      },
      transports,
      whileDiscordAnswersTheNextPage: (happen: () => Promise<void>) => {
        whileAnswering = happen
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

  it('brings back what a finished archived thread missed while its channel was hidden, once somebody posts in it again', async () => {
    const known = aChannel()
    const thread = aThreadOf(known)
    const bot = await discordHolding(known, thread).startTheBot()

    await bot.connect()
    await bot.archive(thread)
    await runEveryJob()
    await bot.hide(known)
    await runEveryJob()

    thread.messageIds.push(nextSnowflake())
    await bot.reveal(known)
    await runEveryJob()
    await bot.post(thread)
    await bot.connect()
    await runEveryJob()

    expect(await readMessagesOf(thread)).toEqual({
      channelNames: [thread.name],
      messageIds: thread.messageIds,
    })
  })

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
    bot.whileDiscordAnswersTheNextPage(async () => {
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
    bot.whileDiscordAnswersTheNextPage(async () => {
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
