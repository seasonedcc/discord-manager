import { feed } from './feed'

async function discordKeepsAChannelFromTheBot() {
  const leadership = await feed.observeChannel({
    category: 'Company',
    name: 'leadership',
    position: 2,
    topic: 'Where the leads settle things between themselves',
  })
  const refused = await feed.backfillChannel({
    channel: leadership,
    history: [],
    refusedByDiscord: true,
  })

  return { leadership, refused }
}

export { discordKeepsAChannelFromTheBot }
