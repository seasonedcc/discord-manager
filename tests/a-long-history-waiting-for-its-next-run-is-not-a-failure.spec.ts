import assert from 'node:assert/strict'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'

type IngestionStatus = {
  ingestion: {
    backfill: {
      channels: { failed: number; running: number }
      failedChannelNames: string[]
      nextAction: string
      status: string
    }
  }
}

test('a long history waiting for its next run is not a failure', async () => {
  const { longHistory } = fixtures()
  const session = await openMcpSession()

  const { ingestion } = await session.call<IngestionStatus>('ingestion_status')
  const { channels, failedChannelNames, nextAction, status } =
    ingestion.backfill

  assert.equal(longHistory.firstRun.outcome, 'stopped_at_the_page_limit')
  assert.equal(channels.running, 1)
  assert.equal(channels.failed, 0)
  assert.deepEqual(failedChannelNames, [])
  assert.equal(status, 'running')
  assert.equal(
    nextAction,
    'Read this status again in a few minutes to watch the counts move.'
  )
})
