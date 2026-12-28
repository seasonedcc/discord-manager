import { randomUUID } from 'node:crypto'
import { fromSuccess } from 'composable-functions'
import { vi } from 'vitest'
import { ownerContext } from '~/business/auth.server'
import { readIngestionStatus } from '~/business/ingestion-status.server'
import { makeJob, makeSchedulerRunner } from '~/framework/scheduler.server'
import { configuredGuild, createChannel, snowflake } from '~/test/fixtures'
import { afterEach, beforeEach, db, describe, expect, it } from '~/test/prelude'
import { atADistinctInstant } from '~/test/store-clock'
import {
  type BackfilledMessage,
  ChannelHistoryRefusedError,
  type FetchChannelHistory,
  pageLimitReachedMessage,
} from './ingestion.common'
import {
  backfillChannel,
  backfillIngestedChannels,
  recordGatewayConnection,
  recordIncomingMessage,
  runChannelBackfill,
} from './ingestion.server'

const messagesPerRun = 6
const isChannelGone = async () => false

vi.mock('./ingestion.common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ingestion.common')>()),
  backfillPageLimit: 2,
  backfillPageSize: 3,
}))

afterEach(() => {
  vi.restoreAllMocks()
})

function consecutiveMessages(count: number) {
  const firstId = BigInt(snowflake())

  return Array.from(
    { length: count },
    (_, index): BackfilledMessage => ({
      attachments: [],
      author: {
        discordUserId: randomUUID(),
        displayName: `display-name-${randomUUID()}`,
        username: `username-${randomUUID()}`,
      },
      content: `content-${randomUUID()}`,
      discordCreatedAt: new Date(
        Date.parse('2026-07-30T09:00:00.000Z') + index * 1000
      ).toISOString(),
      discordMessageId: (firstId + BigInt(index)).toString(),
      embeds: [],
      mentionedDiscordUserIds: [],
      reactions: [],
    })
  )
}

function pageAfter(
  history: BackfilledMessage[],
  {
    afterDiscordMessageId,
    limit,
  }: Pick<Parameters<FetchChannelHistory>[0], 'afterDiscordMessageId' | 'limit'>
) {
  return history
    .filter(
      ({ discordMessageId }) =>
        BigInt(discordMessageId) > BigInt(afterDiscordMessageId)
    )
    .slice(0, limit)
}

async function passTheWholeQueue(times: number) {
  let everyPassIsOver: () => void = () => {}
  const passes = new Promise<void>((resolve) => {
    everyPassIsOver = resolve
  })
  const lastInLine = makeJob('lastInLine', async (passesLeft: number) => {
    if (passesLeft === 0) return everyPassIsOver()

    lastInLine.enqueue(passesLeft - 1)
  })
  const runner = makeSchedulerRunner([])

  lastInLine.enqueue(times)
  runner.start()
  await passes
  await runner.stop()
}

