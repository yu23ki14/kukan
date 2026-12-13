# ADR-076: Count downloads as one row per day, resource and person

## Status

**Accepted** — 2026-12-13

Resource downloads are written to a table of their own, `resource_download`, one row per day, resource and
downloader. Editors and above of an organization get counts for their organization's datasets only. System
administrators, and the users a site setting names, get the rows themselves: who downloaded which data on
which day. Rows are kept for a year.

## Context

Ryuiki Open Data (ryuiki-opendata) wants to reward the people who register data by handing their providers
THX in proportion to use (yu23ki14/ryuiki-opendata#45, toban-bridge). A bridge outside KUKAN does the
computing. It needs five things:

1. The number of downloads in a period, per dataset and per resource
2. For signed-in users, who downloaded (to leave out the creator's own and their organization's). Anonymous
   downloads count too
3. Downloads of the same data by the same person (for anonymous ones, the same connection) counted once a day,
   so that counts cannot be padded
4. Who downloaded what kept from the general reader
5. A decision on what counts

KUKAN has recorded no downloads so far. A site with GA4 sees page views, not file fetches.

## Options considered

### A) Write to `activity` (ADR-075) — rejected

`activity` holds one row per action and shows it to readers by `canViewPackage`. Downloads written there
would tell anyone who fetched which public dataset, and there are far more of them. They are shown and
removed differently, so they get a table of their own.

### B) A raw log, one row per download — rejected

Repeats could be removed when reading, but rows grow with every repeat, and the address of every anonymous
downloader is kept for good.

### C) One row per day, resource and person — adopted

Only what is left after repeats are removed is kept: a second download writes nothing
(`INSERT … ON CONFLICT DO NOTHING`). Requirement 3 is settled by the table's shape, and the rows never
outnumber a day's unique downloads.

## Decision

### 1. The table

`resource_download`: `id` (a sequence for the order), `day` (in the site's `TIME_ZONE`), `resource_id`,
`package_id`, `viewer_key`, `user_id`, `kind`, `created`; unique on `(day, resource_id, viewer_key)`.

- `viewer_key` is `u:` and the user's id for a signed-in user. For an anonymous one, it is `a:` and an HMAC
  of the IP address and the User-Agent under that day's salt. The User-Agent is in it so that many people
  behind one address, as in a city office or a school, are not counted as one.
- The same person fetching a resource's current file and a past version on the same day is one row; the kind
  of the first stays.
- The salt is a random value per day in `download_salt`, made by the day's first download. Whatever makes it
  also deletes the salts from before yesterday and the rows older than 366 days. No job runs it. Once a salt
  is gone, no one — not even with the database and every secret — can link two days' rows from the same
  person, or turn a key back into an address.
- Purging a resource or a dataset (by an organization's purge or the wipe of all data too) removes its rows
  (a cascading foreign key). Purging a user sets `user_id` to NULL and makes `viewer_key` random; the
  download stays counted.

### 2. What counts

| Route                                                                                    | Counted | `kind`     |
| ---------------------------------------------------------------------------------------- | ------- | ---------- |
| `GET /resources/:id/download` (a file)                                                   | Yes     | `file`     |
| The same route for an external URL (sent on with a 302)                                  | Yes     | `redirect` |
| `GET /resources/:id/versions/:v/download`                                                | Yes     | `version`  |
| Previews                                                                                 | No      | —          |
| MCP, `/query`, OData, passages                                                           | No      | —          |
| `HEAD`, a User-Agent with bot, crawler or spider in it, a resource the caller cannot see | No      | —          |

The CKAN-style permalink (`/dataset/…/resource/…/download/…`) goes through the same code. A preview is read
again each time a page opens and is not a fetch. Reads by MCP and the API come from AI and BI tools that read
over and over on their own, so their counts mean something else; should they be wanted, a `kind` can be
added to the same table.

A failure to record never stops the download; it is logged.

### 3. Reading

**Counts per organization** — `GET /api/v1/organizations/:nameOrId/downloads?from=&to=`. Editors and above
of the organization (`MANAGE_ROLE`) and system administrators, by API token too. It covers the datasets the
organization holds now (drafts and private ones included). Per resource and `kind`, it returns `count` (people
× days in the period) and `creatorCount` (how many of them were the dataset's own creator). Who downloaded is
not returned: an organization's editors are not to learn who fetched their organization's data.

**Rows** — `GET /api/v1/downloads?from=&to=&cursor=&limit=`. System administrators and the users named in the
runtime setting (ADR-036) `download-log-readers`, by API token too. Each item is one row:
`{ day, packageId, resourceId, ownerOrg, kind, userId }`. Anonymous downloaders are rows with a `null`
`userId`, and `viewer_key` is never returned (it would tell one day's rows from the same address apart).
In the order written, read on with `cursor`; `limit` defaults to 1000, at most 5000.

Both take whole days, both ends included, at most 366 of them.

### 4. Naming the readers

`download-log-readers` is an array of user ids. A card on the dashboard's site administration page adds and
removes them by user name. Only a system administrator in a signed-in session can change it, not an API token
(as with `registration-enabled`), so a leaked token cannot leave behind an account that reads the log after
the token is revoked.

### 5. Telling users

Who downloaded is visible to system administrators and the users the setting names. Whether to tell users so
(in terms of use or a privacy policy) is each site operator's decision. KUKAN's pages do not show it.

## Consequences

- Each download costs one more INSERT (the day's first also makes the salt and deletes aged rows).
- Rows equal a day's unique downloads: a site with 10,000 a day holds about 3.65 million rows a year, under
  1 GB with indexes.
- Anonymous downloaders are told apart by address and User-Agent only: a new address is a new person, and a
  crawler that hides in its User-Agent is counted. The bridge damps that when it weighs counts (a logarithm, a
  cap).
- A 302 to an external URL cannot confirm the file was fetched there.
- Showing download counts on public pages is outside this ADR.
