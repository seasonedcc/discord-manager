import { backfillPageSize } from '~/business/ingestion.common'
import type { Clock } from './clock'
import { type SeededChannel, type SeededMember, feed } from './feed'
import { requireSeeded } from './prerequisites'

const minutesInAMonth = 30 * 24 * 60

async function anArchivedThreadIsCutShort({
  channels,
  clock,
  members,
}: {
  channels: Record<string, SeededChannel>
  clock: Clock
  members: Record<string, SeededMember>
}) {
  const releaseThread = requireSeeded(channels, 'releaseThread', 'channel')
  const omar = requireSeeded(members, 'omar', 'member')

  const retroThread = await feed.observeChannel({
    category: 'Teams',
    isThread: true,
    name: 'spring-retro',
  })
  const history = [
    ...Array.from({ length: backfillPageSize }, (_, index) =>
      feed.draftHistory({
        author: omar,
        content: `Retro note ${index + 1}`,
        discordCreatedAt: clock.at(index - minutesInAMonth),
        reactorsDiscordRefusedToList: index === 0,
      })
    ),
    feed.draftHistory({
      author: omar,
      content: 'Closing the retro, the actions are on the board.',
      discordCreatedAt: clock.at(22),
    }),
  ]
  const reconnect = {
    activeThreadDiscordChannelIds: [releaseThread.discordChannelId],
    lastMessageIds: [
      {
        discordChannelId: releaseThread.discordChannelId,
        lastDiscordMessageId: null,
      },
    ],
  }

  await feed.disconnectGateway()

  const firstPart = await feed.reconnectGateway({
    ...reconnect,
    walkingTheHistoryOf: [{ channel: retroThread, history, pageLimit: 1 }],
  })
  const finished = await feed.reconnectGateway({
    ...reconnect,
    walkingTheHistoryOf: [{ channel: retroThread, history }],
  })
  const quietReconnect = await feed.reconnectGateway(reconnect)

  return {
    firstPart,
    finished,
    lastMessage: history[history.length - 1],
    quietReconnect,
    retroThread,
  }
}

export { anArchivedThreadIsCutShort }
