import assert from 'node:assert/strict'
import { openMcpSession } from './mcp-client'
import { fixtures } from './seed'
import { test } from './spec'

type ChannelList = {
  channels: { category?: string; discordChannelId: string }[]
}

test('a category never joins the channel list', async () => {
  const { planning, roadmap, storedByAnEarlierVersion } = fixtures().category
  const session = await openMcpSession()
  const { channels } = await session.call<ChannelList>('channels_list')
  const listed = (id: string) =>
    channels.filter(({ discordChannelId }) => discordChannelId === id)

  assert.equal(listed(planning.id).length, 0)
  assert.equal(listed(storedByAnEarlierVersion.discordChannelId).length, 0)
  assert.deepEqual(
    listed(roadmap.id).map(({ category }) => category),
    [planning.name]
  )
})