describe('backfillChannel', () => {
  beforeEach(async () => {
    await fromSuccess(recordGatewayConnection)({}, ownerContext())
  })

  it('finishes a history longer than one run may read from a single sweep, while live messages arrive and other channels get their turn', async () => {
    const guild = await configuredGuild()
    const long = await atADistinctInstant(() =>
      createChannel({ guildId: guild.id })
    )
    const short = await createChannel({ guildId: guild.id })
    const history = consecutiveMessages(messagesPerRun * 2 + 3)
    const [alreadyLive, liveBetweenRuns] = history.slice(-2)
    const posted = history.slice(0, -1)
    const turns: string[] = []
    const hearLive = (message: BackfilledMessage) =>
      fromSuccess(recordIncomingMessage)(
        {
          ...message,
          channel: {
            discordChannelId: long.discordChannelId,
            isThread: false,
            name: 'general',
          },
        },
        ownerContext()
      )

    await hearLive(alreadyLive)
    backfillIngestedChannels.enqueue({
      fetchChannelHistory: async ({ discordChannelId, ...page }) => {
        if (turns.at(-1) !== discordChannelId) turns.push(discordChannelId)
        if (discordChannelId === long.discordChannelId) {
          return pageAfter(posted, page)
        }

        posted.push(liveBetweenRuns)
        await hearLive(liveBetweenRuns)

        return []
      },
      fetchLastMessageIds: async () => [],
      isChannelGone,
    })
    await passTheWholeQueue(8)

    expect(
      await db()
        .selectFrom('messages')
        .select('discordMessageId')
        .where('channelId', '=', long.id)
        .orderBy('discordCreatedAt', 'asc')
        .execute()
    ).toEqual(history.map(({ discordMessageId }) => ({ discordMessageId })))
    expect(turns).toEqual([
      long.discordChannelId,
      short.discordChannelId,
      long.discordChannelId,
    ])
  })

  it('never makes a long history wait for more than one lookup of a refused thread', async () => {
    const guild = await configuredGuild()
    const refused: string[] = []

    for (let count = 0; count < 2; count += 1) {
      const thread = await atADistinctInstant(() =>
        createChannel({ archived: true, guildId: guild.id, isThread: 1 })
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
      refused.push(thread.discordChannelId)
    }

    const long = await createChannel({ guildId: guild.id })
    const history = consecutiveMessages(messagesPerRun + 1)
    const turns: string[] = []

    backfillIngestedChannels.enqueue({
      fetchChannelHistory: async ({ discordChannelId, ...page }) => {
        if (discordChannelId !== long.discordChannelId) return []
        if (turns.at(-1) !== discordChannelId) turns.push(discordChannelId)

        return pageAfter(history, page)
      },
      fetchLastMessageIds: async () => [],
      isChannelGone: async (discordChannelId) => {
        turns.push(discordChannelId)

        return true
      },
    })
    await passTheWholeQueue(8)

    expect(turns).toEqual([
      long.discordChannelId,
      refused[0],
      long.discordChannelId,
      refused[1],
    ])
  })

  it('asks for another run when it stops at the page limit', async () => {
    const guild = await configuredGuild()
    const channel = await createChannel({ guildId: guild.id })
    const history = consecutiveMessages(messagesPerRun + 1)
    const fetchChannelHistory: FetchChannelHistory = async (page) =>
      pageAfter(history, page)
    const enqueue = vi
      .spyOn(backfillChannel, 'enqueue')
      .mockImplementation(() => {})

    await backfillChannel.run({
      channelId: channel.id,
      fetchChannelHistory,
      isChannelGone,
    })

    expect(enqueue.mock.calls).toEqual([
      [{ channelId: channel.id, fetchChannelHistory, isChannelGone }],
    ])
  })

  it('finishes an archived thread after a restart that came before its next run', async () => {
    const guild = await configuredGuild()
    const thread = await atADistinctInstant(() =>
      createChannel({ archived: true, guildId: guild.id, isThread: 1 })
    )
    const history = consecutiveMessages(messagesPerRun + 1)
    const fetchChannelHistory: FetchChannelHistory = async ({
      discordChannelId,
      ...page
    }) =>
      discordChannelId === thread.discordChannelId
        ? pageAfter(history, page)
        : []
    const readBackfillStatus = async () => {
      const { ingestion } = await fromSuccess(readIngestionStatus)(
        {},
        ownerContext()
      )

      return ingestion.backfill.status
    }
    const nextRun = vi
      .spyOn(backfillChannel, 'enqueue')
      .mockImplementation(() => {})

    await backfillChannel.run({
      channelId: thread.id,
      fetchChannelHistory,
      isChannelGone,
    })
    nextRun.mockRestore()

    expect(await readBackfillStatus()).toBe('running')

    backfillIngestedChannels.enqueue({
      fetchChannelHistory,
      fetchLastMessageIds: async () => [],
      isChannelGone,
    })
    await passTheWholeQueue(4)

    expect(await readBackfillStatus()).toBe('completed')
  })

  it('asks for nothing more once the history is complete', async () => {
    const guild = await configuredGuild()
    const channel = await createChannel({ guildId: guild.id })
    const history = consecutiveMessages(messagesPerRun - 1)
    const enqueue = vi
      .spyOn(backfillChannel, 'enqueue')
      .mockImplementation(() => {})

    await backfillChannel.run({
      channelId: channel.id,
      fetchChannelHistory: async (page) => pageAfter(history, page),
      isChannelGone,
    })

    expect(enqueue).not.toHaveBeenCalled()
  })

  it('leaves a failed run to the scheduler, whose retry goes on alone', async () => {
    const guild = await configuredGuild()
    const channel = await createChannel({ guildId: guild.id })
    const history = consecutiveMessages(messagesPerRun + 1)
    let refusals = 1
    let reachTheNewestMessage: () => void = () => {}
    const newestMessageReached = new Promise<void>((resolve) => {
      reachTheNewestMessage = resolve
    })
    const runner = makeSchedulerRunner([])

    backfillChannel.enqueue({
      channelId: channel.id,
      fetchChannelHistory: async (page) => {
        if (refusals > 0) {
          refusals -= 1
          throw new Error('Discord answered 500')
        }

        const messages = pageAfter(history, page)

        if (messages.at(-1) === history.at(-1)) reachTheNewestMessage()

        return messages
      },
      isChannelGone,
    })
    runner.start()
    await newestMessageReached
    await runner.stop()
    await passTheWholeQueue(4)

    const outcomes = await db()
      .selectFrom('backfillRuns')
      .leftJoin(
        'backfillRunFailures',
        'backfillRunFailures.backfillRunId',
        'backfillRuns.id'
      )
      .select('backfillRunFailures.errorMessage')
      .where('backfillRuns.channelId', '=', channel.id)
      .orderBy('backfillRuns.id', 'asc')
      .execute()

    expect(outcomes.map(({ errorMessage }) => errorMessage)).toEqual([
      'Discord answered 500',
      pageLimitReachedMessage,
      null,
    ])
  })
})
