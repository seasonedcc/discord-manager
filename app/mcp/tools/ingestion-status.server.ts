import { readIngestionStatusSchema } from '~/business/ingestion-status.common'
import { readIngestionStatus } from '~/business/ingestion-status.server'
import type { McpTool } from '~/mcp/tool'

const ingestionStatusTools: McpTool[] = [
  {
    name: 'ingestion_status',
    description:
      'Check whether the bot is still receiving events from Discord and how far its channel history backfills have got. When the gateway reads quiet, lastAliveAt is when the bot was last seen on Discord. lastDisconnectedAt is when it last lost its connection or first failed to make one; killing the daemon does not move it. Every time the bot connects or reconnects, it asks Discord for the last message in every channel and backfills only the channels that may be missing something: lastCheckedAt is the last time Discord answered, and lastRunStartedAt is the last time a channel needed a backfill or was hidden from the bot. A channel under unavailableChannelNames is one whose history Discord did not let the bot read: mention it once and do not keep warning about it, unless the owner expected the bot to read it. A channel the bot was never allowed to see is not named or counted here, because Discord does not tell the bot what it is. Two things do need attention: a backfill status of nothingReadable, which means Discord did not let the bot read the history of a single channel or thread, and any channel under failedChannelNames, whose backfill stopped on an error.',
    inputSchema: readIngestionStatusSchema,
    readOnly: true,
    wraps: ['ingestion-status.readIngestionStatus'],
    execute: (input, context) => readIngestionStatus(input, context),
  },
]

export { ingestionStatusTools }
