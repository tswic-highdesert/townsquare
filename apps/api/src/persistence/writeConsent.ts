import { LocalDatabase, SqliteMap } from './database.js'

/**
 * Which apps a resident has allowed to add to the town's records for them.
 *
 * Asked once per app, the first time it writes (decided for the records launch;
 * Tal can change it to per kind or per write). A record carries the resident's
 * handle in its history, so writing one is speaking for them in public, and an
 * app should not do that without being told it may.
 */
export interface WriteConsentStore {
  allowed(userId: string, creationId: string): Promise<boolean>
  set(userId: string, creationId: string, allowed: boolean, now: number): Promise<void>
}

interface Row {
  allowed: boolean
  at: number
}

const key = (userId: string, creationId: string) => `${userId} ${creationId}`

export class SqliteWriteConsentStore implements WriteConsentStore {
  private readonly rows: SqliteMap<Row>

  constructor(database: LocalDatabase) {
    this.rows = new SqliteMap(database, 'writeConsent')
  }

  async allowed(userId: string, creationId: string): Promise<boolean> {
    return this.rows.get(key(userId, creationId))?.allowed === true
  }

  async set(userId: string, creationId: string, allowed: boolean, now: number): Promise<void> {
    this.rows.set(key(userId, creationId), { allowed, at: now })
  }
}

export class MemoryWriteConsentStore implements WriteConsentStore {
  private readonly rows = new Map<string, Row>()

  async allowed(userId: string, creationId: string): Promise<boolean> {
    return this.rows.get(key(userId, creationId))?.allowed === true
  }

  async set(userId: string, creationId: string, allowed: boolean, now: number): Promise<void> {
    this.rows.set(key(userId, creationId), { allowed, at: now })
  }
}
