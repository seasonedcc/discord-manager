import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout } from 'node:timers/promises'
import { openHttpMcpSession, openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'
import { keepEveryoneElseFromWriting } from './store'

type Send = {
  send: { discordMessageId: string; requestId: string; status: string }
}

const longerThanALauncherWouldWait = 1_000

test('a send is remembered even when a busy server is told to stop', async () => {
  const { channels } = fixtures()
  const { call, discord, server } = await openHttpMcpSession()

  const storeHeld = new Promise<() => void>((resolve) => {
    discord.beforeAnsweringSends(async () =>
      resolve(keepEveryoneElseFromWriting())
    )
  })

  async function stopWhileBusy() {
    const letOthersWrite = await storeHeld

    await server.stopsAnswering()

    const stopped = server.stop()

    await setTimeout(longerThanALauncherWouldWait)
    letOthersWrite()
    await stopped
  }

  const [{ send }] = await Promise.all([
    call<Send>('messages_send', {
      channelId: channels.engineering.id,
      content: `Shipping while the store is busy — ${randomUUID()}`,
    }),
    stopWhileBusy(),
  ])

  assert.equal(send.status, 'delivered')
  assert.deepEqual(
    discord.sends.map(({ discordMessageId }) => discordMessageId),
    [send.discordMessageId]
  )

  const local = await openMcpSession()
  const remembered = await local.call<Send>('messages_send_status', {
    requestId: send.requestId,
  })

  assert.equal(remembered.send.status, 'delivered')
  assert.equal(remembered.send.discordMessageId, send.discordMessageId)
})
