import type { Clock } from './clock'
import { type SeededChannel, type SeededMember, feed } from './feed'
import { requireSeeded } from './prerequisites'

async function aRefusedThreadComesBack({
  channels,
  clock,
  members,
}: {
  channels: Record<string, SeededChannel>
  clock: Clock
  members: Record<string, SeededMember>
}) {
  const releaseThread = requireSeeded(channels, 'releaseThread', 'channel')
  const priya = requireSeeded(members, 'priya', 'member')

  const vendorThread = await feed.observeChannel({
    category: 'Teams',
    isThread: true,
    name: 'vendor-contract',
  })

  await feed.postMessage({
    author: priya,
    channel: vendorThread,
    content: 'Waiting on their legal team.',
    discordCreatedAt: clock.at(23),
  })

  await feed.disconnectGateway()

  const saidWhileTheBotCouldNotRead = feed.draftHistory({
    author: priya,
    content: 'They signed. The contract is in the shared folder.',
    discordCreatedAt: clock.at(24),
  })
  const saidOnTheWayBack = feed.draftHistory({
    author: priya,
    content: 'Reopening this for the renewal.',
    discordCreatedAt: clock.at(25),
  })
  const lastMessageIds = [
    {
      discordChannelId: releaseThread.discordChannelId,
      lastDiscordMessageId: null,
    },
  ]
  const archivedAndRefused = {
    activeThreadDiscordChannelIds: [releaseThread.discordChannelId],
    lastMessageIds,
    walkingTheHistoryOf: [
      {
        channel: vendorThread,
        history: [saidWhileTheBotCouldNotRead],
        refusedByDiscord: true,
      },
    ],
  }

  const refused = await feed.reconnectGateway(archivedAndRefused)
  const leftAlone = await feed.reconnectGateway(archivedAndRefused)
  const revived = await feed.reconnectGateway({
    activeThreadDiscordChannelIds: [
      releaseThread.discordChannelId,
      vendorThread.discordChannelId,
    ],
    lastMessageIds: [
      ...lastMessageIds,
      {
        discordChannelId: vendorThread.discordChannelId,
        lastDiscordMessageId: saidOnTheWayBack.discordMessageId,
      },
    ],
    walkingTheHistoryOf: [
      {
        channel: vendorThread,
        history: [saidWhileTheBotCouldNotRead, saidOnTheWayBack],
      },
    ],
  })

  return {
    leftAlone,
    missed: [saidWhileTheBotCouldNotRead, saidOnTheWayBack],
    refused,
    revived,
    vendorThread,
  }
}

export { aRefusedThreadComesBack }
