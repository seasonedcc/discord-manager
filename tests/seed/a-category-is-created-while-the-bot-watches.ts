import { feed } from './feed'

async function aCategoryIsCreatedWhileTheBotWatches() {
  const planning = feed.scriptChannel({
    holdsMessages: false,
    name: 'Planning',
  })
  const roadmap = feed.scriptChannel({
    category: planning,
    holdsMessages: true,
    name: 'roadmap',
  })

  await feed.createInDiscord(planning)
  await feed.createInDiscord(roadmap)

  const storedByAnEarlierVersion = await feed.observeChannel({
    name: 'Projects',
  })

  await feed.comeBackOnlineKnowing([
    roadmap,
    feed.scriptChannel({
      discordChannelId: storedByAnEarlierVersion.discordChannelId,
      holdsMessages: false,
      name: storedByAnEarlierVersion.name,
    }),
  ])

  return { planning, roadmap, storedByAnEarlierVersion }
}

export { aCategoryIsCreatedWhileTheBotWatches }
