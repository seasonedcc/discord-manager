import { randomUUID } from 'node:crypto'
import { fromSuccess } from 'composable-functions'
import { readActivitySince } from '~/business/activity.server'
import { ownerContext } from '~/business/auth.server'
import { listBookmarks } from '~/business/bookmarks.server'
import { listChannels } from '~/business/channels.server'
import { catchUpSince, listMentions } from '~/business/digests.server'
import { backfillStatusCopy } from '~/business/ingestion-status.common'
import { readIngestionStatus } from '~/business/ingestion-status.server'
import { countMessages } from '~/business/messages.server'
import { makeSchedulerRunner } from '~/framework/scheduler.server'
import {
  configuredGuild,
  createBookmarkedMessage,
  createChannel,
} from '~/test/fixtures'
import { db, describe, expect, it, vi } from '~/test/prelude'
import { atADistinctInstant } from '~/test/store-clock'
import { ChannelHistoryRefusedError } from './ingestion.common'
import {
  backfillIngestedChannels,
  reconcileThreadArchivings,
  recordChannelArchiving,
  recordGatewayConnection,
  recordRemovalsOfGoneThreads,
  runChannelBackfill,
} from './ingestion.server'

type Transports = Parameters<typeof backfillIngestedChannels.enqueue>[0]
type Channel = Awaited<ReturnType<typeof createNamedChannel>>
type Access = 'gone' | 'hidden' | 'open' | 'unanswered'

async function createNamedChannel(isThread: number) {
  const guild = await configuredGuild()
  const name = `channel-${randomUUID()}`
  const channel = await createChannel({ guildId: guild.id, isThread, name })

  return { ...channel, name }
}

function discordWhere(access: Map<string, Access>): {
  asked: string[]
  transports: Transports
} {
  const asked: string[] = []
  const accessTo = (discordChannelId: string) =>
    access.get(discordChannelId) ?? 'open'

  return {
    asked,
    transports: {
      fetchChannelHistory: async ({ discordChannelId }) => {
        if (access.has(discordChannelId)) {
          asked.push(`history of ${discordChannelId}`)
        }

        if (accessTo(discordChannelId) === 'open') return []

        throw new ChannelHistoryRefusedError('Refused by Discord')
      },
      fetchLastMessageIds: async () => [],
      isChannelGone: async (discordChannelId) => {
        if (access.has(discordChannelId)) {
          asked.push(`whether ${discordChannelId} is gone`)
        }

        if (accessTo(discordChannelId) === 'unanswered') {
          throw new Error('Discord answered 500')
        }

        return accessTo(discordChannelId) === 'gone'
      },
    },
  }
}

async function runEverythingQueued() {
  vi.useFakeTimers({ toFake: ['setTimeout'] })

  const gaveUp = vi.spyOn(console, 'error').mockImplementation(() => {})
  const runner = makeSchedulerRunner([])

  runner.start()
  await vi.advanceTimersByTimeAsync(60_000)
  await runner.stop()
  vi.useRealTimers()

  expect(gaveUp).not.toHaveBeenCalled()

  gaveUp.mockRestore()
}

async function reconnect(
  { transports }: ReturnType<typeof discordWhere>,
  activeThreads: Channel[] = []
) {
  await atADistinctInstant(() =>
    fromSuccess(recordGatewayConnection)({}, ownerContext())
  )
  await atADistinctInstant(() =>
    fromSuccess(reconcileThreadArchivings)(
      {
        activeThreadDiscordChannelIds: activeThreads.map(
          ({ discordChannelId }) => discordChannelId
        ),
      },
      ownerContext()
    )
  )

  backfillIngestedChannels.enqueue(transports)
  await runEverythingQueued()
}

async function refuseTheFinalBackfillOf(thread: Channel) {
  await atADistinctInstant(() =>
    fromSuccess(recordChannelArchiving)(
      { discordChannelId: thread.discordChannelId },
      ownerContext()
    )
  )
  await atADistinctInstant(() =>
    fromSuccess(runChannelBackfill)(
      {
        channelId: thread.id,
        fetchChannelHistory: async () => {
          throw new ChannelHistoryRefusedError('Refused by Discord')
        },
      },
      ownerContext()
    )
  )
}

