import { randomUUID } from 'node:crypto'
import { fromSuccess, isContextError } from 'composable-functions'
import {
  backfillStatusCopy,
  gatewayActivityCopy,
} from '~/business/ingestion-status.common'
import {
  readGatewayActivity,
  readIngestionStatus,
} from '~/business/ingestion-status.server'
import {
  backfillStallThresholdMinutes,
  pageLimitReachedMessage,
} from '~/business/ingestion.common'
import { newId } from '~/framework/db.server'
import {
  createChannel,
  createGuild,
  createMessage,
  ownerContext,
} from '~/test/fixtures'
import { afterEach, db, describe, expect, it, vi } from '~/test/prelude'

afterEach(() => {
  vi.useRealTimers()
})

function minutesAgo(minutes: number) {
  return new Date(Date.now() - minutes * 60_000).toISOString()
}

async function startBackfillRun(
  channelId: string,
  startedAt = new Date().toISOString()
) {
  return await db()
    .insertInto('backfillRuns')
    .values({ id: newId(), channelId, createdAt: startedAt })
    .returningAll()
    .executeTakeFirstOrThrow()
}

function completeBackfillRun(backfillRunId: string) {
  return db()
    .insertInto('backfillRunCompletions')
    .values({
      backfillRunId,
      fetchedMessageCount: 0,
      id: newId(),
      storedMessageCount: 0,
    })
    .execute()
}

function failBackfillRun(backfillRunId: string, errorMessage: string) {
  return db()
    .insertInto('backfillRunFailures')
    .values({ backfillRunId, errorMessage, id: newId() })
    .execute()
}

function refuseBackfillRun(
  backfillRunId: string,
  errorMessage = 'Missing Access'
) {
  return db()
    .transaction()
    .execute(async (trx) => {
      await trx
        .insertInto('backfillRunFailures')
        .values({ backfillRunId, errorMessage, id: newId() })
        .execute()
      await trx
        .insertInto('backfillRunRefusals')
        .values({ backfillRunId, id: newId() })
        .execute()
    })
}

async function leaveReactionsUnread(backfillRunId: string, channelId: string) {
  const message = await createMessage({ channelId })

  await db()
    .insertInto('backfillRunUnreadReactions')
    .values({ backfillRunId, id: newId(), messageId: message.id })
    .execute()
}

async function recordBackfillSweep(createdAt: string) {
  return await db()
    .insertInto('backfillSweeps')
    .values({ id: newId(), createdAt })
    .returning('id')
    .executeTakeFirstOrThrow()
}

describe('readGatewayActivity', () => {
  it('refuses a context that cannot read messages', async () => {
    const result = await readGatewayActivity(
      {},
      { ...(await ownerContext()), canReadMessages: false }
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isContextError(result.errors[0])).toBe(true)
  })

  it('reads the same gateway activity ingestion status reports', async () => {
    const context = await ownerContext()

    await db()
      .insertInto('gatewayConnections')
      .values({ id: newId(), createdAt: '2099-06-01T00:00:00.000Z' })
      .execute()

    const { gateway } = await fromSuccess(readGatewayActivity)({}, context)
    const { ingestion } = await fromSuccess(readIngestionStatus)({}, context)

    expect(gateway.activity).toBe('receiving')
    expect(ingestion.gateway).toEqual({
      ...gateway,
      ...gatewayActivityCopy[gateway.activity],
    })
  })
})

