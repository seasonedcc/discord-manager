import { readIngestionStatusSchema } from '~/business/ingestion-status.common'
import { readIngestionStatus } from '~/business/ingestion-status.server'
import type { McpTool } from '~/mcp/tool'

const ingestionStatusTools: McpTool[] = [
  {
    name: 'ingestion_status',
    description:
      'Check whether the bot is still receiving events from Discord and how far its channel history backfills have got. Every time the bot connects or reconnects it asks Discord for the last message in every channel and backfills only the channels that may be missing something: lastCheckedAt is the last time Discord answered, and lastRunStartedAt is the last time a channel needed a backfill.',
    inputSchema: readIngestionStatusSchema,
    readOnly: true,
    wraps: ['ingestion-status.readIngestionStatus'],
    execute: (input, context) => readIngestionStatus(input, context),
  },
]

export { ingestionStatusTools }
