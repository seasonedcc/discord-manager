import type { Kysely } from 'kysely'
import { sql } from 'kysely'

const nowIso = sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('backfillSweeps')
    .addColumn('id', 'text', (col) => col.primaryKey().notNull())
    .addColumn('createdAt', 'text', (col) => col.notNull().defaultTo(nowIso))
    .execute()

  await db.schema
    .createTable('backfillSweepCompletions')
    .addColumn('id', 'text', (col) => col.primaryKey().notNull())
    .addColumn('backfillSweepId', 'text', (col) =>
      col.notNull().references('backfillSweeps.id')
    )
    .addColumn('checkedChannelCount', 'integer', (col) => col.notNull())
    .addColumn('queuedChannelCount', 'integer', (col) => col.notNull())
    .addColumn('createdAt', 'text', (col) => col.notNull().defaultTo(nowIso))
    .execute()

  await db.schema
    .createIndex('backfillSweepCompletionsCreatedAtIndex')
    .on('backfillSweepCompletions')
    .columns(['createdAt desc'])
    .execute()

  await db.schema
    .createTable('backfillSweepFailures')
    .addColumn('id', 'text', (col) => col.primaryKey().notNull())
    .addColumn('backfillSweepId', 'text', (col) =>
      col.notNull().references('backfillSweeps.id')
    )
    .addColumn('errorMessage', 'text', (col) => col.notNull())
    .addColumn('createdAt', 'text', (col) => col.notNull().defaultTo(nowIso))
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('backfillSweepFailures').execute()
  await db.schema.dropTable('backfillSweepCompletions').execute()
  await db.schema.dropTable('backfillSweeps').execute()
}
