/**
 * KUKAN Downloads (ADR-076)
 * Records who downloaded which resource on which day, one row per day,
 * resource and downloader, and reads the rows back as counts per
 * organization or, for the readers the site names, as the rows themselves.
 */

import { createHmac, randomBytes } from 'node:crypto'
import { and, asc, eq, gt, gte, lt, lte, sql } from 'drizzle-orm'
import type { Database } from '@kukan/db'
import { downloadSalt, packageTable, resourceDownload } from '@kukan/db'
import { ValidationError } from '@kukan/shared'

export const DOWNLOAD_KINDS = ['file', 'redirect', 'version'] as const
export type DownloadKind = (typeof DOWNLOAD_KINDS)[number]

/** How long a row is kept, in days */
export const DOWNLOAD_RETENTION_DAYS = 366

/** The longest range one read may ask for, in days, both ends counted */
export const DOWNLOAD_RANGE_MAX_DAYS = 366

/**
 * Crawlers say so in their User-Agent; one that hides it is counted. Search
 * engines follow a dataset's `contentUrl` and would otherwise be the busiest
 * downloader of every file.
 */
const CRAWLER_AGENT = /bot|crawler|spider/i

/** A download as the request gives it */
export interface DownloadEvent {
  resourceId: string
  packageId: string
  kind: DownloadKind
  userId?: string
  ip?: string
  userAgent?: string
}

/** The calendar day `at` falls on in `timeZone`, as YYYY-MM-DD */
export function dayIn(timeZone: string, at = new Date()): string {
  // en-CA writes the ISO order
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at)
}

export class DownloadService {
  /** Each day's salt, read once per process */
  private static salts = new Map<string, string>()

  constructor(
    private db: Database,
    private timeZone: string
  ) {}

  /** For tests that empty the salt table under a process that has read one */
  static forgetSalts(): void {
    DownloadService.salts.clear()
  }

  /**
   * Record a download. The first of the day for this resource and
   * downloader adds a row; a repeat adds nothing. A crawler, by its
   * User-Agent, is not recorded.
   */
  async record(event: DownloadEvent): Promise<void> {
    if (event.userAgent && CRAWLER_AGENT.test(event.userAgent)) return
    const day = dayIn(this.timeZone)
    const viewerKey = event.userId
      ? `u:${event.userId}`
      : `a:${createHmac('sha256', await this.saltFor(day))
          .update(`${event.ip ?? ''}\n${event.userAgent ?? ''}`)
          .digest('base64url')}`
    await this.db
      .insert(resourceDownload)
      .values({
        day,
        resourceId: event.resourceId,
        packageId: event.packageId,
        viewerKey,
        userId: event.userId ?? null,
        kind: event.kind,
      })
      .onConflictDoNothing()
  }

  /**
   * The day's salt, made by the first download of the day. Whoever makes it
   * also clears what has aged out: the salts of the days before yesterday
   * (yesterday's may still be in use by a request that began before midnight),
   * and the rows past {@link DOWNLOAD_RETENTION_DAYS}. Once a day, with no job
   * to run it.
   */
  private async saltFor(day: string): Promise<string> {
    const cached = DownloadService.salts.get(day)
    if (cached) return cached
    const [made] = await this.db
      .insert(downloadSalt)
      .values({ day, salt: randomBytes(32).toString('base64url') })
      .onConflictDoNothing()
      .returning({ salt: downloadSalt.salt })
    let salt = made?.salt
    if (made) {
      await this.db.delete(downloadSalt).where(lt(downloadSalt.day, sql`${day}::date - 1`))
      await this.db
        .delete(resourceDownload)
        .where(lt(resourceDownload.day, sql`${day}::date - ${DOWNLOAD_RETENTION_DAYS}::int`))
    } else {
      const [row] = await this.db
        .select({ salt: downloadSalt.salt })
        .from(downloadSalt)
        .where(eq(downloadSalt.day, day))
      salt = row.salt
    }
    // Only today's is kept: the map never grows past one day
    DownloadService.salts.clear()
    DownloadService.salts.set(day, salt!)
    return salt!
  }

  /**
   * Counts for the datasets `orgId` holds now: per resource and kind, the
   * downloads (a person on a day each) and how many of them were by the
   * dataset's own creator. Who the others were is not told.
   */
  async countForOrganization(orgId: string, range: DayRange) {
    const rows = await this.db
      .select({
        packageId: resourceDownload.packageId,
        resourceId: resourceDownload.resourceId,
        kind: resourceDownload.kind,
        count: sql<number>`count(*)::int`,
        creatorCount: sql<number>`(count(*) FILTER (WHERE ${resourceDownload.userId} = ${packageTable.creatorUserId}))::int`,
      })
      .from(resourceDownload)
      .innerJoin(packageTable, eq(packageTable.id, resourceDownload.packageId))
      .where(
        and(
          eq(packageTable.ownerOrg, orgId),
          gte(resourceDownload.day, range.from),
          lte(resourceDownload.day, range.to)
        )
      )
      .groupBy(resourceDownload.packageId, resourceDownload.resourceId, resourceDownload.kind)
      .orderBy(
        asc(resourceDownload.packageId),
        asc(resourceDownload.resourceId),
        asc(resourceDownload.kind)
      )
    return { items: rows }
  }

  /**
   * The rows themselves, in the order they were written, from just after
   * `cursor`. An anonymous downloader is a row of its own with no user, and
   * its key is never returned: it would tell one day's rows from the same
   * address apart.
   */
  async listRows(range: DayRange, cursor: string | undefined, limit: number) {
    const after = cursor === undefined ? undefined : decodeRowCursor(cursor)
    const rows = await this.db
      .select({
        id: resourceDownload.id,
        day: resourceDownload.day,
        packageId: resourceDownload.packageId,
        resourceId: resourceDownload.resourceId,
        ownerOrg: packageTable.ownerOrg,
        kind: resourceDownload.kind,
        userId: resourceDownload.userId,
      })
      .from(resourceDownload)
      .innerJoin(packageTable, eq(packageTable.id, resourceDownload.packageId))
      .where(
        and(
          gte(resourceDownload.day, range.from),
          lte(resourceDownload.day, range.to),
          after === undefined ? undefined : gt(resourceDownload.id, after)
        )
      )
      .orderBy(asc(resourceDownload.id))
      .limit(limit + 1)
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return {
      items: page.map(({ id: _id, ...row }) => row),
      cursor: last ? encodeRowCursor(last.id) : (cursor ?? null),
      hasMore: rows.length > limit,
    }
  }
}

export interface DayRange {
  from: string
  to: string
}

/** A range of days, both ends counted, of at most {@link DOWNLOAD_RANGE_MAX_DAYS} */
export function checkDayRange(range: DayRange): DayRange {
  const days = (Date.parse(range.to) - Date.parse(range.from)) / 86_400_000 + 1
  if (days < 1) throw new ValidationError('to must not be before from')
  if (days > DOWNLOAD_RANGE_MAX_DAYS) {
    throw new ValidationError(`The range must be at most ${DOWNLOAD_RANGE_MAX_DAYS} days`)
  }
  return range
}

function encodeRowCursor(id: number): string {
  return Buffer.from(String(id)).toString('base64url')
}

function decodeRowCursor(cursor: string): number {
  const text = Buffer.from(cursor, 'base64url').toString()
  const id = Number(text)
  if (!/^\d{1,18}$/.test(text) || !Number.isSafeInteger(id)) {
    throw new ValidationError('Invalid cursor', { cursor })
  }
  return id
}
