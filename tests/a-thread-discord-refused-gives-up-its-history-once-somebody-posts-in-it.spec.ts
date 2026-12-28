import assert from 'node:assert/strict'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'

type Digest = {
  messages: { content: string; discordMessageId: string }[]
}

test('a thread Discord refused gives up its history once somebody posts in it', async () => {
  const { clock, refusedThread } = fixtures()
  const {
    archivedAgain,
    leftAlone,
    refused,
    saidOnTheWayBack,
    saidWhileTheBotCouldNotRead,
    vendorThread,
  } = refusedThread
  const session = await openMcpSession()

  assert.deepEqual(
    refused.runs.map(({ outcome }) => outcome),
    ['refused']
  )
  assert.ok(!leftAlone.sweptChannelIds.includes(vendorThread.id))
  assert.ok(archivedAgain.sweptChannelIds.includes(vendorThread.id))

  const digest = await session.call<Digest>('messages_catch_up', {
    channelId: vendorThread.id,
    since: clock.anchor,
  })
  const caughtUp = digest.messages.map(({ content }) => content)

  for (const { content } of [saidWhileTheBotCouldNotRead, saidOnTheWayBack]) {
    assert.equal(caughtUp.filter((said) => said === content).length, 1)
  }
})
