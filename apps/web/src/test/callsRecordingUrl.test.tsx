import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ToastProvider } from '../store/ToastContext'

const RAILWAY_PROD_API_URL = 'https://mycashflo-api-production.up.railway.app/api'
const TEST_TOKEN = 'fixture-session-credential'
const TEST_TOKEN_SPECIAL = 'fixture+cred/1=2'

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

describe('Frontend API & Recording URL Resolution', () => {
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

  it('uses Railway production VITE_API_URL for stream URLs and Axios baseURL', async () => {
    const { client, callsApi } = await loadCallsModuleWithApiUrl(RAILWAY_PROD_API_URL)

    expect(client.defaults.baseURL).toBe(RAILWAY_PROD_API_URL)
    expect(callsApi.getRecordingStreamUrl('call_101', TEST_TOKEN)).toBe(
      `${RAILWAY_PROD_API_URL}/calls/call_101/recording/stream?token=${encodeURIComponent(TEST_TOKEN)}`,
    )
    expect(callsApi.getRecordingStreamUrl('call_101')).toBe(
      `${RAILWAY_PROD_API_URL}/calls/call_101/recording/stream`,
    )
  })

  it('falls back to /api when VITE_API_URL is unset and preserves Vite dev proxy compatibility', async () => {
    const { client, callsApi } = await loadCallsModuleWithApiUrl(undefined)

    expect(client.defaults.baseURL).toBe('/api')
    expect(callsApi.getRecordingStreamUrl('call_202', TEST_TOKEN)).toBe(
      `/api/calls/call_202/recording/stream?token=${encodeURIComponent(TEST_TOKEN)}`,
    )

    localStorage.setItem('mcf_access_token', TEST_TOKEN)
    const getSpy = vi.spyOn(client, 'get')
      .mockResolvedValueOnce({
        data: {
          status: 'AVAILABLE',
          url: '/api/calls/call_202/recording/stream',
          downloadUrl: '/api/calls/call_202/recording/download',
        },
      } as any)
      .mockResolvedValueOnce({
        data: new Blob(['audio-bytes'], { type: 'audio/webm' }),
        headers: { 'content-type': 'audio/webm' },
      } as any)

    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    await callsApi.downloadRecording('call_202', 'acme')

    expect(getSpy).toHaveBeenNthCalledWith(1, '/calls/call_202/recording')
    expect(getSpy).toHaveBeenNthCalledWith(2, '/calls/call_202/recording/download', {
      responseType: 'blob',
    })
    expect(client.getUri({ url: '/calls/call_202/recording/download' })).toBe(
      '/api/calls/call_202/recording/download',
    )
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).not.toHaveBeenCalled()
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:test-recording')
    })
  })

  it('normalizes trailing slashes in VITE_API_URL for both production and /api bases', async () => {
    const prodWithSlashes = await loadCallsModuleWithApiUrl(`${RAILWAY_PROD_API_URL}///`)
    expect(prodWithSlashes.callsApi.getRecordingStreamUrl('call_303', TEST_TOKEN)).toBe(
      `${RAILWAY_PROD_API_URL}/calls/call_303/recording/stream?token=${encodeURIComponent(TEST_TOKEN)}`,
    )

    const devWithSlash = await loadCallsModuleWithApiUrl('/api/')
    expect(devWithSlash.callsApi.getRecordingStreamUrl('call_303')).toBe(
      '/api/calls/call_303/recording/stream',
    )
  })

  it('prevents duplicated /api/api paths in primary download and fallback window.open URLs', async () => {
    const { client, callsApi } = await loadCallsModuleWithApiUrl(RAILWAY_PROD_API_URL)
    localStorage.setItem('mcf_access_token', TEST_TOKEN_SPECIAL)

    const getSpy = vi.spyOn(client, 'get')
      .mockResolvedValueOnce({
        data: {
          status: 'AVAILABLE',
          downloadUrl: '/api/calls/call_404/recording/download',
        },
      } as any)
      .mockRejectedValueOnce(new Error('Blob download blocked'))

    await callsApi.downloadRecording('call_404', 'acme')

    expect(getSpy).toHaveBeenNthCalledWith(2, '/calls/call_404/recording/download', {
      responseType: 'blob',
    })
    expect(client.getUri({ url: '/calls/call_404/recording/download' })).toBe(
      `${RAILWAY_PROD_API_URL}/calls/call_404/recording/download`,
    )
    expect(openSpy).toHaveBeenCalledWith(
      `${RAILWAY_PROD_API_URL}/calls/call_404/recording/download?token=${encodeURIComponent(TEST_TOKEN_SPECIAL)}`,
      '_blank',
    )
    expect(openSpy.mock.calls[0]?.[0]).not.toContain('/api/api')
  })

  it('uses fallback recording download URL cleanly with dev proxy /api and default download path', async () => {
    const { client, callsApi } = await loadCallsModuleWithApiUrl(undefined)
    localStorage.setItem('mcf_access_token', TEST_TOKEN)

    vi.spyOn(client, 'get')
      .mockResolvedValueOnce({
        data: {
          status: 'AVAILABLE',
          url: '/api/calls/call_505/recording/stream',
        },
      } as any)
      .mockRejectedValueOnce(new Error('Network error'))

    await callsApi.downloadRecording('call_505')

    expect(openSpy).toHaveBeenCalledWith(
      `/api/calls/call_505/recording/download?token=${encodeURIComponent(TEST_TOKEN)}`,
      '_blank',
    )
    expect(openSpy.mock.calls[0]?.[0]).not.toContain('/api/api')
  })

  it('leaves external absolute recording URLs unchanged and never appends access tokens', async () => {
    const { client, callsApi } = await loadCallsModuleWithApiUrl(RAILWAY_PROD_API_URL)
    localStorage.setItem('mcf_access_token', TEST_TOKEN)
    const externalSignedUrl = 'https://cdn.example-storage.test/recordings/call_606.webm?X-Amz-Signature=sig123'

    const getSpy = vi.spyOn(client, 'get')
      .mockResolvedValueOnce({
        data: {
          status: 'AVAILABLE',
          downloadUrl: externalSignedUrl,
        },
      } as any)
      .mockRejectedValueOnce(new Error('CORS on third-party storage'))

    await callsApi.downloadRecording('call_606')

    expect(getSpy).toHaveBeenNthCalledWith(2, externalSignedUrl, {
      responseType: 'blob',
    })
    expect(openSpy).toHaveBeenCalledWith(externalSignedUrl, '_blank')
    const openedUrl = String(openSpy.mock.calls[0]?.[0] ?? '')
    expect(openedUrl).not.toContain(RAILWAY_PROD_API_URL)
    expect(openedUrl).not.toContain('/api')
    expect(openedUrl).not.toContain('token=')
    expect(openedUrl).not.toContain(TEST_TOKEN)
  })

  it('renders CallHistoryView inline and modal <audio> elements with the resolved Railway stream URL', async () => {
    const { client, CallHistoryView } = await loadCallsModuleWithApiUrl(RAILWAY_PROD_API_URL)
    localStorage.setItem('mcf_access_token', TEST_TOKEN)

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

    const user = userEvent.setup()
    const { container } = render(
      <ToastProvider>
        <CallHistoryView hideHeader />
      </ToastProvider>,
    )

    await waitFor(() => {
      expect(screen.getByText('Acme Traders')).toBeInTheDocument()
    })

    const expectedStreamSrc = `${RAILWAY_PROD_API_URL}/calls/call_707/recording/stream?token=${encodeURIComponent(TEST_TOKEN)}`

    await user.click(screen.getByRole('button', { name: /play/i }))
    await waitFor(() => {
      const audioEl = container.querySelector('audio')
      expect(audioEl).not.toBeNull()
      expect(audioEl?.getAttribute('src')).toBe(expectedStreamSrc)
    })

    await user.click(screen.getByRole('button', { name: /call details/i }))
    await waitFor(() => {
      const audioEls = Array.from(container.querySelectorAll('audio'))
      expect(audioEls.length).toBeGreaterThanOrEqual(2)
      audioEls.forEach((audioEl) => {
        expect(audioEl.getAttribute('src')).toBe(expectedStreamSrc)
      })
    })
  })
})
