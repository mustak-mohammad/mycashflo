import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ToastProvider } from '../store/ToastContext'

const RAILWAY_PROD_API_URL = 'https://mycashflo-api-production.up.railway.app/api'
const TEST_OPAQUE_TICKET = 'opaque_csprng_ticket_64_chars_0123456789abcdef'
const TEST_OPAQUE_TICKET_2 = 'opaque_csprng_ticket_refreshed_9876543210fedcba'

async function loadCallsModuleWithApiUrl(viteApiUrl: string | undefined) {
  vi.resetModules()
  if (viteApiUrl === undefined) {
    vi.stubEnv('VITE_API_URL', '')
    Reflect.deleteProperty(import.meta.env, 'VITE_API_URL')
  } else {
    vi.stubEnv('VITE_API_URL', viteApiUrl)
  }

  const [{ default: client }, { callsApi }, { CallHistoryView }] = await Promise.all([
    import('../api/client'),
    import('../api/calls'),
    import('../pages/CallHistoryPage'),
  ])

  return { client, callsApi, CallHistoryView }
}

describe('Frontend Recording Playback Tickets & API URL Resolution', () => {
  let openSpy: ReturnType<typeof vi.spyOn>
  let createObjectURLSpy: ReturnType<typeof vi.spyOn>
  let revokeObjectURLSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    localStorage.clear()
    openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    if (!URL.createObjectURL) {
      Object.defineProperty(URL, 'createObjectURL', {
        writable: true,
        configurable: true,
        value: vi.fn(),
      })
    }
    if (!URL.revokeObjectURL) {
      Object.defineProperty(URL, 'revokeObjectURL', {
        writable: true,
        configurable: true,
        value: vi.fn(),
      })
    }
    createObjectURLSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test-recording')
    revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('resolves Railway production VITE_API_URL for opaque STREAM tickets without JWTs or localStorage reads', async () => {
    // Even if a stored access JWT exists, recording URLs must NEVER embed it
    localStorage.setItem('mcf_access_token', 'sensitive.jwt.credential')
    const { client, callsApi } = await loadCallsModuleWithApiUrl(RAILWAY_PROD_API_URL)

    const postSpy = vi.spyOn(client, 'post').mockResolvedValueOnce({
      data: {
        ticket: TEST_OPAQUE_TICKET,
        scope: 'STREAM',
        isExternal: false,
        url: `/api/calls/call_101/recording/stream?ticket=${TEST_OPAQUE_TICKET}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        expiresInSeconds: 60,
        maxRequests: 100,
      },
    } as any)

    const result = await callsApi.getRecordingPlaybackUrl('call_101', 'STREAM')

    expect(postSpy).toHaveBeenCalledWith('/calls/call_101/recording/playback-ticket', {
      scope: 'STREAM',
    })
    expect(result.isExternal).toBe(false)
    expect(result.url).toBe(
      `${RAILWAY_PROD_API_URL}/calls/call_101/recording/stream?ticket=${TEST_OPAQUE_TICKET}`,
    )
    expect(result.url).not.toContain('sensitive.jwt.credential')
    expect(result.url).not.toContain('token=')
    expect(result.url).not.toContain('/api/api')
  })

  it('falls back to /api when VITE_API_URL is unset and normalizes trailing slashes', async () => {
    const { client, callsApi } = await loadCallsModuleWithApiUrl(undefined)
    expect(client.defaults.baseURL).toBe('/api')

    vi.spyOn(client, 'post').mockResolvedValueOnce({
      data: {
        ticket: TEST_OPAQUE_TICKET,
        scope: 'STREAM',
        isExternal: false,
        url: `/api/calls/call_202/recording/stream?ticket=${TEST_OPAQUE_TICKET}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        expiresInSeconds: 60,
        maxRequests: 100,
      },
    } as any)

    const devTarget = await callsApi.getRecordingPlaybackUrl('call_202', 'STREAM')
    expect(devTarget.url).toBe(`/api/calls/call_202/recording/stream?ticket=${TEST_OPAQUE_TICKET}`)

    const prodWithSlashes = await loadCallsModuleWithApiUrl(`${RAILWAY_PROD_API_URL}///`)
    vi.spyOn(prodWithSlashes.client, 'post').mockResolvedValueOnce({
      data: {
        ticket: TEST_OPAQUE_TICKET,
        scope: 'STREAM',
        isExternal: false,
        url: `/api/calls/call_202/recording/stream?ticket=${TEST_OPAQUE_TICKET}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        expiresInSeconds: 60,
        maxRequests: 100,
      },
    } as any)

    const prodTarget = await prodWithSlashes.callsApi.getRecordingPlaybackUrl('call_202', 'STREAM')
    expect(prodTarget.url).toBe(
      `${RAILWAY_PROD_API_URL}/calls/call_202/recording/stream?ticket=${TEST_OPAQUE_TICKET}`,
    )
  })

  it('uses Bearer-authenticated Axios download first, and uses bounded DOWNLOAD ticket only on fallback', async () => {
    localStorage.setItem('mcf_access_token', 'sensitive.jwt.credential')
    const { client, callsApi } = await loadCallsModuleWithApiUrl(RAILWAY_PROD_API_URL)

    // 1. Primary download succeeds without calling playback-ticket
    const getSpy = vi.spyOn(client, 'get')
      .mockResolvedValueOnce({
        data: {
          status: 'AVAILABLE',
          url: '/api/calls/call_303/recording/stream',
          downloadUrl: '/api/calls/call_303/recording/download',
        },
      } as any)
      .mockResolvedValueOnce({
        data: new Blob(['audio-bytes'], { type: 'audio/webm' }),
        headers: { 'content-type': 'audio/webm' },
      } as any)
    const postSpy = vi.spyOn(client, 'post')
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    await callsApi.downloadRecording('call_303', 'acme')

    expect(getSpy).toHaveBeenNthCalledWith(2, '/calls/call_303/recording/download', {
      responseType: 'blob',
    })
    expect(postSpy).not.toHaveBeenCalled()
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:test-recording')
    })

    // 2. Fallback download requests a DOWNLOAD ticket and opens opaque ticket URL (no JWT)
    getSpy.mockReset()
    getSpy
      .mockResolvedValueOnce({
        data: {
          status: 'AVAILABLE',
          downloadUrl: '/api/calls/call_303/recording/download',
        },
      } as any)
      .mockRejectedValueOnce(new Error('Blob download blocked'))

    postSpy.mockResolvedValueOnce({
      data: {
        ticket: TEST_OPAQUE_TICKET,
        scope: 'DOWNLOAD',
        isExternal: false,
        url: `/api/calls/call_303/recording/download?ticket=${TEST_OPAQUE_TICKET}`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        expiresInSeconds: 60,
        maxRequests: 5,
      },
    } as any)

    await callsApi.downloadRecording('call_303', 'acme')

    expect(postSpy).toHaveBeenCalledWith('/calls/call_303/recording/playback-ticket', {
      scope: 'DOWNLOAD',
    })
    expect(openSpy).toHaveBeenCalledWith(
      `${RAILWAY_PROD_API_URL}/calls/call_303/recording/download?ticket=${TEST_OPAQUE_TICKET}`,
      '_blank',
    )
    expect(openSpy.mock.calls[0]?.[0]).not.toContain('sensitive.jwt.credential')
    expect(openSpy.mock.calls[0]?.[0]).not.toContain('token=')
  })

  it('leaves external presigned recording URLs unchanged without minting local tickets or appending tokens', async () => {
    localStorage.setItem('mcf_access_token', 'sensitive.jwt.credential')
    const { client, callsApi } = await loadCallsModuleWithApiUrl(RAILWAY_PROD_API_URL)
    const externalSignedUrl = 'https://cdn.example-storage.test/recordings/call_404.webm?X-Amz-Signature=sig123'

    const getSpy = vi.spyOn(client, 'get')
      .mockResolvedValueOnce({
        data: {
          status: 'AVAILABLE',
          downloadUrl: externalSignedUrl,
        },
      } as any)
      .mockRejectedValueOnce(new Error('CORS on third-party storage'))
    const postSpy = vi.spyOn(client, 'post')

    await callsApi.downloadRecording('call_404')

    expect(postSpy).not.toHaveBeenCalled()
    expect(getSpy).toHaveBeenNthCalledWith(2, externalSignedUrl, { responseType: 'blob' })
    expect(openSpy).toHaveBeenCalledWith(externalSignedUrl, '_blank')

    postSpy.mockResolvedValueOnce({
      data: {
        ticket: null,
        scope: 'STREAM',
        isExternal: true,
        url: externalSignedUrl,
        expiresAt: null,
        expiresInSeconds: null,
        maxRequests: null,
      },
    } as any)
    const streamTarget = await callsApi.getRecordingPlaybackUrl('call_404', 'STREAM')
    expect(streamTarget.isExternal).toBe(true)
    expect(streamTarget.url).toBe(externalSignedUrl)
    expect(streamTarget.url).not.toContain('token=')
  })

  it('fetches STREAM tickets on demand in CallHistoryView, preserves currentTime on refresh, and caps retries', async () => {
    localStorage.setItem('mcf_access_token', 'sensitive.jwt.credential')
    const { client, CallHistoryView } = await loadCallsModuleWithApiUrl(RAILWAY_PROD_API_URL)

    vi.spyOn(client, 'get').mockResolvedValue({
      data: {
        data: [
          {
            id: 'call_707',
            startedAt: '2026-12-07T10:00:00.000Z',
            duration: 95,
            outcome: 'PROMISE_TO_PAY',
            recordingStatus: 'AVAILABLE',
            customer: { id: 'cust_1', name: 'Acme Traders', phone: '+919999999999' },
            agent: { id: 'agent_1', name: 'Chotu AI' },
          },
        ],
        total: 1,
        page: 1,
        limit: 20,
      },
    } as any)

    const postSpy = vi.spyOn(client, 'post')
      .mockResolvedValueOnce({
        data: {
          ticket: TEST_OPAQUE_TICKET,
          scope: 'STREAM',
          isExternal: false,
          url: `/api/calls/call_707/recording/stream?ticket=${TEST_OPAQUE_TICKET}`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          expiresInSeconds: 60,
          maxRequests: 100,
        },
      } as any)
      .mockResolvedValueOnce({
        data: {
          ticket: TEST_OPAQUE_TICKET_2,
          scope: 'STREAM',
          isExternal: false,
          url: `/api/calls/call_707/recording/stream?ticket=${TEST_OPAQUE_TICKET_2}`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          expiresInSeconds: 60,
          maxRequests: 100,
        },
      } as any)
      .mockResolvedValueOnce({
        data: {
          ticket: 'opaque_third_ticket',
          scope: 'STREAM',
          isExternal: false,
          url: `/api/calls/call_707/recording/stream?ticket=opaque_third_ticket`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          expiresInSeconds: 60,
          maxRequests: 100,
        },
      } as any)

    const user = userEvent.setup()
    const { container } = render(
      <ToastProvider>
        <CallHistoryView hideHeader />
      </ToastProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('Acme Traders')).toBeInTheDocument()
    })

    // On-demand rule: ZERO playback-ticket calls when table loads!
    expect(postSpy).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: /play/i }))

    await waitFor(() => {
      const audioEl = container.querySelector('audio')
      expect(audioEl).not.toBeNull()
      expect(audioEl?.getAttribute('src')).toBe(
        `${RAILWAY_PROD_API_URL}/calls/call_707/recording/stream?ticket=${TEST_OPAQUE_TICKET}`,
      )
      expect(audioEl?.getAttribute('src')).not.toContain('sensitive.jwt.credential')
    })

    expect(postSpy).toHaveBeenCalledTimes(1)

    // Simulate seek position + expired ticket error -> refreshes ticket and restores currentTime
    const audioEl = container.querySelector('audio') as HTMLAudioElement
    Object.defineProperty(audioEl, 'currentTime', { writable: true, configurable: true, value: 42.5 })
    Object.defineProperty(audioEl, 'play', { writable: true, configurable: true, value: vi.fn().mockResolvedValue(undefined) })

    fireEvent.error(audioEl)

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledTimes(2)
      expect(audioEl.getAttribute('src')).toBe(
        `${RAILWAY_PROD_API_URL}/calls/call_707/recording/stream?ticket=${TEST_OPAQUE_TICKET_2}`,
      )
    })

    fireEvent.loadedMetadata(audioEl)
    expect(audioEl.currentTime).toBe(42.5)

    // Retry limit check: 2nd error retries once more, 3rd consecutive error stops without infinite loop
    fireEvent.error(audioEl)
    await waitFor(() => expect(postSpy).toHaveBeenCalledTimes(3))

    fireEvent.error(audioEl)
    await waitFor(() => {
      expect(screen.getByText(/Playback session expired or unavailable/i)).toBeInTheDocument()
    })
    expect(postSpy).toHaveBeenCalledTimes(3)
  })
})