describe('readIngestionStatus', () => {
  it('refuses a context that cannot read messages', async () => {
    const guild = await createGuild()
    const context = await ownerContext({ guildId: guild.id })

    const result = await readIngestionStatus(
      {},
      { ...context, canReadMessages: false }
    )

    expect(result.success).toBe(false)
    if (result.success) throw new Error('expected a failure')
    expect(isContextError(result.errors[0])).toBe(true)
  })

  it('reads the newest connection and disconnection the bot recorded', async () => {
    const guild = await createGuild()

    await db()
      .insertInto('gatewayDisconnections')
      .values({ id: newId(), createdAt: '2099-06-02T00:00:00.000Z' })
      .execute()
    await db()
      .insertInto('gatewayConnections')
      .values({ id: newId(), createdAt: '2099-06-03T00:00:00.000Z' })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.gateway).toEqual({
      activity: 'receiving',
      lastAliveAt: '2099-06-03T00:00:00.000Z',
      lastConnectedAt: '2099-06-03T00:00:00.000Z',
      lastDisconnectedAt: '2099-06-02T00:00:00.000Z',
      ...gatewayActivityCopy.receiving,
    })
  })

  it('reads a heartbeat newer than the connection as the newest sign of life', async () => {
    const guild = await createGuild()

    await db()
      .insertInto('gatewayConnections')
      .values({ id: newId(), createdAt: '2099-06-03T00:00:00.000Z' })
      .execute()
    await db()
      .insertInto('gatewayHeartbeats')
      .values({ id: newId(), createdAt: '2099-06-04T00:00:00.000Z' })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.gateway.lastAliveAt).toBe('2099-06-04T00:00:00.000Z')
    expect(ingestion.gateway.lastConnectedAt).toBe('2099-06-03T00:00:00.000Z')
  })

  it('goes quiet five minutes after the last sign of life, however recently an attempt to reconnect failed', async () => {
    const context = await ownerContext()

    await db()
      .insertInto('gatewayHeartbeats')
      .values({ id: newId(), createdAt: '2099-06-05T00:00:00.000Z' })
      .execute()
    await db()
      .insertInto('gatewayDisconnections')
      .values([
        { id: newId(), createdAt: '2099-06-05T00:00:30.000Z' },
        { id: newId(), createdAt: '2099-06-05T00:04:59.000Z' },
        { id: newId(), createdAt: '2099-06-05T00:05:00.000Z' },
      ])
      .execute()

    vi.setSystemTime('2099-06-05T00:05:00.000Z')
    const beforeTheThreshold = await fromSuccess(readIngestionStatus)(
      {},
      context
    )

    vi.setSystemTime('2099-06-05T00:05:00.001Z')
    const pastTheThreshold = await fromSuccess(readIngestionStatus)({}, context)

    expect(beforeTheThreshold.ingestion.gateway.activity).toBe('receiving')
    expect(pastTheThreshold.ingestion.gateway).toMatchObject({
      activity: 'quiet',
      lastAliveAt: '2099-06-05T00:00:00.000Z',
      lastDisconnectedAt: '2099-06-05T00:05:00.000Z',
      ...gatewayActivityCopy.quiet,
    })
  })

  it('counts the furthest a backfill walked, not whichever progress row it read last', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const run = await startBackfillRun(channel.id)
    const walkedAt = new Date().toISOString()
    const [furthestPageId, earlierPageId] = [newId(), newId()].sort()

    await db()
      .insertInto('backfillRunProgress')
      .values([
        {
          id: earlierPageId,
          backfillRunId: run.id,
          fetchedMessageCount: 100,
          storedMessageCount: 40,
          createdAt: walkedAt,
        },
        {
          id: furthestPageId,
          backfillRunId: run.id,
          fetchedMessageCount: 250,
          storedMessageCount: 90,
          createdAt: walkedAt,
        },
      ])
      .execute()
    await db()
      .insertInto('backfillRunCompletions')
      .values({
        id: newId(),
        backfillRunId: run.id,
        fetchedMessageCount: 250,
        storedMessageCount: 90,
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toEqual({
      status: 'completed',
      channels: {
        completed: 1,
        failed: 0,
        reactionsUnread: 0,
        running: 0,
        stalled: 0,
        unavailable: 0,
      },
      failedChannelNames: [],
      neverRanChannelCount: 0,
      reactionsUnreadChannelNames: [],
      unavailableChannelNames: [],
      fetchedMessageCount: 250,
      storedMessageCount: 90,
      lastCheckedAt: null,
      lastRunStartedAt: run.createdAt,
      ...backfillStatusCopy.completed,
    })
  })

  it('counts the channels no backfill has ever visited', async () => {
    const guild = await createGuild()
    const visited = await createChannel({ guildId: guild.id })
    await createChannel({ guildId: guild.id })
    const run = await startBackfillRun(visited.id)

    await db()
      .insertInto('backfillRunCompletions')
      .values({
        id: newId(),
        backfillRunId: run.id,
        fetchedMessageCount: 5,
        storedMessageCount: 5,
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'running',
      channels: { completed: 1, failed: 0, running: 0, stalled: 0 },
      neverRanChannelCount: 1,
      ...backfillStatusCopy.running,
    })
  })

  it('leaves out the channels the bot can no longer see', async () => {
    const guild = await createGuild()
    const visited = await createChannel({ guildId: guild.id })
    const removed = await createChannel({ guildId: guild.id })
    const run = await startBackfillRun(visited.id)

    await db()
      .insertInto('channelRemovals')
      .values({ id: newId(), channelId: removed.id })
      .execute()
    await db()
      .insertInto('backfillRunCompletions')
      .values({
        id: newId(),
        backfillRunId: run.id,
        fetchedMessageCount: 5,
        storedMessageCount: 5,
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'completed',
      neverRanChannelCount: 0,
    })
  })

  it('names the channels whose newest backfill failed', async () => {
    const guild = await createGuild()
    const failing = await createChannel({
      guildId: guild.id,
      name: 'incident-room',
    })
    const run = await startBackfillRun(failing.id)

    await db()
      .insertInto('backfillRunFailures')
      .values({
        id: newId(),
        backfillRunId: run.id,
        errorMessage: 'Discord answered 500',
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill.failedChannelNames).toEqual(['incident-room'])
  })

  it('reads a backfill waiting to go on after a full run as running, however long its turn takes', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const startedAt = minutesAgo(backfillStallThresholdMinutes + 1)
    const run = await startBackfillRun(channel.id, startedAt)

    await db()
      .insertInto('backfillRunFailures')
      .values({
        backfillRunId: run.id,
        createdAt: startedAt,
        errorMessage: pageLimitReachedMessage,
        id: newId(),
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'running',
      channels: { completed: 0, failed: 0, running: 1, stalled: 0 },
      failedChannelNames: [],
      ...backfillStatusCopy.running,
    })
  })

  it('reads a backfill that has said nothing for too long as stalled', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })

    await startBackfillRun(
      channel.id,
      minutesAgo(backfillStallThresholdMinutes + 1)
    )

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'stalled',
      channels: { completed: 0, failed: 0, running: 0, stalled: 1 },
      ...backfillStatusCopy.stalled,
    })
  })

  it('keeps a long backfill running while its progress rows keep arriving', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const run = await startBackfillRun(
      channel.id,
      minutesAgo(backfillStallThresholdMinutes * 4)
    )

    await db()
      .insertInto('backfillRunProgress')
      .values({
        id: newId(),
        backfillRunId: run.id,
        fetchedMessageCount: 700,
        storedMessageCount: 700,
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'running',
      channels: { completed: 0, failed: 0, running: 1, stalled: 0 },
      fetchedMessageCount: 700,
      ...backfillStatusCopy.running,
    })
  })

  it('judges a stall by the newest progress row, not the first one the run recorded', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const run = await startBackfillRun(
      channel.id,
      minutesAgo(backfillStallThresholdMinutes * 4)
    )

    await db()
      .insertInto('backfillRunProgress')
      .values([
        {
          id: newId(),
          backfillRunId: run.id,
          fetchedMessageCount: 300,
          storedMessageCount: 300,
          createdAt: minutesAgo(backfillStallThresholdMinutes * 3),
        },
        {
          id: newId(),
          backfillRunId: run.id,
          fetchedMessageCount: 700,
          storedMessageCount: 700,
          createdAt: new Date().toISOString(),
        },
      ])
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'running',
      channels: { completed: 0, failed: 0, running: 1, stalled: 0 },
      ...backfillStatusCopy.running,
    })
  })

  it('speaks for the worst channel when one backfill failed', async () => {
    const guild = await createGuild()
    const failing = await createChannel({ guildId: guild.id })
    const finished = await createChannel({ guildId: guild.id })
    const failedRun = await startBackfillRun(failing.id)
    const completedRun = await startBackfillRun(finished.id)

    await db()
      .insertInto('backfillRunFailures')
      .values({
        id: newId(),
        backfillRunId: failedRun.id,
        errorMessage: 'Discord answered 500',
      })
      .execute()
    await db()
      .insertInto('backfillRunCompletions')
      .values({
        id: newId(),
        backfillRunId: completedRun.id,
        fetchedMessageCount: 12,
        storedMessageCount: 12,
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'failed',
      channels: { completed: 1, failed: 1, running: 0, stalled: 0 },
      ...backfillStatusCopy.failed,
    })
  })

  it('names the channels whose finished backfill could not read some reactions', async () => {
    const guild = await createGuild()
    const channel = await createChannel({
      guildId: guild.id,
      name: 'design-review',
    })
    const message = await createMessage({ channelId: channel.id })
    const run = await startBackfillRun(channel.id)

    await db()
      .insertInto('backfillRunCompletions')
      .values({
        id: newId(),
        backfillRunId: run.id,
        fetchedMessageCount: 3,
        storedMessageCount: 3,
      })
      .execute()
    await db()
      .insertInto('backfillRunUnreadReactions')
      .values({ id: newId(), backfillRunId: run.id, messageId: message.id })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'reactionsUnread',
      channels: {
        completed: 0,
        failed: 0,
        reactionsUnread: 1,
        running: 0,
        stalled: 0,
      },
      reactionsUnreadChannelNames: ['design-review'],
      ...backfillStatusCopy.reactionsUnread,
    })
  })

  it.each([
    { ending: 'stopped at the page limit', reason: pageLimitReachedMessage },
    { ending: 'failed partway', reason: 'Discord answered 500' },
  ])(
    'still names the channel when the run that could not read reactions $ending and a later one finished',
    async ({ reason }) => {
      const guild = await createGuild()
      const channel = await createChannel({
        guildId: guild.id,
        name: 'design-review',
      })
      const sameInstant = minutesAgo(3)
      const earlier = await startBackfillRun(channel.id, sameInstant)
      const cutShort = await startBackfillRun(channel.id, sameInstant)
      const inBetween = await startBackfillRun(channel.id, minutesAgo(2))
      const last = await startBackfillRun(channel.id, minutesAgo(1))

      await completeBackfillRun(earlier.id)
      await leaveReactionsUnread(cutShort.id, channel.id)
      await failBackfillRun(cutShort.id, reason)
      await failBackfillRun(inBetween.id, reason)
      await completeBackfillRun(last.id)

      const { ingestion } = await fromSuccess(readIngestionStatus)(
        {},
        await ownerContext({ guildId: guild.id })
      )

      expect(ingestion.backfill).toMatchObject({
        status: 'reactionsUnread',
        channels: { completed: 0, reactionsUnread: 1 },
        reactionsUnreadChannelNames: ['design-review'],
      })
    }
  )

  it.each([
    { apart: 'a minute apart', firstAt: minutesAgo(2), lastAt: minutesAgo(1) },
    {
      apart: 'in the same instant',
      firstAt: '2026-07-30T09:00:00.000Z',
      lastAt: '2026-07-30T09:00:00.000Z',
    },
  ])(
    'stops naming the channel once another backfill finished after the one that completed without them, $apart',
    async ({ firstAt, lastAt }) => {
      const guild = await createGuild()
      const channel = await createChannel({ guildId: guild.id })
      const first = await startBackfillRun(channel.id, firstAt)
      const last = await startBackfillRun(channel.id, lastAt)

      await leaveReactionsUnread(first.id, channel.id)
      await completeBackfillRun(first.id)
      await completeBackfillRun(last.id)

      const { ingestion } = await fromSuccess(readIngestionStatus)(
        {},
        await ownerContext({ guildId: guild.id })
      )

      expect(ingestion.backfill).toMatchObject({
        status: 'completed',
        channels: { completed: 1, reactionsUnread: 0 },
        reactionsUnreadChannelNames: [],
      })
    }
  )

  it('names no channel for the reactions another one is missing', async () => {
    const guild = await createGuild()
    const partial = await createChannel({ guildId: guild.id, name: 'partial' })
    const whole = await createChannel({ guildId: guild.id, name: 'whole' })
    const partialRun = await startBackfillRun(partial.id)
    const wholeRun = await startBackfillRun(whole.id)

    await leaveReactionsUnread(partialRun.id, partial.id)
    await completeBackfillRun(partialRun.id)
    await completeBackfillRun(wholeRun.id)

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      channels: { completed: 1, reactionsUnread: 1 },
      reactionsUnreadChannelNames: ['partial'],
    })
  })

  it('still speaks for the failed channel when another one only missed its reactions', async () => {
    const guild = await createGuild()
    const failing = await createChannel({ guildId: guild.id })
    const partial = await createChannel({ guildId: guild.id })
    const message = await createMessage({ channelId: partial.id })
    const failedRun = await startBackfillRun(failing.id)
    const partialRun = await startBackfillRun(partial.id)

    await db()
      .insertInto('backfillRunFailures')
      .values({
        id: newId(),
        backfillRunId: failedRun.id,
        errorMessage: 'Discord answered 500',
      })
      .execute()
    await db()
      .insertInto('backfillRunCompletions')
      .values({
        id: newId(),
        backfillRunId: partialRun.id,
        fetchedMessageCount: 4,
        storedMessageCount: 4,
      })
      .execute()
    await db()
      .insertInto('backfillRunUnreadReactions')
      .values({
        id: newId(),
        backfillRunId: partialRun.id,
        messageId: message.id,
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'failed',
      channels: {
        completed: 0,
        failed: 1,
        reactionsUnread: 1,
        running: 0,
        stalled: 0,
      },
      ...backfillStatusCopy.failed,
    })
  })

  it('never repeats what Discord said about a failed backfill', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const run = await startBackfillRun(channel.id)
    const errorMessage = `discord-refused-${randomUUID()}`

    await db()
      .insertInto('backfillRunFailures')
      .values({ id: newId(), backfillRunId: run.id, errorMessage })
      .execute()

    const status = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(status.ingestion.backfill.status).toBe('failed')
    expect(JSON.stringify(status)).not.toContain(errorMessage)
    expect(JSON.stringify(status)).not.toContain('errorMessage')
  })

  it('names a channel Discord has hidden the way it was last called, and leaves out one it never named', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id, name: 'roadmap' })
    const neverSeen = await createChannel({
      guildId: guild.id,
      name: '___hidden___',
    })

    await db()
      .insertInto('channelDetailRevisions')
      .values({
        channelId: channel.id,
        createdAt: '2099-01-01T00:00:00.000Z',
        id: newId(),
        isThread: 0,
        name: '___hidden___',
      })
      .execute()
    await refuseBackfillRun((await startBackfillRun(channel.id)).id)
    await refuseBackfillRun((await startBackfillRun(neverSeen.id)).id)

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      channels: { unavailable: 1 },
      neverRanChannelCount: 0,
      unavailableChannelNames: ['roadmap'],
    })
  })

  it('names the channels Discord does not let the bot read, apart from the ones that failed', async () => {
    const guild = await createGuild()
    const hidden = await createChannel({
      guildId: guild.id,
      name: 'leadership',
    })
    const finished = await createChannel({ guildId: guild.id })
    const refusedRun = await startBackfillRun(hidden.id)
    const completedRun = await startBackfillRun(finished.id)

    await refuseBackfillRun(refusedRun.id)
    await completeBackfillRun(completedRun.id)

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'unavailable',
      channels: {
        completed: 1,
        failed: 0,
        reactionsUnread: 0,
        running: 0,
        stalled: 0,
        unavailable: 1,
      },
      failedChannelNames: [],
      unavailableChannelNames: ['leadership'],
      ...backfillStatusCopy.unavailable,
    })
  })

  it('says the bot can read nothing when Discord refused every channel and thread', async () => {
    const guild = await createGuild()
    const engineering = await createChannel({
      guildId: guild.id,
      name: 'engineering',
    })
    const thread = await createChannel({
      archived: true,
      guildId: guild.id,
      isThread: 1,
      name: 'release-day',
    })

    await completeBackfillRun(
      (await startBackfillRun(engineering.id, minutesAgo(1))).id
    )
    await refuseBackfillRun((await startBackfillRun(engineering.id)).id)
    await refuseBackfillRun((await startBackfillRun(thread.id)).id)

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'nothingReadable',
      channels: { completed: 0, failed: 0, unavailable: 2 },
      failedChannelNames: [],
      ...backfillStatusCopy.nothingReadable,
    })
    expect(ingestion.backfill.unavailableChannelNames.sort()).toEqual([
      'engineering',
      'release-day',
    ])
  })

  it('reads as unavailable when all the bot could read is an archived thread', async () => {
    const guild = await createGuild()
    const hidden = await createChannel({ guildId: guild.id })
    const thread = await createChannel({
      archived: true,
      guildId: guild.id,
      isThread: 1,
    })

    await refuseBackfillRun((await startBackfillRun(hidden.id)).id)
    await completeBackfillRun((await startBackfillRun(thread.id)).id)

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'unavailable',
      channels: { completed: 1, unavailable: 1 },
      ...backfillStatusCopy.unavailable,
    })
  })

  it.each([
    {
      endRun: completeBackfillRun,
      ending: 'finished',
      failedChannelNames: [],
      status: 'completed',
    },
    {
      endRun: (backfillRunId: string) =>
        failBackfillRun(backfillRunId, 'Discord answered 500'),
      ending: 'failed',
      failedChannelNames: ['leadership'],
      status: 'failed',
    },
  ])(
    'stops reading a channel as unavailable once a later backfill $ending',
    async ({ endRun, failedChannelNames, status }) => {
      const guild = await createGuild()
      const channel = await createChannel({
        guildId: guild.id,
        name: 'leadership',
      })
      const refusedRun = await startBackfillRun(channel.id, minutesAgo(2))
      const laterRun = await startBackfillRun(channel.id, minutesAgo(1))

      await refuseBackfillRun(refusedRun.id)
      await endRun(laterRun.id)

      const { ingestion } = await fromSuccess(readIngestionStatus)(
        {},
        await ownerContext({ guildId: guild.id })
      )

      expect(ingestion.backfill).toMatchObject({
        status,
        channels: { [status]: 1, unavailable: 0 },
        failedChannelNames,
        unavailableChannelNames: [],
      })
    }
  )

  it('still speaks for the failed channel when another one is unavailable', async () => {
    const guild = await createGuild()
    const failing = await createChannel({
      guildId: guild.id,
      name: 'incident-room',
    })
    const hidden = await createChannel({
      guildId: guild.id,
      name: 'leadership',
    })
    const failedRun = await startBackfillRun(failing.id)
    const refusedRun = await startBackfillRun(hidden.id)

    await failBackfillRun(failedRun.id, 'Discord answered 500')
    await refuseBackfillRun(refusedRun.id)

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'failed',
      channels: { failed: 1, unavailable: 1 },
      failedChannelNames: ['incident-room'],
      unavailableChannelNames: ['leadership'],
      ...backfillStatusCopy.failed,
    })
  })

  it.each([
    {
      beside: 'whose finished backfill could not read some reactions',
      status: 'reactionsUnread' as const,
      visit: async (channelId: string) => {
        const run = await startBackfillRun(channelId)

        await leaveReactionsUnread(run.id, channelId)
        await completeBackfillRun(run.id)
      },
    },
    {
      beside: 'still being backfilled',
      status: 'running' as const,
      visit: async (channelId: string) => {
        await startBackfillRun(channelId)
      },
    },
    {
      beside: 'no backfill has visited',
      status: 'running' as const,
      visit: async () => {},
    },
    {
      beside: 'whose backfill stalled',
      status: 'stalled' as const,
      visit: async (channelId: string) => {
        await startBackfillRun(
          channelId,
          minutesAgo(backfillStallThresholdMinutes + 1)
        )
      },
    },
  ])(
    'speaks for a channel $beside before one that is unavailable',
    async ({ status, visit }) => {
      const guild = await createGuild()
      const channel = await createChannel({ guildId: guild.id })
      const hidden = await createChannel({ guildId: guild.id })

      await visit(channel.id)
      await refuseBackfillRun((await startBackfillRun(hidden.id)).id)

      const { ingestion } = await fromSuccess(readIngestionStatus)(
        {},
        await ownerContext({ guildId: guild.id })
      )

      expect(ingestion.backfill).toMatchObject({
        status,
        channels: { unavailable: 1 },
        ...backfillStatusCopy[status],
      })
    }
  )

  it('names a removed channel neither as unavailable nor as failed', async () => {
    const guild = await createGuild()
    const context = await ownerContext({ guildId: guild.id })
    const hidden = await createChannel({
      guildId: guild.id,
      name: 'leadership',
    })
    const failing = await createChannel({
      guildId: guild.id,
      name: 'incident-room',
    })
    const readBackfill = async () => {
      const { ingestion } = await fromSuccess(readIngestionStatus)({}, context)

      return ingestion.backfill
    }

    await refuseBackfillRun((await startBackfillRun(hidden.id)).id)
    await failBackfillRun(
      (await startBackfillRun(failing.id)).id,
      'Discord answered 500'
    )

    expect(await readBackfill()).toMatchObject({
      failedChannelNames: ['incident-room'],
      unavailableChannelNames: ['leadership'],
    })

    await db()
      .insertInto('channelRemovals')
      .values([
        { channelId: hidden.id, id: newId() },
        { channelId: failing.id, id: newId() },
      ])
      .execute()

    expect(await readBackfill()).toMatchObject({
      status: 'never',
      channels: { failed: 0, unavailable: 0 },
      failedChannelNames: [],
      unavailableChannelNames: [],
    })
  })

  it('never repeats what Discord said about a channel that is unavailable', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const run = await startBackfillRun(channel.id)
    const errorMessage = `discord-refused-${randomUUID()}`

    await refuseBackfillRun(run.id, errorMessage)

    const status = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(status.ingestion.backfill.channels.unavailable).toBe(1)
    expect(JSON.stringify(status)).not.toContain(errorMessage)
    expect(JSON.stringify(status)).not.toContain('errorMessage')
  })

  it('reads only the newest backfill run of each channel', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const abandoned = await startBackfillRun(channel.id, minutesAgo(120))
    const latest = await startBackfillRun(channel.id, minutesAgo(1))

    await db()
      .insertInto('backfillRunFailures')
      .values({
        id: newId(),
        backfillRunId: abandoned.id,
        errorMessage: 'Discord answered 500',
      })
      .execute()
    await db()
      .insertInto('backfillRunProgress')
      .values({
        id: newId(),
        backfillRunId: latest.id,
        fetchedMessageCount: 8,
        storedMessageCount: 8,
      })
      .execute()
    await db()
      .insertInto('backfillRunCompletions')
      .values({
        id: newId(),
        backfillRunId: latest.id,
        fetchedMessageCount: 8,
        storedMessageCount: 8,
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'completed',
      channels: { completed: 1, failed: 0, running: 0, stalled: 0 },
      fetchedMessageCount: 8,
      lastCheckedAt: null,
      lastRunStartedAt: latest.createdAt,
    })
  })

  it('reads a server whose channels were never backfilled as never', async () => {
    const guild = await createGuild()
    const otherGuild = await createGuild()
    const otherChannel = await createChannel({ guildId: otherGuild.id })
    const otherRun = await startBackfillRun(otherChannel.id)

    await db()
      .insertInto('backfillRunCompletions')
      .values({
        id: newId(),
        backfillRunId: otherRun.id,
        fetchedMessageCount: 40,
        storedMessageCount: 40,
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toEqual({
      status: 'never',
      channels: {
        completed: 0,
        failed: 0,
        reactionsUnread: 0,
        running: 0,
        stalled: 0,
        unavailable: 0,
      },
      failedChannelNames: [],
      neverRanChannelCount: 0,
      reactionsUnreadChannelNames: [],
      unavailableChannelNames: [],
      fetchedMessageCount: 0,
      storedMessageCount: 0,
      lastCheckedAt: null,
      lastRunStartedAt: null,
      ...backfillStatusCopy.never,
    })
  })

  it('judges a channel by the backfill run started last when two start at the same instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const sameInstant = new Date().toISOString()
    const startedFirst = await startBackfillRun(channel.id, sameInstant)
    const startedLast = await startBackfillRun(channel.id, sameInstant)

    await db()
      .insertInto('backfillRunFailures')
      .values({
        id: newId(),
        backfillRunId: startedFirst.id,
        errorMessage: 'Discord answered 500',
      })
      .execute()
    await db()
      .insertInto('backfillRunCompletions')
      .values({
        id: newId(),
        backfillRunId: startedLast.id,
        fetchedMessageCount: 0,
        storedMessageCount: 0,
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'completed',
      channels: { completed: 1, failed: 0 },
    })
  })

  it('names a channel by the detail revision recorded last when two share an instant', async () => {
    const guild = await createGuild()
    const channel = await createChannel({ guildId: guild.id })
    const sameInstant = '2099-03-01T00:00:00.000Z'
    const run = await startBackfillRun(channel.id)

    await db()
      .insertInto('channelDetailRevisions')
      .values([
        {
          id: newId(),
          channelId: channel.id,
          name: 'renamed first',
          isThread: 0,
          createdAt: sameInstant,
        },
        {
          id: newId(),
          channelId: channel.id,
          name: 'renamed last',
          isThread: 0,
          createdAt: sameInstant,
        },
      ])
      .execute()
    await db()
      .insertInto('backfillRunFailures')
      .values({
        id: newId(),
        backfillRunId: run.id,
        errorMessage: 'Discord answered 500',
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill.failedChannelNames).toEqual(['renamed last'])
  })

  it('reads the newest check Discord answered, whatever became of the checks after it', async () => {
    const guild = await createGuild()
    const context = await ownerContext({ guildId: guild.id })
    const refusal = 'raw vendor text about a refused listing'
    const readStatus = async () => {
      const { ingestion } = await fromSuccess(readIngestionStatus)({}, context)

      return ingestion
    }

    expect((await readStatus()).backfill.lastCheckedAt).toBeNull()

    const refused = await recordBackfillSweep('2099-05-03T00:00:00.000Z')

    await db()
      .insertInto('backfillSweepFailures')
      .values({
        backfillSweepId: refused.id,
        createdAt: '2099-05-03T00:00:01.000Z',
        errorMessage: refusal,
        id: newId(),
      })
      .execute()

    expect((await readStatus()).backfill.lastCheckedAt).toBeNull()

    for (const answeredAt of [
      '2099-05-02T00:00:00.000Z',
      '2099-05-01T00:00:00.000Z',
    ]) {
      const answered = await recordBackfillSweep(answeredAt)

      await db()
        .insertInto('backfillSweepCompletions')
        .values({
          backfillSweepId: answered.id,
          checkedChannelCount: 3,
          createdAt: answeredAt,
          id: newId(),
          queuedChannelCount: 0,
        })
        .execute()
    }

    const ingestion = await readStatus()

    expect(ingestion.backfill.lastCheckedAt).toBe('2099-05-02T00:00:00.000Z')
    expect(ingestion.backfill.lastRunStartedAt).toBeNull()
    expect(JSON.stringify(ingestion)).not.toContain(refusal)
  })

  it('says the bot can read nothing once Discord has answered a check and shown it no channel', async () => {
    const guild = await createGuild()
    const answered = await recordBackfillSweep('2099-05-04T00:00:00.000Z')

    await db()
      .insertInto('backfillSweepCompletions')
      .values({
        backfillSweepId: answered.id,
        checkedChannelCount: 0,
        id: newId(),
        queuedChannelCount: 0,
      })
      .execute()

    const { ingestion } = await fromSuccess(readIngestionStatus)(
      {},
      await ownerContext({ guildId: guild.id })
    )

    expect(ingestion.backfill).toMatchObject({
      status: 'nothingReadable',
      ...backfillStatusCopy.nothingReadable,
    })
  })
})
