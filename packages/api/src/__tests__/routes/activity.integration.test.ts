/**
 * Dataset activity (ADR-075): written with the change, read back as one feed
 * that shows each reader only what canViewPackage lets them see.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { asc, sql } from 'drizzle-orm'
import { activity } from '@kukan/db'
import { createTestApp, mockSearch, mockStorage } from '../test-helpers/test-app'
import { OrganizationService } from '../../services/organization-service'
import {
  getTestDb,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  ensureOutsiderUser,
  OUTSIDER_USER_ID,
  TEST_USER_ID,
} from '../test-helpers/test-db'

const db = getTestDb()
const app = createTestApp(db)
const outsider = {
  id: OUTSIDER_USER_ID,
  email: 'outsider@example.com',
  name: 'outsider',
  sysadmin: false,
}
const outsiderApp = createTestApp(db, { user: outsider })
const anonApp = createTestApp(db, { user: null })

let orgId: string

function send(target: typeof app, method: string, path: string, body?: unknown) {
  return target.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
}

async function createPackage(data: Record<string, unknown>) {
  const res = await send(app, 'POST', '/api/v1/packages', { ownerOrg: orgId, ...data })
  expect(res.status).toBe(201)
  return (await res.json()) as { id: string; name: string }
}

/** Age every row past the settle window, as if written a minute ago */
async function settle() {
  await db.execute(sql`UPDATE activity SET created_at = created_at - interval '1 minute'`)
}

async function rows() {
  return db
    .select({
      objectId: activity.objectId,
      objectType: activity.objectType,
      activityType: activity.activityType,
      userId: activity.userId,
      data: activity.data,
    })
    .from(activity)
    .orderBy(asc(activity.createdAt), asc(activity.id))
}

interface FeedItem {
  id: string
  type: string
  timestamp: string
  user: { id: string; name: string } | null
  package: { id: string; name: string; state: string; private: boolean }
  organization: { id: string; name: string } | null
}
interface Feed {
  items: FeedItem[]
  cursor: string | null
  hasMore: boolean
}

async function feed(target: typeof app, query = ''): Promise<Feed> {
  const res = await target.request(`/api/v1/activity${query}`)
  expect(res.status).toBe(200)
  return (await res.json()) as Feed
}

const summary = (f: Feed) => f.items.map((i) => `${i.type} ${i.package.name}`)

beforeEach(async () => {
  await cleanDatabase()
  await ensureTestUser()
  await ensureOutsiderUser()
  const res = await send(app, 'POST', '/api/v1/organizations', { name: 'activity-org' })
  orgId = ((await res.json()) as { id: string }).id
})

afterAll(async () => {
  await closeTestDb()
})

