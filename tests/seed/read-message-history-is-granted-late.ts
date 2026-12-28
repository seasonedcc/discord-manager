import type { Clock } from './clock'
import { type SeededMember, feed } from './feed'
import { requireSeeded } from './prerequisites'

async function readMessageHistoryIsGrantedLate({
  clock,
  members,
}: {
  clock: Clock
  members: Record<string, SeededMember>
}) {
  const omar = requireSeeded(members, 'omar', 'member')
  const priya = requireSeeded(members, 'priya', 'member')

  const hiring = await feed.observeChannel({
    category: 'Teams',
    name: 'hiring',
    position: 4,
  })
  const history = [
    feed.draftHistory({
      author: priya,
      content: 'Two candidates made it to the last round.',
      discordCreatedAt: clock.at(27),
    }),
  ]
  const live = await feed.postMessage({
    author: omar,
    channel: hiring,
    content: 'The second one accepted.',
    discordCreatedAt: clock.at(28),
  })
  const refused = await feed.backfillChannel({
    channel: hiring,
    history,
    withoutReadMessageHistory: true,
  })
  const granted = await feed.backfillChannel({ channel: hiring, history })

  return { granted, hiring, live, refused }
}

export { readMessageHistoryIsGrantedLate }
