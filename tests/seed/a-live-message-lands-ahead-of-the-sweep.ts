import type { Clock } from './clock'
import { type SeededMember, feed } from './feed'
import { requireSeeded } from './prerequisites'

async function aLiveMessageLandsAheadOfTheSweep({
  clock,
  members,
}: {
  clock: Clock
  members: Record<string, SeededMember>
}) {
  const maya = requireSeeded(members, 'maya', 'member')

  const billing = await feed.observeChannel({
    category: 'Teams',
    name: 'billing',
  })

  await feed.postMessage({
    author: maya,
    channel: billing,
    content: 'The March invoices are out.',
    discordCreatedAt: clock.at(19),
  })
  await feed.backfillChannel({ channel: billing, history: [] })

  await feed.disconnectGateway()

  const missed = feed.draftHistory({
    author: maya,
    content: 'Two of them carry the wrong tax rate, please hold them.',
    discordCreatedAt: clock.at(20),
  })

  await feed.connectGateway()

  const live = await feed.postMessage({
    author: maya,
    channel: billing,
    content: 'Corrected copies are on their way.',
    discordCreatedAt: clock.at(21),
  })
  const sweep = await feed.sweepChannels({
    lastMessageIds: [
      {
        discordChannelId: billing.discordChannelId,
        lastDiscordMessageId: live.discordMessageId,
      },
    ],
    walkingTheHistoryOf: [{ channel: billing, history: [missed] }],
  })

  return { billing, live, missed, sweep }
}

export { aLiveMessageLandsAheadOfTheSweep }
