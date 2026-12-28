import assert from 'node:assert/strict'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'

type Digest = {
  messages: { content: string }[]
}

test('a message missed before a live one arrives with the sweep', async () => {
  const { clock, liveAheadOfTheSweep } = fixtures()
  const session = await openMcpSession()

  const digest = await session.call<Digest>('messages_catch_up', {
    channelId: liveAheadOfTheSweep.billing.id,
    since: clock.anchor,
  })

  assert.deepEqual(
    digest.messages.map(({ content }) => content),
    [
      'The March invoices are out.',
      liveAheadOfTheSweep.missed.content,
      'Corrected copies are on their way.',
    ]
  )
})
