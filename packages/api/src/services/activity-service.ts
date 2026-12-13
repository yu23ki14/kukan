/**
 * KUKAN Activity
 * What happened to a dataset, by whom and when (ADR-075). Written in the
 * transaction that makes the change, read back as one feed in the order the
 * rows were written.
 */

import { and, asc, eq, gt, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import type { Database, Transaction } from '@kukan/db'
import { activity, organization, packageTable, user } from '@kukan/db'
import { ValidationError } from '@kukan/shared'
import { packageViewSql, type AuthUser } from '../auth/permissions'

export const PACKAGE_ACTIVITY_TYPES = [
  'package.created',
  'package.updated',
  'package.published',
  'package.deleted',
] as const
export type PackageActivityType = (typeof PACKAGE_ACTIVITY_TYPES)[number]

/**
 * Rows younger than this are not served yet. A row is stamped when it is
 * inserted, but readers see it only once its transaction commits; one that
 * commits just after a later one has been read would otherwise land behind a
 * cursor that has already passed it, and the feed would never show it.
 */
export const ACTIVITY_SETTLE_SECONDS = 5

/**
 * The dataset as the activity left it: what the feed shows, and what decides
 * who may see the activity, alongside the dataset as it is now.
 */
type PackageSnapshot = {
  name: string
  title: string | null
  state: string
  private: boolean
  ownerOrg: string | null
}

/**
 * Record what happened to a dataset. Call it last in the transaction that
 * makes the change, so the row's time is as close to its commit as it can be.
 */
export async function recordPackageActivity(
  tx: Transaction,
  type: PackageActivityType,
  // The column is nullable in the schema, though every row has a state
  pkg: Omit<PackageSnapshot, 'state'> & { id: string; state: string | null },
  userId: string | undefined
): Promise<void> {
  const data: PackageSnapshot = {
    name: pkg.name,
    title: pkg.title,
    state: pkg.state ?? 'active',
    private: pkg.private,
    ownerOrg: pkg.ownerOrg,
  }
  await tx.insert(activity).values({
    objectType: 'package',
    objectId: pkg.id,
    activityType: type,
    userId: userId ?? null,
    data,
  })
}

/**
 * Remove the activity of datasets being purged, in the purge's transaction: a
 * purge erases the dataset, and its activity holds its name and title.
 * `packageIds` is a list or a subquery of package ids.
 */
export async function deletePackageActivity(
  tx: Transaction,
  packageIds: string[] | SQLWrapper
): Promise<void> {
  if (Array.isArray(packageIds) && packageIds.length === 0) return
  await tx
    .delete(activity)
    .where(and(eq(activity.objectType, 'package'), inArray(activity.objectId, packageIds)))
}

/** Where a reader is in the feed: the position of the last row it was given. */
interface FeedPosition {
  /** UTC, with microseconds: a JavaScript Date would drop the last three digits */
  at: string
  id: string
}

export function encodeActivityCursor(pos: FeedPosition): string {
  return Buffer.from(`${pos.at}|${pos.id}`).toString('base64url')
}

const CURSOR_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

export function decodeActivityCursor(cursor: string): FeedPosition {
  const match = CURSOR_PATTERN.exec(Buffer.from(cursor, 'base64url').toString())
  if (!match) throw new ValidationError('Invalid cursor', { cursor })
  return { at: match[1], id: match[2] }
}

/** Postgres's text for a timestamptz in UTC with all six fractional digits */
const utcMicros = (col: SQL | typeof activity.createdAt) =>
  sql<string>`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

export interface ActivityItem {
  id: string
  type: string
  timestamp: string
  /** Null for an anonymous reader, and where the user has been purged */
  user: { id: string; name: string; displayName: string | null } | null
  package: {
    id: string
    name: string
    title: string | null
    state: string
    private: boolean
  }
  organization: { id: string; name: string; title: string | null } | null
}

export interface ActivityPage {
  items: ActivityItem[]
  /** Where to resume: pass it back as `cursor`. Null only when nothing has been read yet */
  cursor: string | null
  hasMore: boolean
}

export class ActivityService {
  constructor(private db: Database) {}

  /**
   * The activity `viewer` may see, oldest first, from just after `from`. An
   * activity is shown when the viewer may see the dataset both as the
   * activity left it and as it is now ({@link canViewPackage}): a dataset
   * made public does not reveal what happened while it was private, and one
   * made private hides what was public before.
   */
  async list(params: {
    viewer: AuthUser | undefined
    from?: { cursor: string } | { since: string }
    limit: number
  }): Promise<ActivityPage> {
    const { viewer, limit } = params
    const from: FeedPosition | undefined = !params.from
      ? undefined
      : 'cursor' in params.from
        ? decodeActivityCursor(params.from.cursor)
        : await this.positionAt(params.from.since)

    const visible = await packageViewSql(this.db, viewer)
    const snap = (key: keyof PackageSnapshot) => sql`${activity.data}->>${key}`
    const conditions = [
      eq(activity.objectType, 'package'),
      sql`${activity.createdAt} < now() - make_interval(secs => ${ACTIVITY_SETTLE_SECONDS})`,
      from &&
        gt(
          sql`(${activity.createdAt}, ${activity.id})`,
          sql`(${from.at}::timestamptz, ${from.id}::uuid)`
        ),
      visible({
        state: packageTable.state,
        private: packageTable.private,
        ownerOrg: packageTable.ownerOrg,
        creatorUserId: packageTable.creatorUserId,
      }),
      visible({
        state: snap('state'),
        private: sql`(${snap('private')})::boolean`,
        ownerOrg: sql`(${snap('ownerOrg')})::uuid`,
        // The creator never changes, so the dataset's own column stands in
        creatorUserId: packageTable.creatorUserId,
      }),
    ]

    const rows = await this.db
      .select({
        id: activity.id,
        type: activity.activityType,
        at: utcMicros(activity.createdAt),
        data: activity.data,
        packageId: packageTable.id,
        userId: user.id,
        userName: user.name,
        userDisplayName: user.displayName,
        orgId: organization.id,
        orgName: organization.name,
        orgTitle: organization.title,
      })
      .from(activity)
      // A purged dataset takes its activity with it; the join is the backstop
      .innerJoin(packageTable, eq(packageTable.id, activity.objectId))
      .leftJoin(user, eq(user.id, activity.userId))
      .leftJoin(organization, eq(organization.id, sql`(${activity.data}->>'ownerOrg')::uuid`))
      .where(and(...conditions.filter((c): c is SQL => c !== undefined)))
      .orderBy(asc(activity.createdAt), asc(activity.id))
      .limit(limit + 1)

    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    const items = page.map((row): ActivityItem => {
      const data = row.data as unknown as PackageSnapshot
      return {
        id: row.id,
        type: row.type,
        timestamp: row.at,
        // Who edited what is for signed-in readers, as the user search is
        user:
          viewer && row.userId
            ? { id: row.userId, name: row.userName!, displayName: row.userDisplayName }
            : null,
        package: {
          id: row.packageId,
          name: data.name,
          title: data.title,
          state: data.state,
          private: data.private,
        },
        organization: row.orgId ? { id: row.orgId, name: row.orgName!, title: row.orgTitle } : null,
      }
    })
    return {
      items,
      cursor: last ? encodeActivityCursor(last) : from ? encodeActivityCursor(from) : null,
      hasMore,
    }
  }

  /**
   * `since` as a position: just before the first row stamped at or after it,
   * so a reader that starts there is given that row too.
   */
  private async positionAt(since: string): Promise<FeedPosition> {
    // Read back through Postgres: its parse of the offset and the fraction is
    // the one the comparison will use. A microsecond before `since` with the
    // highest id: every row stamped at `since` itself comes after it
    const { rows } = await this.db.execute<{ at: string }>(
      sql`SELECT ${utcMicros(sql`(${since}::timestamptz - interval '1 microsecond')`)} AS at`
    )
    return { at: rows[0].at, id: 'ffffffff-ffff-ffff-ffff-ffffffffffff' }
  }
}
