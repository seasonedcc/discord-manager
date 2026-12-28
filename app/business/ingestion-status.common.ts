import { z } from 'zod'
import type { GatewayActivity } from '~/business/ingestion.common'

type BackfillStatus =
  | 'completed'
  | 'failed'
  | 'never'
  | 'reactionsUnread'
  | 'running'
  | 'stalled'
  | 'unavailable'

type IngestionGuidance = {
  summary: string
  nextAction: string
}

const backfillStatusCopy = {
  completed: {
    summary: 'Every channel the bot has visited finished pulling its history.',
    nextAction:
      'Catch up on messages whenever you like — the history is in the store.',
  },
  failed: {
    summary:
      'A channel backfill stopped on an error, so part of the history may be missing.',
    nextAction:
      'Restart the ingest daemon with pnpm run ingest: it tries the channels listed under failedChannelNames again when it connects. If it has to give up on one, it prints the error that stopped it.',
  },
  never: {
    summary: 'No channel history has been backfilled in this server yet.',
    nextAction:
      'Run the ingest daemon with pnpm run ingest — it backfills every channel it can read on startup.',
  },
  reactionsUnread: {
    summary:
      'Every channel Discord let the bot read finished pulling its history, and Discord would not list who reacted to some of the messages the bot stored.',
    nextAction:
      'Read one of those messages with messages_fetch when its reactions matter — the backfill walks forward and never goes back for them. Check the bot has Read Message History in the channels listed under reactionsUnreadChannelNames so the next history it pulls arrives with them.',
  },
  running: {
    summary: 'Backfills are still working through the history.',
    nextAction:
      'Read this status again in a few minutes to watch the counts move.',
  },
  stalled: {
    summary:
      'A channel backfill stopped without finishing and without failing.',
    nextAction:
      'Restart the ingest daemon with pnpm run ingest to pick that history up again.',
  },
  unavailable: {
    summary:
      'Discord did not let the bot read the channels listed under unavailableChannelNames the last time it tried. That is usually a permission somebody set, not a backfill that broke. Every other channel finished pulling its history, and whatever was saved from the unavailable ones before is still in the store.',
    nextAction:
      'Nothing to fix unless you want those channels. If you do, ask a server admin to give the bot View Channel and Read Message History there, and to add it to any that is a private thread. The ingest daemon tries again the next time it connects. An archived thread needs one more step before that: once the bot has access, somebody has to post in it.',
  },
} satisfies Record<BackfillStatus, IngestionGuidance>

const gatewayActivityCopy = {
  never: {
    summary: 'The bot has never connected to Discord, so nothing was ingested.',
    nextAction:
      'Run the ingest daemon with pnpm run ingest, and check DISCORD_BOT_TOKEN and DISCORD_GUILD_ID if it cannot connect.',
  },
  quiet: {
    summary: 'The bot has been off Discord for more than five minutes.',
    nextAction:
      'Check that the ingest daemon is still running, and start it again with pnpm run ingest.',
  },
  receiving: {
    summary: 'The bot was connected and recording as of moments ago.',
    nextAction: 'Nothing to fix — catch up on messages whenever you like.',
  },
} satisfies Record<GatewayActivity, IngestionGuidance>

const readGatewayActivitySchema = z.object({})

const readIngestionStatusSchema = z.object({})

export {
  backfillStatusCopy,
  gatewayActivityCopy,
  readGatewayActivitySchema,
  readIngestionStatusSchema,
}
export type { BackfillStatus, IngestionGuidance }
