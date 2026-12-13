/**
 * Downloads (ADR-076): one row per day, resource and downloader, counted per
 * organization for its editors, and read row by row by sysadmins and the
 * readers the site names.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { Readable } from 'stream'
import { asc, eq, sql } from 'drizzle-orm'
import {
  downloadSalt,
  resource as resourceTable,
  resourceDownload,
  resourceVersion,
} from '@kukan/db'
import { getStorageKey } from '@kukan/shared'
import { createTestApp, defaultTestUser, mockStorage } from '../test-helpers/test-app'
import {
  getTestDb,
  cleanDatabase,
  closeTestDb,
  ensureTestUser,
  ensureOutsiderUser,
  OUTSIDER_USER_ID,
  TEST_USER_ID,
} from '../test-helpers/test-db'
import { DownloadService, dayIn } from '../../services/download-service'

const db = getTestDb()
const storage = { ...mockStorage, download: async () => Readable.from([Buffer.from('a,b\n')]) }
const app = createTestApp(db, { storage })
const tokenApp = createTestApp(db, {
  storage,
  user: { ...defaultTestUser, authMethod: 'token' },
})
const outsider = {
  id: OUTSIDER_USER_ID,
  email: 'outsider@example.com',
  name: 'outsider',
  sysadmin: false,
}
const outsiderApp = createTestApp(db, { storage, user: outsider })
const outsiderTokenApp = createTestApp(db, {
  storage,
  user: { ...outsider, authMethod: 'token' },
})
const anonApp = createTestApp(db, { storage, user: null })

const TODAY = dayIn('Asia/Tokyo')
let orgId: string

function send(target: typeof app, method: string, path: string, body?: unknown) {
  return target.request(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
}

/** A dataset with one uploaded file and one external link */
async function seed(name: string, creator: typeof app = app) {
  const res = await send(creator, 'POST', '/api/v1/packages', {
    name,
    ownerOrg: orgId,
    resources: [{ name: 'file' }, { name: 'link', url: 'https://example.com/data.csv' }],
  })
  expect(res.status).toBe(201)
  const pkg = (await res.json()) as { id: string; resources: { id: string; name: string }[] }
  const file = pkg.resources.find((r) => r.name === 'file')!
  const link = pkg.resources.find((r) => r.name === 'link')!
  await db
    .update(resourceTable)
    .set({ url: 'data.csv', urlType: 'upload', storageKey: getStorageKey(pkg.id, file.id, 'v1') })
    .where(eq(resourceTable.id, file.id))
  return { pkg, file, link }
}

function download(target: typeof app, resourceId: string, headers: Record<string, string> = {}) {
  return target.request(`/api/v1/resources/${resourceId}/download`, { headers })
}

async function rows() {
  return db
    .select({
      resourceId: resourceDownload.resourceId,
      kind: resourceDownload.kind,
      userId: resourceDownload.userId,
      viewerKey: resourceDownload.viewerKey,
    })
    .from(resourceDownload)
    .orderBy(asc(resourceDownload.id))
}

async function addMember(userId: string, role: string) {
  const res = await send(app, 'POST', `/api/v1/organizations/${orgId}/members`, {
    user_id: userId,
    role,
  })
  expect(res.status).toBeLessThan(300)
}

beforeEach(async () => {
  await cleanDatabase()
  DownloadService.forgetSalts()
  await ensureTestUser()
  await ensureOutsiderUser()
  const res = await send(app, 'POST', '/api/v1/organizations', { name: 'dl-org' })
  orgId = ((await res.json()) as { id: string }).id
})

afterAll(async () => {
  await closeTestDb()
})

