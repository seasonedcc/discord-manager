import type {
  ObservedAttachment,
  ObservedEmbed,
  ObservedEmoji,
  ObservedReplyReference,
} from './messages.common'

type BackfilledMessage = {
  attachments: ObservedAttachment[]
  author: {
    discordUserId: string
    displayName: string
    username: string
  }
  content: string
  discordCreatedAt: string
  discordMessageId: string
  embeds: ObservedEmbed[]
  mentionedDiscordUserIds: string[]
  reactions?: { emoji: ObservedEmoji; reactorDiscordUserIds: string[] }[]
  repliedTo?: ObservedReplyReference
}

type FetchChannelHistory = (request: {
  afterDiscordMessageId: string
  discordChannelId: string
  limit: number
}) => Promise<BackfilledMessage[]>

type ChannelLastMessageId = {
  discordChannelId: string
  lastDiscordMessageId: string | null
}

type FetchLastMessageIds = () => Promise<ChannelLastMessageId[]>

type IsChannelGone = (discordChannelId: string) => Promise<boolean>

type GatewayActivity = 'never' | 'quiet' | 'receiving'

type IngestionSkipReason =
  | 'channel_is_already_archived'
  | 'channel_is_already_removed'
  | 'channel_is_not_archived'
  | 'channel_is_not_known_to_be_gone'
  | 'channel_not_ingested'
  | 'emoji_is_not_the_bookmark_reaction'
  | 'message_not_ingested'
  | 'owner_is_not_reacting_with_the_bookmark_emoji'
  | 'reactor_is_not_the_owner'

class ChannelHistoryRefusedError extends Error {}

const bookmarkReactionEmoji = '🔖'

const backfillPageSize = 100

const backfillPageLimit = 200

// A backfill that has said nothing for fifteen minutes has outlived every
// scheduler retry, so nothing is still working on it.
const backfillStallThresholdMinutes = 15

const gatewayHeartbeatIntervalMinutes = 1

const pageLimitReachedMessage =
  'Stopped at the page limit before reaching the newest messages'

// A dropped shard reconnects well inside five minutes, and the daemon writes a
// heartbeat every minute, so five minutes of silence means nothing is bringing
// the link back on its own — or the daemon itself is gone.
const gatewaySilenceThresholdMinutes = 5

function gatewaySilenceStartedAt(observedAt: string) {
  return new Date(
    Date.parse(observedAt) - gatewaySilenceThresholdMinutes * 60_000
  ).toISOString()
}

function deriveGatewayActivity({
  lastAliveAt,
  lastDisconnectedAt,
  observedAt,
}: {
  lastAliveAt: string | null
  lastDisconnectedAt: string | null
  observedAt: string
}): GatewayActivity {
  if (!lastAliveAt) return 'never'

  const silenceStartedAt = gatewaySilenceStartedAt(observedAt)
  const newestSignal =
    lastDisconnectedAt && lastDisconnectedAt > lastAliveAt
      ? lastDisconnectedAt
      : lastAliveAt

  return newestSignal < silenceStartedAt ? 'quiet' : 'receiving'
}

function skipped(reason: IngestionSkipReason) {
  return { outcome: 'skipped' as const, reason }
}

export {
  ChannelHistoryRefusedError,
  backfillPageLimit,
  backfillPageSize,
  backfillStallThresholdMinutes,
  bookmarkReactionEmoji,
  deriveGatewayActivity,
  gatewayHeartbeatIntervalMinutes,
  gatewaySilenceThresholdMinutes,
  pageLimitReachedMessage,
  skipped,
}
export type {
  BackfilledMessage,
  ChannelLastMessageId,
  FetchChannelHistory,
  FetchLastMessageIds,
  GatewayActivity,
  IngestionSkipReason,
  IsChannelGone,
}