async function readingOf(channel: Channel) {
  const { ingestion } = await fromSuccess(readIngestionStatus)(
    {},
    ownerContext()
  )
  const { channels } = await fromSuccess(listChannels)({}, ownerContext())

  return {
    listed: channels.some(({ channelId }) => channelId === channel.id),
    unavailable: ingestion.backfill.unavailableChannelNames.includes(
      channel.name
    ),
  }
}

async function troubledChannelCounts() {
  const { ingestion } = await fromSuccess(readIngestionStatus)(
    {},
    ownerContext()
  )

  const { failed, unavailable } = ingestion.backfill.channels

  return { failed, unavailable }
}

async function readersAnsweringWith(
  { id }: { id: string },
  { id: channelId }: Channel
) {
  const window = { channelId, since: '2026-07-30T08:00:00.000Z' }
  const context = ownerContext()
  const includesIt = (messages: { messageId: string }[]) =>
    messages.some(({ messageId }) => messageId === id)
  const [{ activity }, bookmarks, catchUp, count, mentions] = await Promise.all(
    [
      fromSuccess(readActivitySince)({ since: window.since }, context),
      fromSuccess(listBookmarks)({}, context),
      fromSuccess(catchUpSince)(window, context),
      fromSuccess(countMessages)(window, context),
      fromSuccess(listMentions)({ since: window.since }, context),
    ]
  )

  return {
    activity: activity.mentions.count === 1,
    bookmarks: includesIt(bookmarks.bookmarks),
    catchUp: includesIt(catchUp.messages),
    count: count.total === 1,
    mentions: includesIt(mentions.messages),
  }
}

function removalsOf(channel: Channel) {
  return db()
    .selectFrom('channelRemovals')
    .select('id')
    .where('channelId', '=', channel.id)
    .execute()
}

function runsOf(channel: Channel) {
  return db()
    .selectFrom('backfillRuns')
    .leftJoin(
      'backfillRunFailures',
      'backfillRunFailures.backfillRunId',
      'backfillRuns.id'
    )
    .leftJoin(
      'backfillRunRefusals',
      'backfillRunRefusals.backfillRunId',
      'backfillRuns.id'
    )
    .select([
      'backfillRunFailures.errorMessage',
      'backfillRunRefusals.id as refusalId',
    ])
    .where('backfillRuns.channelId', '=', channel.id)
    .orderBy('backfillRuns.createdAt', 'asc')
    .orderBy('backfillRuns.id', 'asc')
    .execute()
}

