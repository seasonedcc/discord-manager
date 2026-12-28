import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import * as path from 'node:path'
import Database from 'better-sqlite3'
import { makeDb, newId } from '~/framework/db.server'
import { env } from '~/framework/env.server'
import { describe, expect, it, vi } from '~/test/prelude'

describe('makeDb', () => {
  it('lets go of a file it could not open as a store', () => {
    const databasePath = path.join(
      path.dirname(env().databasePath),
      `broken-${randomUUID()}.db`
    )
    const letGo = vi.spyOn(Database.prototype, 'close')

    writeFileSync(databasePath, 'not a database '.repeat(100))

    expect(makeDb(() => databasePath)).toThrow('file is not a database')
    expect(letGo).toHaveBeenCalledTimes(1)
  })
})

describe('newId', () => {
  it('issues ids that sort in the order they were issued, even within one millisecond', () => {
    const ids = Array.from({ length: 10000 }, () => newId())

    expect([...ids].sort()).toEqual(ids)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('issues well-formed version 7 uuids', () => {
    expect(newId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
  })
})
