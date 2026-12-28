import { backfillPageSize } from '~/business/ingestion.common'
import type { Clock } from './clock'
import { type SeededMember, feed } from './feed'
import { requireSeeded } from './prerequisites'

const minutesInAMonth = 30 * 24 * 60

async function aLongHistoryWaitsForItsNextRun({
  clock,
  members,
}: {
  clock: Clock
  members: Record<string, SeededMember>
}) {
  const omar = requireSeeded(members, 'omar', 'member')

  const research = await feed.observeChannel({
    category: 'Teams',
    name: 'research',
  })
  const firstRun = await feed.backfillChannel({
    channel: research,
    history: Array.from({ length: backfillPageSize + 1 }, (_, index) =>
      feed.draftHistory({
        author: omar,
        content: `Interview note ${index + 1}`,
        discordCreatedAt: clock.at(index - minutesInAMonth),
      })
    ),
    pageLimit: 1,
  })

  return { firstRun, research }
}

export { aLongHistoryWaitsForItsNextRun }