describe('downloads', () => {
  describe('recording', () => {
    it('records a file, a link sent on and a past version, each by its kind', async () => {
      const { pkg, file, link } = await seed('kinds')
      await db.insert(resourceVersion).values({
        resourceId: file.id,
        version: 1,
        storageKey: getStorageKey(pkg.id, file.id, 'v1'),
        size: 4,
        hash: 'sha256:v1',
        origin: 'upload',
      })

      expect((await download(app, file.id)).status).toBe(200)
      const sent = await download(app, link.id)
      expect(sent.status).toBe(302)
      const version = `/api/v1/resources/${file.id}/versions/1/download`
      expect((await outsiderApp.request(version)).status).toBe(200)
      // The same person and resource the same day, a version or not: once
      expect((await app.request(version)).status).toBe(200)

      expect(await rows()).toMatchObject([
        { resourceId: file.id, kind: 'file', userId: TEST_USER_ID, viewerKey: `u:${TEST_USER_ID}` },
        { resourceId: link.id, kind: 'redirect', userId: TEST_USER_ID },
        { resourceId: file.id, kind: 'version', userId: OUTSIDER_USER_ID },
      ])
    })

    it('counts a person once a day per resource, and anonymous people apart', async () => {
      const { file } = await seed('dedupe')
      await download(app, file.id)
      await download(app, file.id)
      const office = { 'x-forwarded-for': '203.0.113.7' }
      await download(anonApp, file.id, { ...office, 'User-Agent': 'Firefox' })
      await download(anonApp, file.id, { ...office, 'User-Agent': 'Firefox' })
      // Same address, another browser: another person in the same office
      await download(anonApp, file.id, { ...office, 'User-Agent': 'Safari' })

      const recorded = await rows()
      expect(recorded.map((r) => r.userId)).toEqual([TEST_USER_ID, null, null])
      // The key holds neither the address nor anything it could be read back from
      for (const r of recorded.slice(1)) {
        expect(r.viewerKey).toMatch(/^a:[A-Za-z0-9_-]{43}$/)
        expect(r.viewerKey).not.toContain('203.0.113.7')
      }
    })

    it('does not count a crawler, a HEAD, or a download refused', async () => {
      const { file } = await seed('uncounted')
      await download(anonApp, file.id, { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' })
      await app.request(`/api/v1/resources/${file.id}/download`, { method: 'HEAD' })
      await send(app, 'PUT', `/api/v1/packages/uncounted`, {
        name: 'uncounted',
        ownerOrg: orgId,
        private: true,
      })
      expect((await download(anonApp, file.id)).status).toBe(404)

      expect(await rows()).toEqual([])
    })

    it('clears aged rows and old salts with the first download of a day', async () => {
      const { pkg, file } = await seed('aged')
      await db.insert(downloadSalt).values([
        { day: '2020-01-01', salt: 'old' },
        { day: sql`${TODAY}::date - 1` as unknown as string, salt: 'yesterday' },
      ])
      await db.insert(resourceDownload).values([
        {
          day: '2020-01-01',
          resourceId: file.id,
          packageId: pkg.id,
          viewerKey: 'a:x',
          kind: 'file',
        },
        {
          day: sql`${TODAY}::date - 30` as unknown as string,
          resourceId: file.id,
          packageId: pkg.id,
          viewerKey: 'a:y',
          kind: 'file',
        },
      ])

      await download(anonApp, file.id, { 'x-forwarded-for': '198.51.100.1' })

      const salts = await db.select({ day: downloadSalt.day }).from(downloadSalt)
      expect(salts.map((s) => s.day).sort()).toHaveLength(2)
      expect(salts.map((s) => s.day)).not.toContain('2020-01-01')
      expect((await rows()).map((r) => r.viewerKey)).toEqual(['a:y', expect.stringMatching(/^a:/)])
    })

    it('keeps a purged user’s downloads counted, without them', async () => {
      const { file } = await seed('purged-user')
      await download(outsiderApp, file.id)
      await send(app, 'DELETE', `/api/v1/admin/users/${OUTSIDER_USER_ID}`)
      expect(
        (await send(app, 'POST', `/api/v1/admin/users/${OUTSIDER_USER_ID}/purge`)).status
      ).toBe(200)

      const [row] = await rows()
      expect(row.userId).toBeNull()
      expect(row.viewerKey).not.toContain(OUTSIDER_USER_ID)
    })
  })

  describe('counts for an organization', () => {
    it("counts each resource's downloads and the creator's own share, to editors", async () => {
      const { pkg, file, link } = await seed('counted')
      await download(app, file.id) // the creator
      await download(outsiderApp, file.id)
      await download(anonApp, file.id, { 'x-forwarded-for': '192.0.2.1' })
      await download(anonApp, link.id, { 'x-forwarded-for': '192.0.2.1' })

      await addMember(OUTSIDER_USER_ID, 'editor')
      const res = await outsiderTokenApp.request(
        `/api/v1/organizations/dl-org/downloads?from=${TODAY}&to=${TODAY}`
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as { items: Record<string, unknown>[] }
      expect(body.items).toHaveLength(2)
      expect(body.items).toEqual(
        expect.arrayContaining([
          { packageId: pkg.id, resourceId: file.id, kind: 'file', count: 3, creatorCount: 1 },
          { packageId: pkg.id, resourceId: link.id, kind: 'redirect', count: 1, creatorCount: 0 },
        ])
      )
      expect(JSON.stringify(body)).not.toContain(TEST_USER_ID)
    })

    it('refuses members below editor, and a range it will not read', async () => {
      await addMember(OUTSIDER_USER_ID, 'member')
      const q = `from=${TODAY}&to=${TODAY}`
      expect(
        (await outsiderApp.request(`/api/v1/organizations/dl-org/downloads?${q}`)).status
      ).toBe(403)
      expect((await anonApp.request(`/api/v1/organizations/dl-org/downloads?${q}`)).status).toBe(
        401
      )
      const path = '/api/v1/organizations/dl-org/downloads'
      expect((await app.request(`${path}?from=2026-02-01&to=2026-01-01`)).status).toBe(400)
      expect((await app.request(`${path}?from=2024-01-01&to=2026-01-01`)).status).toBe(400)
      expect((await app.request(`${path}?from=2026-01-01`)).status).toBe(400)
    })
  })

  describe('rows', () => {
    it('gives sysadmins the rows, page by page, with no key', async () => {
      const { pkg, file, link } = await seed('rows')
      await download(app, file.id)
      await download(anonApp, file.id, { 'x-forwarded-for': '192.0.2.1' })
      await download(anonApp, link.id, { 'x-forwarded-for': '192.0.2.2' })

      const first = await tokenApp.request(`/api/v1/downloads?from=${TODAY}&to=${TODAY}&limit=2`)
      expect(first.status).toBe(200)
      const page1 = (await first.json()) as {
        items: Record<string, unknown>[]
        cursor: string
        hasMore: boolean
      }
      expect(page1.items).toEqual([
        {
          day: TODAY,
          packageId: pkg.id,
          resourceId: file.id,
          ownerOrg: orgId,
          kind: 'file',
          userId: TEST_USER_ID,
        },
        {
          day: TODAY,
          packageId: pkg.id,
          resourceId: file.id,
          ownerOrg: orgId,
          kind: 'file',
          userId: null,
        },
      ])
      expect(page1.hasMore).toBe(true)

      const second = await tokenApp.request(
        `/api/v1/downloads?from=${TODAY}&to=${TODAY}&limit=2&cursor=${page1.cursor}`
      )
      const page2 = (await second.json()) as { items: { kind: string }[]; hasMore: boolean }
      expect(page2.items.map((i) => i.kind)).toEqual(['redirect'])
      expect(page2.hasMore).toBe(false)

      expect(
        (await tokenApp.request(`/api/v1/downloads?from=${TODAY}&to=${TODAY}&cursor=x`)).status
      ).toBe(400)
    })

    it('lets the readers the setting names read them, by token too', async () => {
      const { file } = await seed('readers')
      await download(app, file.id)
      const path = `/api/v1/downloads?from=${TODAY}&to=${TODAY}`
      expect((await outsiderTokenApp.request(path)).status).toBe(403)
      expect((await anonApp.request(path)).status).toBe(401)

      const set = await send(app, 'PUT', '/api/v1/admin/settings/download-log-readers', {
        value: [OUTSIDER_USER_ID],
      })
      expect(set.status).toBe(200)
      // A process of its own: each caches the settings it has read for a while
      const res = await createTestApp(db, {
        storage,
        user: { ...outsider, authMethod: 'token' },
      }).request(path)
      expect(res.status).toBe(200)
      expect(((await res.json()) as { items: unknown[] }).items).toHaveLength(1)
    })

    it('finds the readers by id for the screen that names them', async () => {
      const res = await app.request(`/api/v1/admin/users?id=${OUTSIDER_USER_ID}&id=missing`)
      const body = (await res.json()) as { items: { id: string; name: string }[] }
      expect(body.items.map((u) => u.name)).toEqual(['outsider'])
    })

    it('names readers from a signed-in session only', async () => {
      const res = await send(tokenApp, 'PUT', '/api/v1/admin/settings/download-log-readers', {
        value: [OUTSIDER_USER_ID],
      })
      expect(res.status).toBe(403)
    })
  })
})
