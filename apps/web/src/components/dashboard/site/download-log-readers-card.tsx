'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { X } from 'lucide-react'
import { Button, Card, CardContent, CardHeader, CardTitle, Input } from '@kukan/ui'
import { clientFetch } from '@/lib/client-api'

const SETTING_KEY = 'download-log-readers'

interface Reader {
  id: string
  /** Null for an id no account has any more */
  name: string | null
}

interface UserRow {
  id: string
  name: string
}

/** The users (ids) the account search finds, by id or by part of a name */
async function findUsers(query: URLSearchParams): Promise<UserRow[]> {
  const res = await clientFetch(`/api/v1/admin/users?${query}`)
  if (!res.ok) return []
  const body: { items: UserRow[] } = await res.json()
  return body.items
}

/**
 * Who besides sysadmins may read who downloaded what (ADR-076). Kept as user
 * ids, shown and added by name. Saved from a signed-in session only.
 */
export function DownloadLogReadersCard() {
  const t = useTranslations('dashboard.adminSite')
  const tc = useTranslations('common')

  const [loaded, setLoaded] = useState(false)
  const [readers, setReaders] = useState<Reader[]>([])
  const [original, setOriginal] = useState('')
  const [name, setName] = useState('')
  const [notFound, setNotFound] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    ;(async () => {
      try {
        const res = await clientFetch('/api/v1/admin/settings')
        if (!res.ok) return
        const data: Record<string, unknown> = await res.json()
        const ids = (data[SETTING_KEY] as string[] | undefined) ?? []
        const query = new URLSearchParams({ limit: '100' })
        for (const id of ids) query.append('id', id)
        const names = new Map(
          (ids.length > 0 ? await findUsers(query) : []).map((u) => [u.id, u.name])
        )
        setReaders(ids.map((id) => ({ id, name: names.get(id) ?? null })))
        setOriginal(JSON.stringify(ids))
        setLoaded(true)
      } catch {
        // ignore — card stays hidden
      }
    })()
  }, [])

  if (!loaded) return null

  const ids = readers.map((r) => r.id)

  async function add() {
    const wanted = name.trim()
    if (!wanted) return
    const found = (await findUsers(new URLSearchParams({ q: wanted, limit: '100' }))).find(
      (u) => u.name === wanted
    )
    if (!found) {
      setNotFound(true)
      return
    }
    setNotFound(false)
    setName('')
    setSaved(false)
    if (!ids.includes(found.id)) setReaders([...readers, { id: found.id, name: found.name }])
  }

  async function save() {
    setSaving(true)
    setSaved(false)
    try {
      const res = await clientFetch(`/api/v1/admin/settings/${SETTING_KEY}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: ids }),
      })
      if (res.ok) {
        setOriginal(JSON.stringify(ids))
        setSaved(true)
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('downloadLogReadersTitle')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">{t('downloadLogReadersDescription')}</p>
        {readers.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('downloadLogReadersNone')}</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {readers.map((reader) => (
              <li key={reader.id} className="flex items-center gap-2 text-sm">
                <span>{reader.name ?? t('downloadLogReadersGone', { id: reader.id })}</span>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('downloadLogReadersRemove', { name: reader.name ?? reader.id })}
                  onClick={() => {
                    setReaders(readers.filter((r) => r.id !== reader.id))
                    setSaved(false)
                  }}
                >
                  <X className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void add()
          }}
        >
          <Input
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              setNotFound(false)
            }}
            placeholder={t('downloadLogReadersPlaceholder')}
            aria-label={t('downloadLogReadersPlaceholder')}
            className="max-w-xs"
          />
          <Button type="submit" variant="outline" disabled={!name.trim()}>
            {t('downloadLogReadersAdd')}
          </Button>
        </form>
        {notFound && <p className="text-sm text-destructive">{t('downloadLogReadersNotFound')}</p>}
        <div className="flex items-center gap-4">
          <Button onClick={save} disabled={saving || JSON.stringify(ids) === original}>
            {tc('save')}
          </Button>
          {saved && (
            <span role="status" className="text-sm text-muted-foreground">
              {t('saved')}
            </span>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
