/**
 * KUKAN Activity REST API Routes
 * GET /api/v1/activity — what happened to the datasets the caller may see,
 * oldest first (ADR-075)
 */

import { Hono } from 'hono'
import { z } from 'zod'
import { ValidationError } from '@kukan/shared'
import { zValidator, limitParam } from '../middleware/validator'
import { ActivityService } from '../services/activity-service'
import type { AppContext } from '../context'

export const activityRouter = new Hono<{ Variables: AppContext }>()

activityRouter.get(
  '/',
  zValidator(
    'query',
    z.object({
      // Where to start, the first time: the activity at or after this time
      since: z.iso.datetime({ offset: true }).optional(),
      // Where to resume: the `cursor` of the page before
      cursor: z.string().max(200).optional(),
      limit: limitParam(100).default(50),
    })
  ),
  async (c) => {
    const { since, cursor, limit } = c.req.valid('query')
    if (since && cursor) throw new ValidationError('Give since or cursor, not both')
    const page = await new ActivityService(c.get('db')).list({
      viewer: c.get('user'),
      from: cursor ? { cursor } : since ? { since } : undefined,
      limit,
    })
    // Each reader sees a different feed
    c.header('Cache-Control', 'private, no-store')
    return c.json(page)
  }
)
