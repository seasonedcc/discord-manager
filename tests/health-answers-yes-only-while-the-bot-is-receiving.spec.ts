import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import * as path from 'node:path'
import { serverEnvironment, startHttpServer } from './mcp-client'
import { feed } from './seed/feed'
import { test } from './spec'
import { buildFreshStore, buildStoreOfABotStillRetrying } from './store'

const storesFolder = path.dirname(serverEnvironment.DATABASE_PATH)

async function readHealth(databasePath: string) {
  const { origin } = await startHttpServer({ DATABASE_PATH: databasePath })
  const response = await fetch(`${origin}/health`)

  return { body: await response.json(), status: response.status }
}

test('health answers yes only while the bot is receiving', async () => {
  const neverConnectedStore = path.join(storesFolder, 'e2e-never-connected.db')
  const longOutageStore = path.join(storesFolder, 'e2e-long-outage-health.db')
  const missingStore = path.join(storesFolder, `e2e-missing-${randomUUID()}.db`)

  await feed.connectGateway()
  await feed.sweepChannels({ lastMessageIds: [] })
  buildFreshStore(neverConnectedStore)
  buildStoreOfABotStillRetrying(longOutageStore, {
    minutesSinceItWasOnDiscord: 6,
  })

  assert.deepEqual(await readHealth(serverEnvironment.DATABASE_PATH), {
    body: { status: 'ok' },
    status: 200,
  })
  assert.deepEqual(await readHealth(neverConnectedStore), {
    body: { status: 'unavailable' },
    status: 503,
  })
  assert.deepEqual(await readHealth(longOutageStore), {
    body: { status: 'unavailable' },
    status: 503,
  })
  assert.deepEqual(await readHealth(missingStore), {
    body: { status: 'unavailable' },
    status: 503,
  })
  assert.equal(existsSync(missingStore), false)
})
