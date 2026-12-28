import type { Kysely } from 'kysely'
import { sql } from 'kysely'

const nowIso = sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('backfillRunAdvances')
    .addColumn('id', 'text', (col) => col.primaryKey().notNull())
    .addColumn('backfillRunId', 'text', (col) =>
      col.notNull().references('backfillRuns.id')
    )
    .addColumn('reachedDiscordMessageId', 'text', (col) => col.notNull())
    .addColumn('createdAt', 'text', (col) => col.notNull().defaultTo(nowIso))
    .execute()

  await db.schema
    .createIndex('backfillRunAdvancesRunIdReachedDiscordMessageIdIndex')
    .on('backfillRunAdvances')
    .columns(['backfillRunId', 'reachedDiscordMessageId'])
    .execute()

  await db.schema
    .createTable('backfillSweepQueuedChannels')
    .addColumn('id', 'text', (col) => col.primaryKey().notNull())
    .addColumn('backfillSweepId', 'text', (col) =>
      col.notNull().references('backfillSweeps.id')
    )
    .addColumn('channelId', 'text', (col) =>
      col.notNull().references('channels.id')
    )
    .addColumn('createdAt', 'text', (col) => col.notNull().defaultTo(nowIso))
    .addUniqueConstraint('backfillSweepQueuedChannelsSweepAndChannelUnique', [
      'backfillSweepId',
      'channelId',
    ])
    .execute()

  await db.schema
    .createTable('backfillRunRefusals')
    .addColumn('id', 'text', (col) => col.primaryKey().notNull())
    .addColumn('backfillRunId', 'text', (col) =>
      col.notNull().references('backfillRuns.id')
    )
    .addColumn('createdAt', 'text', (col) => col.notNull().defaultTo(nowIso))
    .execute()

  await db.schema
    .createIndex('backfillRunRefusalsRunIdCreatedAtIndex')
    .on('backfillRunRefusals')
    .columns(['backfillRunId', 'createdAt desc'])
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('backfillRunRefusals').execute()
  await db.schema.dropTable('backfillSweepQueuedChannels').execute()
  await db.schema.dropTable('backfillRunAdvances').execute()
}
