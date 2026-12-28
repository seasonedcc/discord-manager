import assert from 'node:assert/strict'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'

type IngestionStatus = {
  ingestion: {
    backfill: {
      lastCheckedAt: string | null
      lastRunStartedAt: string | null
    }
    gateway: { lastConnectedAt: string | null }
  }
}

test('a reconnect that missed nothing is a check and not a backfill', async () => {
  const { shortDrop } = fixtures()
  const session = await openMcpSession()

  const { ingestion } = await session.call<IngestionStatus>('ingestion_status')
  const { lastCheckedAt, lastRunStartedAt } = ingestion.backfill
  const { lastConnectedAt } = ingestion.gateway

  assert.ok(lastCheckedAt !== null)
  assert.ok(lastRunStartedAt !== null)
  assert.ok(lastConnectedAt !== null)
  assert.ok(lastCheckedAt > lastConnectedAt)
  assert.ok(lastConnectedAt > lastRunStartedAt)

  assert.ok(shortDrop.reconnect.sweptChannelIds.includes(shortDrop.support.id))
  assert.equal(
    shortDrop.quietReconnect.sweptChannelIds.filter(
      (channelId) => channelId === shortDrop.support.id
    ).length,
    0
  )
})
