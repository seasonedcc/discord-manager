import assert from 'node:assert/strict'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'

type Digest = {
  messages: { content: string; discordMessageId: string }[]
}

test('a message missed during a short drop arrives after the reconnect', async () => {
  const { clock, shortDrop } = fixtures()
  const session = await openMcpSession()

  const digest = await session.call<Digest>('messages_catch_up', {
    channelId: shortDrop.support.id,
    since: clock.anchor,
  })
  const recovered = digest.messages.filter(
    ({ discordMessageId }) =>
      discordMessageId === shortDrop.saidDuringTheDrop.discordMessageId
  )

  assert.equal(digest.messages.length, 2)
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].content, shortDrop.saidDuringTheDrop.content)
})
