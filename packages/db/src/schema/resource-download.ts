/**
 * KUKAN Resource Downloads (ADR-076)
 * Who downloaded which resource on which day: one row per day, resource and
 * downloader, so a repeat the same day adds nothing. Kept for a year.
 */

import { sql } from 'drizzle-orm'
import {
  pgTable,
  bigint,
  date,
  uuid,
  text,
  varchar,
  timestamp,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core'
import { packageTable } from './package'
import { resource } from './resource'
import { user } from './user'

export const resourceDownload = pgTable(
  'resource_download',
  {
    // Orders the rows for paging, and says nothing about who downloaded
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    /** The day in the site's TIME_ZONE */
    day: date('day').notNull(),
    resourceId: uuid('resource_id')
      .notNull()
      .references(() => resource.id, { onDelete: 'cascade' }),
    packageId: uuid('package_id')
      .notNull()
      .references(() => packageTable.id, { onDelete: 'cascade' }),
    /**
     * Who: `u:` and the user's id, or `a:` and an HMAC of the address and the
     * User-Agent under that day's salt, which is dropped once the day is over
     */
    viewerKey: text('viewer_key').notNull(),
    /** Null for an anonymous download, and once the user is purged */
    userId: text('user_id').references(() => user.id),
    /** `file`, `redirect` (an external URL, sent on) or `version` (a past version's file) */
    kind: varchar('kind', { length: 20 }).notNull(),
    created: timestamp('created', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_resource_download_viewer').on(table.day, table.resourceId, table.viewerKey),
    index('idx_resource_download_package').on(table.packageId, table.day),
  ]
)

/**
 * The salt of each day's anonymous keys. Random, and deleted two days on:
 * after that, no one — not even with the database and every secret — can tell
 * whether two days' downloads came from the same address.
 */
export const downloadSalt = pgTable('download_salt', {
  day: date('day').primaryKey(),
  salt: text('salt').notNull(),
  created: timestamp('created', { withTimezone: true })
    .default(sql`now()`)
    .notNull(),
})
