import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import * as path from 'node:path'
import Database from 'better-sqlite3'
import { newId } from '~/framework/db.server'
import { repositoryRoot, serverEnvironment } from './mcp-client'

function buildFreshStore(databasePath: string) {
  if (!path.basename(databasePath).includes('e2e')) {
    throw new Error(
      `The E2E database file name must contain "e2e" so a run can never wipe a real store. Got "${databasePath}".`
    )
  }

  mkdirSync(path.dirname(databasePath), { recursive: true })

  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${databasePath}${suffix}`, { force: true })
  }

  const migration = spawnSync(
    'pnpm',
    ['exec', 'tsx', './app/db/scripts/migrate.ts'],
    {
      cwd: repositoryRoot,
      env: { ...process.env, DATABASE_PATH: databasePath },
      stdio: 'inherit',
    }
  )

  if (migration.status !== 0) {
    throw new Error('Migrating the fresh E2E store failed')
  }
}

function keepEveryoneElseFromWriting() {
  const store = new Database(serverEnvironment.DATABASE_PATH)

  store.exec('begin immediate')

  return () => store.close()
}

function buildStoreOfABotStillRetrying(
  databasePath: string,
  { minutesSinceItWasOnDiscord }: { minutesSinceItWasOnDiscord: number }
) {
  buildFreshStore(databasePath)

  const store = new Database(databasePath)

  store
    .prepare(
      `insert into gateway_heartbeats (id, created_at)
      values (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?))`
    )
    .run(newId(), `-${minutesSinceItWasOnDiscord} minutes`)
  store
    .prepare('insert into gateway_disconnections (id) values (?)')
    .run(newId())
  store.close()
}

function buildStoreOfABotThatSeesNoChannel(databasePath: string) {
  buildFreshStore(databasePath)

  const store = new Database(databasePath)
  const sweepId = newId()

  store.prepare('insert into gateway_connections (id) values (?)').run(newId())
  store.prepare('insert into backfill_sweeps (id) values (?)').run(sweepId)
  store
    .prepare(
      `insert into backfill_sweep_completions
        (id, backfill_sweep_id, checked_channel_count, queued_channel_count)
      values (?, ?, 0, 0)`
    )
    .run(newId(), sweepId)
  store.close()
}

export {
  buildFreshStore,
  buildStoreOfABotStillRetrying,
  buildStoreOfABotThatSeesNoChannel,
  keepEveryoneElseFromWriting,
}
