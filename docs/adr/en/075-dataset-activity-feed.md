# ADR-075: Write what happens to datasets to `activity`, and hand it out through a read API

## Status

**Accepted** — 2026-12-13

Creating, updating, publishing and deleting a dataset each writes one row to the `activity` table, in
the transaction that makes the change. Readers get `GET /api/v1/activity`, which returns the rows in
the order they were written and resumes from a cursor. Who sees what follows `canViewPackage`. KUKAN
sends nothing out (no webhook).

## Context

Ryuiki Open Data (ryuiki-opendata) plans to reward the people who register data, together with Toban
(yu23ki14/ryuiki-opendata#45, yu23ki14/kukan#1). Everything specific to Toban stays out of KUKAN, in a
bridge outside it. The bridge needs to know who created, edited and published which dataset, and when.

KUKAN has neither a place that keeps that nor a way to read it:

- The `activity` table (`packages/db/src/schema/activity.ts`) exists, but nothing writes to it
- The only person recorded is `package.creator_user_id`, who created the first draft. Later editors and
  the publisher are not kept
- `audit_log` records changes to permissions and wholesale deletion, read by sysadmins only. It is not
  the place for a dataset's everyday changes

In CKAN, the activity stream plays this part (`package_activity_list` and so on).

## Options considered

### A) Send a webhook — rejected

The first proposal in issue #1. It needs a configured destination and signing secret, retries for
failed sends (an outbox in the job table) and an admin screen. That is a lot of work in KUKAN, and the
bridge still needs another way to recover what it failed to receive. With a read API, the bridge reads
again from its own position as often as it needs.

### B) Write to `audit_log` — rejected

`audit_log` is an audit record for sysadmins and was not built to be read more widely. It has no way to
show each row only to those who may see the dataset (private, draft).

### C) Write to `activity` and add a read API — adopted

The existing table, used for what it was made for. The row is written in the change's transaction, so a
change that goes through always leaves one, and a refused change leaves none. No outbound sending,
destination settings, HMAC or jobs.

## Decision

### 1. What is written

| `activity_type`     | When                                                         | Where                                   |
| ------------------- | ------------------------------------------------------------ | --------------------------------------- |
| `package.created`   | A dataset is created (as a draft or published)               | `PackageService.create` / `createDraft` |
| `package.updated`   | A dataset is updated (drafts included)                       | `PackageService.update`                 |
| `package.published` | A draft is published. Not on a publish re-sent to a live one | `PackageService.publish`                |
| `package.deleted`   | A published dataset is moved to the trash                    | `PackageService.delete`                 |

- `object_type` is `package`, `object_id` the dataset's id, `user_id` who made the change (for an API
  token, its owner).
- `data` holds a copy of the dataset as the change left it (`name`, `title`, `state`, `private`,
  `ownerOrg`), for deciding who may see the row (§3) and for what the read API shows.
- A dataset created already published gets one `package.created` row (with `data.state` `active`) and no
  `package.published`. Readers treat "`package.published`, or a `package.created` whose `state` is
  `active`" as publication.
- Restore, resource additions and updates, and downloads are not written for now.

### 2. What is removed

A purge erases a dataset, and its activity holds its name and title. So purging a dataset (from the
trash, deleting a draft, purging its organization, `DELETE /admin/data`) removes its activity in the
same transaction. Purging a user still sets `user_id` to NULL, as before.

### 3. Who sees what

A row is shown only when the reader may see the dataset **both as the change left it and as it is now**.
The check is `canViewPackage`'s rule rendered as SQL (`packageViewSql`), so that paging happens in the
database.

- Activity on public datasets is visible to everyone
- Activity on private datasets is visible to the organization's members only
- Activity on drafts is visible to their creator and the organization's editors and above
- Activity on datasets in the trash is visible to the organization's members only
- A dataset made public does not reveal what happened while it was private (the copy is private)
- A dataset made private hides what happened while it was public (it is private now)
- Sysadmins see everything

Who made the change (`user`) is shown to signed-in readers only; anonymous readers get `null`, in line
with the user search (`GET /api/v1/users`) requiring sign-in.

### 4. The read API

`GET /api/v1/activity`. The shape is KUKAN's own and kept simple; it does not follow CKAN's activity API
(the CKAN-compatible API stays as ADR-060 scopes it).

- Oldest first (in the order written). Start with `since` (ISO 8601), then pass the response's `cursor`
  to read on. A poller that keeps the last `cursor` it received reads on with nothing skipped or
  repeated.
- A row's time is when it was written (`clock_timestamp()`), not when its transaction began, and rows
  younger than 5 seconds are held back. A row cannot be read between its write and its commit, so if a
  later row commits first, the earlier one would appear behind a reader's position and be skipped. The
  write is the last statement of its transaction, so that gap is short; 5 seconds is the margin.
- An index on `created_at, id` is added (the table has been empty, so creating it in the migration
  blocks nothing).

## Consequences

- The bridge (ryuiki-opendata) polls this API with an API token to learn who registered what. To follow
  private datasets and drafts too, it uses the token of a user who may see them (a sysadmin or the
  organization's members).
- `PackageService.update` / `delete` / `publish` take the id of whoever makes the change.
- `activity` only grows; rows stay until removed. If its size becomes a problem, pruning old rows is a
  separate decision.
- Restore, resource changes and downloads can be added later as more `activity_type`s in the same table.
  Should outbound sending (a webhook) be needed, it can be added by reading this table as its outbox.
- No CKAN-compatible activity lists (`package_activity_list` and so on). CKAN's lists page by `offset`,
  which does not suit a reader that follows the activity, and KUKAN does not keep the whole dataset of
  the time that each of CKAN's rows holds. Should they be needed, decide together with whether to widen
  the copy.
