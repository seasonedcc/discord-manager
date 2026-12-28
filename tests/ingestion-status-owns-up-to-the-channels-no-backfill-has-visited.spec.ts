import assert from 'node:assert/strict'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'

type ChannelList = {
  channels: { channelId: string }[]
}

type IngestionStatus = {
  ingestion: {
    backfill: {
      channels: {
        completed: number
        failed: number
        reactionsUnread: number
        running: number
        stalled: number
        unavailable: number
      }
      failedChannelNames: string[]
      fetchedMessageCount: number
      lastCheckedAt: string | null
      lastRunStartedAt: string | null
      neverRanChannelCount: number
      nextAction: string
      reactionsUnreadChannelNames: string[]
      status: string
      storedMessageCount: number
      summary: string
      unavailableChannelNames: string[]
    }
    gateway: {
      activity: string
      lastAliveAt: string | null
      lastConnectedAt: string | null
      lastDisconnectedAt: string | null
      nextAction: string
      summary: string
    }
    observedAt: string
  }
}

test('ingestion status owns up to the channels no backfill has visited', async () => {
  const {
    archiving,
    backfill,
    clock,
    cutShort,
    keptFromTheBot,
    lateHistory,
    liveAheadOfTheSweep,
    longHistory,
    refusedThread,
    shortDrop,
  } = fixtures()
  const [finalSweep] = archiving.finalSweep.runs
  const [lastPart] = cutShort.finished.runs
  const [catchUp] = liveAheadOfTheSweep.sweep.runs
  const [recovery] = shortDrop.reconnect.runs
  const [comeback] = refusedThread.archivedAgain.runs
  const session = await openMcpSession()

  const { ingestion } = await session.call<IngestionStatus>('ingestion_status')

  assert.ok(ingestion.observedAt >= clock.anchor)

  assert.equal(ingestion.gateway.activity, 'receiving')
  assert.ok(ingestion.gateway.lastConnectedAt !== null)
  assert.ok(ingestion.gateway.lastDisconnectedAt !== null)
  assert.ok(ingestion.gateway.lastDisconnectedAt >= clock.anchor)
  assert.ok(ingestion.gateway.lastDisconnectedAt < shortDrop.lostBefore)
  assert.ok(
    ingestion.gateway.lastDisconnectedAt <= ingestion.gateway.lastConnectedAt
  )
  assert.equal(ingestion.gateway.lastAliveAt, ingestion.gateway.lastConnectedAt)
  assert.equal(
    ingestion.gateway.summary,
    'The bot was connected and recording as of moments ago.'
  )
  assert.equal(
    ingestion.gateway.nextAction,
    'Nothing to fix — catch up on messages whenever you like.'
  )

  assert.equal(ingestion.backfill.status, 'running')
  assert.deepEqual(ingestion.backfill.channels, {
    completed: 5,
    failed: 0,
    reactionsUnread: 2,
    running: 1,
    stalled: 0,
    unavailable: 1,
  })
  const { channels } = await session.call<ChannelList>('channels_list')
  const visited = Object.values(ingestion.backfill.channels).reduce(
    (total, count) => total + count,
    0
  )

  assert.equal(
    ingestion.backfill.neverRanChannelCount,
    channels.length - visited
  )
  assert.ok(ingestion.backfill.neverRanChannelCount >= 3)
  assert.deepEqual(ingestion.backfill.failedChannelNames, [])
  assert.deepEqual([...ingestion.backfill.reactionsUnreadChannelNames].sort(), [
    backfill.reactionsUnread.channel.name,
    cutShort.retroThread.name,
  ])
  assert.deepEqual(ingestion.backfill.unavailableChannelNames, [
    keptFromTheBot.leadership.name,
  ])
  assert.equal(
    ingestion.backfill.fetchedMessageCount,
    backfill.fetchedMessageCount +
      finalSweep.fetchedMessageCount +
      lastPart.fetchedMessageCount +
      catchUp.fetchedMessageCount +
      longHistory.firstRun.fetchedMessageCount +
      recovery.fetchedMessageCount +
      comeback.fetchedMessageCount +
      lateHistory.granted.fetchedMessageCount
  )
  assert.equal(
    ingestion.backfill.storedMessageCount,
    backfill.storedMessageCount +
      finalSweep.storedMessageCount +
      lastPart.storedMessageCount +
      catchUp.storedMessageCount +
      longHistory.firstRun.storedMessageCount +
      recovery.storedMessageCount +
      comeback.storedMessageCount +
      lateHistory.granted.storedMessageCount
  )
  assert.ok(ingestion.backfill.lastCheckedAt !== null)
  assert.ok(ingestion.backfill.lastRunStartedAt !== null)
  assert.equal(
    ingestion.backfill.summary,
    'Backfills are still working through the history.'
  )
  assert.equal(
    ingestion.backfill.nextAction,
    'Read this status again in a few minutes to watch the counts move.'
  )
})
