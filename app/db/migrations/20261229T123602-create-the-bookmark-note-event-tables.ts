import type { Kysely } from 'kysely'
import { sql } from 'kysely'

const nowIso = sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('bookmarkNoteChanges')
    .addColumn('id', 'text', (col) => col.primaryKey().notNull())
    .addColumn('messageId', 'text', (col) =>
      col.notNull().references('messages.id')
    )
    .addColumn('note', 'text', (col) => col.notNull())
    .addColumn('createdAt', 'text', (col) => col.notNull().defaultTo(nowIso))
    .execute()

  await db.schema
    .createIndex('bookmarkNoteChangesMessageIdCreatedAtIdIndex')
    .on('bookmarkNoteChanges')
    .columns(['messageId', 'createdAt desc', 'id desc'])
    .execute()

  await db.schema
    .createTable('bookmarkNoteClearings')
    .addColumn('id', 'text', (col) => col.primaryKey().notNull())
    .addColumn('messageId', 'text', (col) =>
      col.notNull().references('messages.id')
    )
    .addColumn('createdAt', 'text', (col) => col.notNull().defaultTo(nowIso))
    .execute()

  await db.schema
    .createIndex('bookmarkNoteClearingsMessageIdCreatedAtIdIndex')
    .on('bookmarkNoteClearings')
    .columns(['messageId', 'createdAt desc', 'id desc'])
    .execute()
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('bookmarkNoteClearings').execute()
  await db.schema.dropTable('bookmarkNoteChanges').execute()
}
