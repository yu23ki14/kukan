import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { clientFetch } from '@/lib/client-api'
import { DownloadLogReadersCard } from '../download-log-readers-card'

vi.mock('@/lib/client-api', () => ({
  clientFetch: vi.fn(),
}))

const mockClientFetch = vi.mocked(clientFetch)

function respond(data: unknown) {
  return { ok: true, status: 200, json: async () => data } as Response
}

function putBody() {
  const call = mockClientFetch.mock.calls.find(([, init]) => init?.method === 'PUT')
  return JSON.parse(call![1]!.body as string).value
}

describe('DownloadLogReadersCard', () => {
  beforeEach(() => {
    mockClientFetch.mockReset()
  })

  it('shows the readers by name, and an id no account has any more as such', async () => {
    mockClientFetch
      .mockResolvedValueOnce(respond({ 'download-log-readers': ['u1', 'gone'] }))
      .mockResolvedValueOnce(respond({ items: [{ id: 'u1', name: 'bridge' }] }))
    render(<DownloadLogReadersCard />)

    expect(await screen.findByText('bridge')).toBeInTheDocument()
    expect(screen.getByText('(deleted user gone)')).toBeInTheDocument()
    expect(String(mockClientFetch.mock.calls[1][0])).toContain('id=u1&id=gone')
  })

  it('adds a user by exact name and saves the ids', async () => {
    mockClientFetch.mockResolvedValueOnce(respond({ 'download-log-readers': [] }))
    render(<DownloadLogReadersCard />)
    await screen.findByText('No users named.')

    mockClientFetch.mockResolvedValueOnce(
      respond({
        items: [
          { id: 'u2', name: 'bridge-old' },
          { id: 'u1', name: 'bridge' },
        ],
      })
    )
    fireEvent.change(screen.getByLabelText('User name'), { target: { value: 'bridge' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await screen.findByText('bridge')

    mockClientFetch.mockResolvedValueOnce(respond({ value: ['u1'] }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('status')
    expect(putBody()).toEqual(['u1'])
  })

  it('says so when no user has the name', async () => {
    mockClientFetch.mockResolvedValueOnce(respond({ 'download-log-readers': [] }))
    render(<DownloadLogReadersCard />)
    await screen.findByText('No users named.')

    mockClientFetch.mockResolvedValueOnce(respond({ items: [{ id: 'u2', name: 'bridge-old' }] }))
    fireEvent.change(screen.getByLabelText('User name'), { target: { value: 'bridge' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(await screen.findByText('No user has that name.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })
})