describe('activity', () => {
  describe('recording', () => {
    it('records a dataset created, updated, deleted, with who did it', async () => {
      const pkg = await createPackage({ name: 'rec-pkg', title: 'First' })
      await send(app, 'PUT', `/api/v1/packages/${pkg.id}`, {
        name: 'rec-pkg',
        ownerOrg: orgId,
        title: 'Second',
      })
      await send(app, 'DELETE', `/api/v1/packages/${pkg.id}`)

      expect(await rows()).toMatchObject([
        {
          objectId: pkg.id,
          objectType: 'package',
          activityType: 'package.created',
          userId: TEST_USER_ID,
          data: {
            name: 'rec-pkg',
            title: 'First',
            state: 'active',
            private: false,
            ownerOrg: orgId,
          },
        },
        { activityType: 'package.updated', data: { title: 'Second', state: 'active' } },
        { activityType: 'package.deleted', data: { state: 'deleted' } },
      ])
    })

    it('records a draft created and published, and nothing for a publish sent again', async () => {
      const res = await send(app, 'POST', '/api/v1/packages/drafts', {
        name: 'draft-pkg',
        ownerOrg: orgId,
        licenseId: 'cc-by',
      })
      const draft = (await res.json()) as { id: string }
      expect((await send(app, 'POST', `/api/v1/packages/${draft.id}/publish`)).status).toBe(200)
      expect((await send(app, 'POST', `/api/v1/packages/${draft.id}/publish`)).status).toBe(200)

      expect((await rows()).map((r) => [r.activityType, r.data?.state])).toEqual([
        ['package.created', 'draft'],
        ['package.published', 'active'],
      ])
    })

    it('records nothing for a change that was refused', async () => {
      await createPackage({ name: 'taken' })
      const pkg = await createPackage({ name: 'refused' })
      const res = await send(app, 'PUT', `/api/v1/packages/${pkg.id}`, {
        name: 'taken',
        ownerOrg: orgId,
      })
      expect(res.status).toBe(400)

      expect((await rows()).map((r) => r.activityType)).toEqual([
        'package.created',
        'package.created',
      ])
    })

    it('removes the activity of a purged dataset with it', async () => {
      const kept = await createPackage({ name: 'kept' })
      const pkg = await createPackage({ name: 'purged' })
      await send(app, 'DELETE', `/api/v1/packages/${pkg.id}`)
      expect((await send(app, 'POST', `/api/v1/packages/${pkg.id}/purge`)).status).toBe(200)

      expect((await rows()).map((r) => r.objectId)).toEqual([kept.id])
    })

    it("removes the activity of an organization's datasets when it is purged", async () => {
      const otherRes = await send(app, 'POST', '/api/v1/organizations', { name: 'other-org' })
      const otherOrg = (await otherRes.json()) as { id: string }
      const kept = await createPackage({ name: 'kept-elsewhere', ownerOrg: otherOrg.id })
      const pkg = await createPackage({ name: 'in-purged-org' })
      await send(app, 'DELETE', `/api/v1/packages/${pkg.id}`)
      await send(app, 'DELETE', `/api/v1/organizations/${orgId}`)
      expect((await send(app, 'POST', `/api/v1/organizations/${orgId}/purge`)).status).toBe(200)
      // What the worker does with the job the route queued
      await new OrganizationService(db).purgeDeletedOrg(orgId, {
        search: mockSearch,
        storage: mockStorage,
      })

      expect((await rows()).map((r) => r.objectId)).toEqual([kept.id])
    })

    it('removes every dataset activity when the catalog is wiped', async () => {
      await createPackage({ name: 'wiped' })
      expect((await send(app, 'DELETE', '/api/v1/admin/data')).status).toBe(200)

      expect(await rows()).toEqual([])
    })

    it('removes the activity of a draft deleted outright', async () => {
      const res = await send(app, 'POST', '/api/v1/packages/drafts', { title: 'gone' })
      const draft = (await res.json()) as { id: string }
      expect((await send(app, 'DELETE', `/api/v1/packages/${draft.id}`)).status).toBe(200)

      expect(await rows()).toEqual([])
    })
  })

  describe('feed', () => {
    it('serves the oldest first, once rows have settled', async () => {
      await createPackage({ name: 'feed-a' })
      await createPackage({ name: 'feed-b' })
      // Just written: a transaction still open could commit a row stamped before these
      expect((await feed(app)).items).toEqual([])

      await settle()
      const page = await feed(app)
      expect(summary(page)).toEqual(['package.created feed-a', 'package.created feed-b'])
      expect(page.hasMore).toBe(false)
      expect(page.items[0]).toMatchObject({
        user: { id: TEST_USER_ID, name: 'test-admin' },
        organization: { id: orgId, name: 'activity-org' },
      })
      expect(page.items[0].timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
    })

    it('pages by cursor, and resumes from the last cursor once more is written', async () => {
      for (const name of ['p1', 'p2', 'p3']) await createPackage({ name })
      await settle()

      const first = await feed(app, '?limit=2')
      expect(summary(first)).toEqual(['package.created p1', 'package.created p2'])
      expect(first.hasMore).toBe(true)
      const second = await feed(app, `?limit=2&cursor=${first.cursor}`)
      expect(summary(second)).toEqual(['package.created p3'])
      expect(second.hasMore).toBe(false)

      const idle = await feed(app, `?cursor=${second.cursor}`)
      expect(idle).toEqual({ items: [], cursor: second.cursor, hasMore: false })

      await createPackage({ name: 'p4' })
      await settle()
      expect(summary(await feed(app, `?cursor=${idle.cursor}`))).toEqual(['package.created p4'])
    })

    it('starts at since, including a row stamped at that very time', async () => {
      await createPackage({ name: 'before' })
      await createPackage({ name: 'at' })
      await settle()
      const [at] = (
        await db.execute<{ t: string }>(
          sql`SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t
              FROM activity WHERE data->>'name' = 'at'`
        )
      ).rows

      const page = await feed(app, `?since=${encodeURIComponent(at.t)}`)
      expect(summary(page)).toEqual(['package.created at'])
      // Given in another offset, the same instant
      const later = await feed(app, `?since=${encodeURIComponent('2999-01-01T09:00:00+09:00')}`)
      expect(later.items).toEqual([])
      expect(later.cursor).not.toBeNull()
    })

    it('refuses a cursor it did not give, and since with a cursor', async () => {
      expect((await app.request('/api/v1/activity?cursor=bogus')).status).toBe(400)
      const cursor = Buffer.from('2026-01-01T00:00:00.000000Z|x').toString('base64url')
      expect((await app.request(`/api/v1/activity?cursor=${cursor}`)).status).toBe(400)
      expect(
        (await app.request('/api/v1/activity?since=2026-01-01T00:00:00Z&cursor=abc')).status
      ).toBe(400)
      expect((await app.request('/api/v1/activity?since=yesterday')).status).toBe(400)
    })
  })

  describe('who sees what', () => {
    it('shows an anonymous reader public datasets only, and nobody behind them', async () => {
      await createPackage({ name: 'public-pkg' })
      await createPackage({ name: 'private-pkg', private: true })
      await settle()

      const page = await feed(anonApp)
      expect(summary(page)).toEqual(['package.created public-pkg'])
      expect(page.items[0].user).toBeNull()
      expect(summary(await feed(app))).toEqual([
        'package.created public-pkg',
        'package.created private-pkg',
      ])
    })

    it("shows a private dataset's activity to its organization's members only", async () => {
      await createPackage({ name: 'members-only', private: true })
      await settle()
      expect((await feed(outsiderApp)).items).toEqual([])

      await send(app, 'POST', `/api/v1/organizations/${orgId}/members`, {
        user_id: OUTSIDER_USER_ID,
        role: 'member',
      })
      expect(summary(await feed(outsiderApp))).toEqual(['package.created members-only'])
    })

    it('does not reveal what happened while a dataset was private once it is public', async () => {
      const pkg = await createPackage({ name: 'turned-public', private: true })
      await send(app, 'PUT', `/api/v1/packages/${pkg.id}`, {
        name: 'turned-public',
        ownerOrg: orgId,
        private: false,
      })
      await settle()

      expect(summary(await feed(anonApp))).toEqual(['package.updated turned-public'])
    })

    it('hides what was public once a dataset is private or deleted', async () => {
      const hidden = await createPackage({ name: 'turned-private' })
      const deleted = await createPackage({ name: 'deleted' })
      await send(app, 'PUT', `/api/v1/packages/${hidden.id}`, {
        name: 'turned-private',
        ownerOrg: orgId,
        private: true,
      })
      await send(app, 'DELETE', `/api/v1/packages/${deleted.id}`)
      await settle()

      expect((await feed(anonApp)).items).toEqual([])
      // Deleted is shown to the organization's members, as the dataset is
      expect(summary(await feed(app))).toEqual([
        'package.created turned-private',
        'package.created deleted',
        'package.updated turned-private',
        'package.deleted deleted',
      ])
    })

    it("shows a draft's activity to those who may open the draft", async () => {
      const res = await send(outsiderApp, 'POST', '/api/v1/packages/drafts', {
        name: 'outsider-draft',
      })
      expect(res.status).toBe(201)
      await createPackage({ name: 'other-draft-reader-check' })
      await send(app, 'POST', '/api/v1/packages/drafts', { name: 'admin-draft' })
      await settle()

      expect(summary(await feed(outsiderApp))).toEqual([
        'package.created outsider-draft',
        'package.created other-draft-reader-check',
      ])
      expect(summary(await feed(anonApp))).toEqual(['package.created other-draft-reader-check'])
    })
  })
})
