import { z } from 'zod'
import type { GatewayActivity } from '~/business/ingestion.common'

type BackfillStatus =
  | 'completed'
  | 'failed'
  | 'never'
  | 'nothingReadable'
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
  nothingReadable: {
    summary:
      'The last time the bot tried, Discord did not let it read the history of a single channel or thread, so no history is arriving and new messages may be missing too. Whatever was saved before is still in the store.',
    nextAction:
      'Ask a server admin to give the bot View Channel and Read Message History in the channels you want it to read, Connect too where one is a voice channel, and to add it to any that is a private thread. The ingest daemon tries every active channel again the next time it connects, so restart it with pnpm run ingest to try at once. An archived thread is active again once somebody posts in it.',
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
      'Discord did not let the bot read the history of the channels listed under unavailableChannelNames the last time it tried. That is usually a permission somebody set, not a backfill that broke. Every other channel finished pulling its history, and whatever was saved from the unavailable ones is still in the store.',
    nextAction:
      'Nothing to fix unless you expected the bot to read those channels. If you did, ask a server admin to give the bot View Channel and Read Message History there, Connect too where one is a voice channel, and to add it to any that is a private thread. The ingest daemon tries again the next time it connects. An archived thread needs one more step before that: once the bot has access, somebody has to post in it.',
  },
} satisfies Record<BackfillStatus, IngestionGuidance>

const gatewayActivityCopy = {
  never: {
    summary: 'The bot has never connected to Discord, so nothing was ingested.',
    nextAction:
      'Run the ingest daemon with pnpm run ingest, and check DISCORD_BOT_TOKEN and DISCORD_GUILD_ID if it cannot connect.',
  },
  quiet: {
    summary: 'The bot was last seen on Discord more than five minutes ago.',
    nextAction:
      'Check that the ingest daemon is still running, and start it again with pnpm run ingest if it is not. If it is, leave it running while its machine cannot reach Discord or Discord has an outage: it keeps trying and comes back on its own. If Discord can be reached, restart it: a bot Discord turned away stays off, and the restart prints why.',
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