describe('backfillIngestedChannels', () => {
  it('stops counting a thread deleted while the bot was away, and keeps answering for what it said', async () => {
    const thread = await createNamedChannel(1)
    const access = new Map<string, Access>([[thread.discordChannelId, 'open']])
    const discord = discordWhere(access)
    const said = await createBookmarkedMessage({
      channelId: thread.id,
      discordCreatedAt: '2026-07-30T09:00:00.000Z',
      mentionedDiscordUserIds: [ownerContext().owner.discordUserId],
    })
    const troubledBefore = await troubledChannelCounts()

    await reconnect(discord, [thread])

    expect(await readingOf(thread)).toEqual({
      listed: true,
      unavailable: false,
    })

    access.set(thread.discordChannelId, 'gone')
    discord.asked.length = 0
    await reconnect(discord)

    expect(discord.asked).toEqual([
      `history of ${thread.discordChannelId}`,
      `whether ${thread.discordChannelId} is gone`,
    ])
    expect(await readingOf(thread)).toEqual({
      listed: false,
      unavailable: false,
    })
    expect(await troubledChannelCounts()).toEqual(troubledBefore)
    expect(await removalsOf(thread)).toHaveLength(1)
    expect(await runsOf(thread)).toEqual([
      { errorMessage: null, refusalId: null },
      {
        errorMessage: 'Refused by Discord',
        refusalId: expect.any(String),
      },
    ])

    discord.asked.length = 0
    await reconnect(discord)

    expect(discord.asked).toEqual([])
    expect(await removalsOf(thread)).toHaveLength(1)

    expect(await readersAnsweringWith(said, thread)).toEqual({
      activity: true,
      bookmarks: true,
      catchUp: true,
      count: true,
      mentions: true,
    })
  })

  it('removes a channel that is not a thread when Discord says it is gone', async () => {
    const channel = await createNamedChannel(0)
    const discord = discordWhere(
      new Map<string, Access>([[channel.discordChannelId, 'gone']])
    )

    await reconnect(discord)

    expect(await readingOf(channel)).toEqual({
      listed: false,
      unavailable: false,
    })
    expect(await removalsOf(channel)).toHaveLength(1)
  })

  it('clears the deleted threads a store already held as refused, on its first sweep', async () => {
    const [first, second] = [
      await createNamedChannel(1),
      await createNamedChannel(1),
    ]
    const discord = discordWhere(
      new Map<string, Access>([
        [first.discordChannelId, 'gone'],
        [second.discordChannelId, 'gone'],
      ])
    )

    await refuseTheFinalBackfillOf(first)
    await refuseTheFinalBackfillOf(second)

    expect(await readingOf(first)).toEqual({ listed: true, unavailable: true })
    expect(await readingOf(second)).toEqual({ listed: true, unavailable: true })

    await reconnect(discord)

    expect(discord.asked).toEqual([
      `whether ${first.discordChannelId} is gone`,
      `whether ${second.discordChannelId} is gone`,
    ])
    expect(await readingOf(first)).toEqual({
      listed: false,
      unavailable: false,
    })
    expect(await readingOf(second)).toEqual({
      listed: false,
      unavailable: false,
    })
  })

  it('keeps a thread the bot may not read as unavailable, asks once per reconnect, and clears it if it is deleted later', async () => {
    const readable = await createNamedChannel(0)
    const thread = await createNamedChannel(1)
    const access = new Map<string, Access>([
      [thread.discordChannelId, 'hidden'],
    ])
    const discord = discordWhere(access)

    await reconnect(discord)

    for (const _later of ['first', 'second']) {
      discord.asked.length = 0
      await reconnect(discord)

      expect(discord.asked).toEqual([
        `whether ${thread.discordChannelId} is gone`,
      ])
      expect(await readingOf(thread)).toEqual({
        listed: true,
        unavailable: true,
      })
    }

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      ownerContext()
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'unavailable',
      channels: { failed: 0 },
      failedChannelNames: [],
      ...backfillStatusCopy.unavailable,
    })
    expect(await readingOf(readable)).toEqual({
      listed: true,
      unavailable: false,
    })
    expect(await removalsOf(thread)).toHaveLength(0)

    access.set(thread.discordChannelId, 'gone')
    await reconnect(discord)

    expect(await readingOf(thread)).toEqual({
      listed: false,
      unavailable: false,
    })
  })

  it('records nothing about a thread whose lookup fails, and still looks up the ones after it', async () => {
    const [unanswered, deleted] = [
      await createNamedChannel(1),
      await createNamedChannel(1),
    ]
    const discord = discordWhere(
      new Map<string, Access>([
        [unanswered.discordChannelId, 'unanswered'],
        [deleted.discordChannelId, 'gone'],
      ])
    )

    await refuseTheFinalBackfillOf(unanswered)
    await refuseTheFinalBackfillOf(deleted)
    await reconnect(discord)

    expect(discord.asked).toEqual([
      `whether ${unanswered.discordChannelId} is gone`,
      `whether ${deleted.discordChannelId} is gone`,
    ])
    expect(await readingOf(unanswered)).toEqual({
      listed: true,
      unavailable: true,
    })
    expect(await removalsOf(unanswered)).toHaveLength(0)
    expect(await readingOf(deleted)).toEqual({
      listed: false,
      unavailable: false,
    })
  })

  it('looks nothing up when Discord would not list the channels', async () => {
    const thread = await createNamedChannel(1)
    const discord = discordWhere(
      new Map<string, Access>([[thread.discordChannelId, 'gone']])
    )

    await refuseTheFinalBackfillOf(thread)
    await reconnect({
      ...discord,
      transports: {
        ...discord.transports,
        fetchLastMessageIds: async () => {
          throw new Error('Discord answered 500')
        },
      },
    })

    expect(discord.asked).toEqual([])
    expect(await readingOf(thread)).toEqual({ listed: true, unavailable: true })
  })
})

describe('recordRemovalsOfGoneThreads', () => {
  it('asks the scheduler to keep only one waiting lookup, so a reconnect in the middle repeats none', () => {
    expect(recordRemovalsOfGoneThreads.dedupe).toBe(true)
  })
})
