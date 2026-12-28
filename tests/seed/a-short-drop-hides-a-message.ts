import type { Clock } from './clock'
import { type SeededChannel, type SeededMember, feed } from './feed'
import { requireSeeded } from './prerequisites'

async function aShortDropHidesAMessage({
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

  const support = await feed.observeChannel({
    category: 'Teams',
    name: 'support',
  })

  await feed.postMessage({
    author: omar,
    channel: support,
    content: 'A customer cannot reset their password.',
    discordCreatedAt: clock.at(22),
  })
  await feed.backfillChannel({ channel: support, history: [] })

  await feed.disconnectGateway({ failedAttempts: 3 })

  const saidDuringTheDrop = feed.draftHistory({
    author: omar,
    content: 'They got back in, the reset link had expired.',
    discordCreatedAt: clock.at(23),
  })
  const reconnection = {
    activeThreadDiscordChannelIds: [releaseThread.discordChannelId],
    lastMessageIds: [
      {
        discordChannelId: support.discordChannelId,
        lastDiscordMessageId: saidDuringTheDrop.discordMessageId,
      },
    ],
    walkingTheHistoryOf: [{ channel: support, history: [saidDuringTheDrop] }],
  }
  const reconnect = await feed.reconnectGateway(reconnection)

  const { lostBefore } = await feed.disconnectGateway({ failedAttempts: 3 })

  const quietReconnect = await feed.reconnectGateway(reconnection)

  return { lostBefore, quietReconnect, reconnect, saidDuringTheDrop, support }
}

export { aShortDropHidesAMessage }
