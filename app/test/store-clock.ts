import { sql } from 'kysely'
import { db } from '~/db/db.server'

async function waitForTheStoreClockToTick() {
  const readInstant = async () => {
    const { rows } = await sql<{ instant: string }>`
      select strftime('%Y-%m-%dT%H:%M:%fZ','now') as instant
    `.execute(db())

    return rows[0].instant
  }
  const before = await readInstant()
  let now = before

  while (now === before) now = await readInstant()
}

async function atADistinctInstant<Outcome>(act: () => Promise<Outcome>) {
  await waitForTheStoreClockToTick()

  const outcome = await act()

  await waitForTheStoreClockToTick()

  return outcome
}

export { atADistinctInstant, waitForTheStoreClockToTick }
