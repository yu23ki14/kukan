/**
 * KUKAN Downloads REST API Routes
 * GET /api/v1/downloads — who downloaded what, row by row (ADR-076). For
 * sysadmins and the users the `download-log-readers` setting names.
 */

import { Hono } from 'hono'
import { z } from 'zod'
import { ForbiddenError, UnauthorizedError } from '@kukan/shared'
import { zValidator, limitParam } from '../middleware/validator'
import { DownloadService, checkDayRange } from '../services/download-service'
import { DOWNLOAD_LOG_READERS_KEY } from '../services/system-setting'
import type { AppContext } from '../context'

export const downloadsRouter = new Hono<{ Variables: AppContext }>()

downloadsRouter.get(
  '/',
  zValidator(
    'query',
    z.object({
      from: z.iso.date(),
      to: z.iso.date(),
      cursor: z.string().max(100).optional(),
      limit: limitParam(5000).default(1000),
    })
  ),
  async (c) => {
    const user = c.get('user')
    if (!user) throw new UnauthorizedError()
    if (
      !user.sysadmin &&
      !(await c.get('settings').getSetting(DOWNLOAD_LOG_READERS_KEY)).includes(user.id)
    ) {
      throw new ForbiddenError('Not a reader of the download log')
    }

    const { from, to, cursor, limit } = c.req.valid('query')
    c.header('Cache-Control', 'private, no-store')
    return c.json(
      await new DownloadService(c.get('db'), c.get('env').TIME_ZONE).listRows(
        checkDayRange({ from, to }),
        cursor,
        limit
      )
    )
  }
)
