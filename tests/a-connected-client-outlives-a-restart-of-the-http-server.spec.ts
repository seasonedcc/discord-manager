import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openHttpMcpSession, startHttpServer } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'

type Send = {
  send: { discordMessageId: string; requestId: string; status: string }
}

test('a connected client outlives a restart of the HTTP server', async () => {
  const { channels } = fixtures()
  const session = await openHttpMcpSession()
  const { discord, server } = session

  let stopping: Promise<void> | undefined

  discord.beforeAnsweringSends(async () => {
    stopping = server.stop()

    await server.stopsAccepting()
  })

  const content = `Deploying now, back in a minute — ${randomUUID()}`
  const { send } = await session.call<Send>('messages_send', {
    channelId: channels.engineering.id,
    content,
  })

  assert.ok(stopping, 'the send reached Discord without stopping the server')
  await stopping

  assert.equal(send.status, 'delivered')
  assert.deepEqual(
    discord.sends.map((sent) => sent.content),
    [content]
  )

  await assert.rejects(session.call('channels_list'))

  await startHttpServer({
    DISCORD_API_BASE_URL: discord.baseUrl,
    MCP_HTTP_PORT: server.port,
  })

  const remembered = await session.call<Send>('messages_send_status', {
    requestId: send.requestId,
  })

  assert.equal(remembered.send.status, 'delivered')
  assert.equal(remembered.send.discordMessageId, send.discordMessageId)
})
