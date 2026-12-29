type ParityExemption = {
  functionName: string
  reason: string
}

const parityExemptions: ParityExemption[] = [
  {
    functionName: 'auth.ownerCaps',
    reason:
      'Builds the capability flags every context carries. It is the gate itself, not something the owner asks for.',
  },
  {
    functionName: 'auth.ownerContext',
    reason:
      'Builds the owner context each transport hands to the business layer. It is the gate itself, not a capability.',
  },
  {
    functionName: 'ingestion-status.readGatewayActivity',
    reason:
      'Answers the /health probe a monitor polls when the tools are served over HTTP. The owner reads the same gateway activity, with what to do about it, through ingestion_status.',
  },
  {
    functionName: 'ingestion.backfillChannel',
    reason:
      'A scheduler job the ingest daemon enqueues per channel. The owner reads what it produced through ingestion_status.',
  },
  {
    functionName: 'ingestion.backfillIngestedChannels',
    reason:
      'A scheduler job the ingest daemon runs on startup and after every reconnect, enqueuing a backfill for each channel that may be missing something. The owner reads what it produced through ingestion_status.',
  },
  {
    functionName: 'ingestion.listBackfillableChannels',
    reason:
      'Tells the daemon which channels its backfill sweep may visit, and which to visit when Discord will not say what is new. The owner-facing channel listing is channels_list.',
  },
  {
    functionName: 'ingestion.listChannelsMissingHistory',
    reason:
      'Tells the daemon which of the channels Discord just announced still need a backfill. The owner reads what each backfill produced through ingestion_status.',
  },
  {
    functionName: 'ingestion.listRefusedArchivedThreads',
    reason:
      'Tells the daemon which archived threads its backfill sweep leaves out because Discord refused them, so it can look up whether they still exist. The owner reads the threads the bot may not read through ingestion_status.',
  },
  {
    functionName: 'ingestion.reconcileThreadArchivings',
    reason:
      'Reconciles the archived state of every known thread against the list Discord hands the daemon on reconnect. The owner reads the resulting flag through channels_list.',
  },
  {
    functionName: 'ingestion.recordChannelArchiving',
    reason:
      'Records that Discord archived a thread, called by the gateway daemon on a thread event. The owner reads the resulting flag through channels_list.',
  },
  {
    functionName: 'ingestion.recordChannelRemoval',
    reason:
      'Records that a channel left the view of the bot, called by the gateway daemon on a Discord channel event.',
  },
  {
    functionName: 'ingestion.recordChannelRemovalIfGone',
    reason:
      'Asks Discord whether a channel it refused still exists, using a REST lookup only the daemon can supply, and records the removal of one that does not. The owner sees the channel leave channels_list and ingestion_status.',
  },
  {
    functionName: 'ingestion.recordChannelSnapshot',
    reason:
      'Records how a channel looks right now, called by the gateway daemon on a Discord channel event.',
  },
  {
    functionName: 'ingestion.recordChannelUnarchiving',
    reason:
      'Records that an archived thread came back to life, called by the gateway daemon on a thread event. The owner reads the resulting flag through channels_list.',
  },
  {
    functionName: 'ingestion.recordGatewayConnection',
    reason:
      'Records the link of the daemon to Discord coming up. The owner reads the resulting activity through ingestion_status.',
  },
  {
    functionName: 'ingestion.recordGatewayDisconnection',
    reason:
      'Records the link of the daemon to Discord dropping. The owner reads the resulting activity through ingestion_status.',
  },
  {
    functionName: 'ingestion.recordGatewayHeartbeat',
    reason:
      'Records the daemon liveness signal; the owner reads it through ingestion_status.',
  },
  {
    functionName: 'ingestion.recordGatewayIdentification',
    reason:
      'Records which bot user the daemon authenticated as, read off the client the moment a shard is ready. The owner never chooses it, and reads it only as the answers to that bot showing up in mentions_list.',
  },
  {
    functionName: 'ingestion.recordHiddenChannels',
    reason:
      'Records that Discord hid channels from the bot, called by the gateway daemon on a Discord channel event. The owner reads them as unavailable through ingestion_status.',
  },
  {
    functionName: 'ingestion.recordIncomingMessage',
    reason:
      'Records a message the gateway just delivered, called by the daemon on every messageCreate event.',
  },
  {
    functionName: 'ingestion.recordMessageDeletion',
    reason:
      'Records a deletion the gateway just delivered, called by the daemon on every messageDelete event.',
  },
  {
    functionName: 'ingestion.recordMessageEdit',
    reason:
      'Records an edit the gateway just delivered, called by the daemon on every messageUpdate event.',
  },
  {
    functionName: 'ingestion.recordMessageReaction',
    reason:
      'Records a reaction the gateway just delivered, called by the daemon on every messageReactionAdd event. The owner reads the resulting summary on each message in messages_catch_up, mentions_list and bookmarks_list.',
  },
  {
    functionName: 'ingestion.recordMessageReactionClearing',
    reason:
      'Records Discord clearing every reaction off a message, or every reaction of one emoji, called by the daemon on a messageReactionRemoveAll or messageReactionRemoveEmoji event.',
  },
  {
    functionName: 'ingestion.recordMessageReactionRemoval',
    reason:
      'Records a reaction taken back in Discord, called by the daemon on every messageReactionRemove event. The owner sees it leave the summary on that message.',
  },
  {
    functionName: 'ingestion.recordOwnerBookmarkReaction',
    reason:
      'Turns a 🔖 reaction in Discord into a bookmark, called by the daemon on a reaction event. Bookmarking from an assistant is bookmarks_add.',
  },
  {
    functionName: 'ingestion.recordOwnerBookmarkReactionClearing',
    reason:
      'Turns Discord clearing the 🔖 off a message into a bookmark removal, called by the daemon on a messageReactionRemoveAll or messageReactionRemoveEmoji event. Clearing a bookmark from an assistant is bookmarks_resolve.',
  },
  {
    functionName: 'ingestion.recordOwnerBookmarkReactionRemoval',
    reason:
      'Turns an un-reaction in Discord into a bookmark removal, called by the daemon on a reaction event. Clearing a bookmark from an assistant is bookmarks_resolve.',
  },
  {
    functionName: 'ingestion.recordRemovalsOfGoneThreads',
    reason:
      'A scheduler job the ingest daemon enqueues after a sweep, asking Discord about one refused archived thread at a time. The owner sees each deleted thread leave channels_list and ingestion_status.',
  },
  {
    functionName: 'ingestion.runBackfillSweep',
    reason:
      'Compares the last message Discord lists in each channel with what is stored, using a Discord REST transport only the daemon can supply. The owner reads when it last ran through ingestion_status.',
  },
  {
    functionName: 'ingestion.runChannelBackfill',
    reason:
      'Walks the history of one channel with the Discord REST transport only the daemon can supply. The owner reads its progress through ingestion_status.',
  },
]

export { parityExemptions }
export type { ParityExemption }
