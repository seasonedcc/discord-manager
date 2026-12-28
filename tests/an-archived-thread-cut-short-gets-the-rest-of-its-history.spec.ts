import assert from 'node:assert/strict'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'

type Digest = {
  messages: { content: string; discordMessageId: string }[]
}

test('an archived thread cut short gets the rest of its history', async () => {
  const { clock, cutShort } = fixtures()
  const { finished, firstPart, lastMessage, quietReconnect, retroThread } =
    cutShort
  const session = await openMcpSession()

  const digest = await session.call<Digest>('messages_catch_up', {
    channelId: retroThread.id,
    since: clock.anchor,
  })

  assert.equal(firstPart.runs[0].outcome, 'stopped_at_the_page_limit')
  assert.deepEqual(
    digest.messages.map(({ content, discordMessageId }) => ({
      content,
      discordMessageId,
    })),
    [
      {
        content: lastMessage.content,
        discordMessageId: lastMessage.discordMessageId,
      },
    ]
  )
  assert.ok(finished.sweptChannelIds.includes(retroThread.id))
  assert.ok(!quietReconnect.sweptChannelIds.includes(retroThread.id))
})
