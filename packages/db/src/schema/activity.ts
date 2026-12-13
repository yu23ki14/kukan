/**
 * KUKAN Activity Stream Schema
 * What happened to a dataset, by whom and when, written in the transaction
 * that makes the change (ADR-075). Read back as a feed by GET /api/v1/activity.
 */

import { sql } from 'drizzle-orm'
import { pgTable, uuid, varchar, text, jsonb, timestamp, index } from 'drizzle-orm/pg-core'
import { user } from './user'

export const activity = pgTable(
  'activity',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id').references(() => user.id),
    objectId: uuid('object_id').notNull(),
    objectType: varchar('object_type', { length: 50 }).notNull(),
    activityType: varchar('activity_type', { length: 100 }).notNull(),
    data: jsonb('data').$type<Record<string, unknown>>(),
    // The time of the insert, not of the transaction's start: the feed is read
    // in this order, and a row stamped long before it commits would land
    // behind a reader that has already passed that point
    createdAt: timestamp('created_at', { withTimezone: true })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    index('idx_activity_object').on(table.objectType, table.objectId, table.createdAt),
    index('idx_activity_created_at').on(table.createdAt, table.id),
  ]
)
