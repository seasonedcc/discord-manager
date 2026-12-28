import { fromSuccess } from 'composable-functions'
import { ownerContext } from '~/business/auth.server'
import { newId } from '~/framework/db.server'
import { configuredGuild, createChannel } from '~/test/fixtures'
import { db, describe, expect, it } from '~/test/prelude'
import { atADistinctInstant } from '~/test/store-clock'
import { ChannelHistoryRefusedError } from './ingestion.common'
import {
  listChannelsMissingHistory,
  recordChannelArchiving,
  recordChannelRemoval,
  recordChannelUnarchiving,
  recordHiddenChannels,
  runChannelBackfill,
} from './ingestion.server'

type Channel = Awaited<ReturnType<typeof createChannel>>

async function createOwnChannel() {
  return await createChannel({ guildId: (await configuredGuild()).id })
}

async function backfill(channel: Channel, failure?: Error) {
  await atADistinctInstant(() =>
    runChannelBackfill(
      {
        channelId: channel.id,
        fetchChannelHistory: async () => {
          if (failure) throw failure

          return []
        },
      },
      ownerContext()
    )
  )
}

async function act(
  record: typeof recordChannelArchiving | typeof recordChannelRemoval,
  { discordChannelId }: Channel
) {
  await atADistinctInstant(() =>
    fromSuccess(record)({ discordChannelId }, ownerContext())
  )
}

async function hide(...channels: Channel[]) {
  return await fromSuccess(recordHiddenChannels)(
    { discordChannelIds: channels.map((channel) => channel.discordChannelId) },
    ownerContext()
  )
}

async function missingHistoryAmong(...channels: Channel[]) {
  const missing = await fromSuccess(listChannelsMissingHistory)(
    { discordChannelIds: channels.map((channel) => channel.discordChannelId) },
    ownerContext()
  )

  return missing.map(({ id }) => id).sort()
}

function idsOf(...channels: Channel[]) {
  return channels.map(({ id }) => id).sort()
}

async function runsOf(channel: Channel) {
  return await db()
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

const hidden = {
  errorMessage: 'Discord hid the channel from the bot',
  refusalId: expect.any(String),
}

describe('recordHiddenChannels', () => {
  it('records one refused run for each known channel, and none again while it stays the newest', async () => {
    const quiet = await createOwnChannel()
    const read = await createOwnChannel()
    const refused = await createOwnChannel()

    await backfill(read)
    await backfill(refused, new ChannelHistoryRefusedError('Missing Access'))

    expect((await hide(quiet, read, refused)).channelIds.sort()).toEqual(
      idsOf(quiet, read)
    )
    expect(await hide(quiet, read, refused)).toEqual({ channelIds: [] })
    expect(await runsOf(quiet)).toEqual([hidden])
    expect(await runsOf(read)).toEqual([
      { errorMessage: null, refusalId: null },
      hidden,
    ])
    expect(await runsOf(refused)).toEqual([
      { errorMessage: 'Missing Access', refusalId: expect.any(String) },
    ])

    await backfill(read)

    expect(await hide(read)).toEqual({ channelIds: [read.id] })
  })

  it('records nothing about a channel that is unknown, removed or in another server', async () => {
    const removed = await createOwnChannel()
    const elsewhere = await createChannel()

    await act(recordChannelRemoval, removed)

    expect(await hide(removed, elsewhere)).toEqual({ channelIds: [] })
    expect(
      await fromSuccess(recordHiddenChannels)(
        { discordChannelIds: ['100000000000000001'] },
        ownerContext()
      )
    ).toEqual({ channelIds: [] })
    expect(await runsOf(removed)).toEqual([])
    expect(await runsOf(elsewhere)).toEqual([])
  })
})

describe('listChannelsMissingHistory', () => {
  it('names the channels whose newest backfill did not complete, and those never backfilled', async () => {
    const neverRan = await createOwnChannel()
    const unfinished = await createOwnChannel()
    const failed = await createOwnChannel()
    const lost = await createOwnChannel()
    const read = await createOwnChannel()
    const readAgain = await createOwnChannel()

    await db()
      .insertInto('backfillRuns')
      .values({ channelId: unfinished.id, id: newId() })
      .execute()
    await backfill(failed, new Error('Discord answered 500'))
    await backfill(lost)
    await atADistinctInstant(() => hide(lost))
    await backfill(read)
    await atADistinctInstant(() => hide(readAgain))
    await backfill(readAgain)

    expect(
      await missingHistoryAmong(
        neverRan,
        unfinished,
        failed,
        lost,
        read,
        readAgain
      )
    ).toEqual(idsOf(neverRan, unfinished, failed, lost))
    expect(await missingHistoryAmong(read)).toEqual([])
  })

  it('names a thread that came back since its newest backfill, and not one that came back before it', async () => {
    const revived = await createOwnChannel()
    const readSince = await createOwnChannel()

    for (const thread of [revived, readSince]) {
      await backfill(thread)
      await act(recordChannelArchiving, thread)
      await act(recordChannelUnarchiving, thread)
    }
    await backfill(readSince)

    expect(await missingHistoryAmong(revived, readSince)).toEqual(
      idsOf(revived)
    )
  })

  it('leaves out a channel that is removed or in another server', async () => {
    const removed = await createOwnChannel()
    const elsewhere = await createChannel()

    await act(recordChannelRemoval, removed)

    expect(await missingHistoryAmong(removed, elsewhere)).toEqual([])
  })
})
