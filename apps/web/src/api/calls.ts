import client from './client'
import type { CallSession, Paginated } from '../types'

export interface CallListParams {
  page?: number
  limit?: number
  outcome?: string
  customerId?: string
}

export type PlaybackTicketScope = 'STREAM' | 'DOWNLOAD'

export interface PlaybackTicketResponse {
  ticket: string | null
  scope: PlaybackTicketScope
  isExternal: boolean
  url: string
  streamUrl?: string
  downloadUrl?: string
  expiresAt: string | null
  expiresInSeconds: number | null
  maxRequests: number | null
}

export interface ResolvedPlaybackTarget {
  url: string
  expiresAt: number | null
  isExternal: boolean
}

function getApiBaseUrl(): string {
  const envBase = typeof import.meta.env.VITE_API_URL === 'string' ? import.meta.env.VITE_API_URL.trim() : ''
  const rawBase = envBase || client.defaults?.baseURL || '/api'
  return rawBase.replace(/\/+$/, '') || '/api'
}

function normalizeApiPath(path: string): string {
  const withLeadingSlash = path.startsWith('/') ? path : `/${path}`
  const stripped = withLeadingSlash.replace(/^(\/api)+(?=\/|$)/, '')
  return stripped || '/'
}

function resolveApiUrl(path: string): string {
  const trimmed = path.trim()
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed
  }
  const baseUrl = getApiBaseUrl()
  const normalizedPath = normalizeApiPath(trimmed)
  return normalizedPath === '/' ? baseUrl : `${baseUrl}${normalizedPath}`
}

function triggerCsvDownload(data: BlobPart, filename: string) {
  const blob = new Blob([data], { type: 'text/csv;charset=utf-8;' })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', filename)
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

export const callsApi = {
  list: (params?: CallListParams) =>
    client.get<Paginated<CallSession>>('/calls', { params }).then((r) => r.data),

  get: (id: string) =>
    client.get<CallSession>(`/calls/${id}`).then((r) => r.data),

  downloadCsv: async (params?: { outcome?: string; customerId?: string }) => {
    const response = await client.get('/calls/export', { params, responseType: 'blob' })
    triggerCsvDownload(response.data, `call-history-${new Date().toISOString().slice(0, 10)}.csv`)
  },

  createPlaybackTicket: (id: string, scope: PlaybackTicketScope = 'STREAM') =>
    client
      .post<PlaybackTicketResponse>(`/calls/${id}/recording/playback-ticket`, { scope })
      .then((r) => r.data),

  getRecordingPlaybackUrl: async (
    id: string,
    scope: PlaybackTicketScope = 'STREAM',
  ): Promise<ResolvedPlaybackTarget> => {
    const data = await callsApi.createPlaybackTicket(id, scope)
    const rawTarget =
      data.url ||
      (scope === 'DOWNLOAD' ? data.downloadUrl : data.streamUrl) ||
      (data.ticket
        ? `/calls/${id}/recording/${scope === 'DOWNLOAD' ? 'download' : 'stream'}?ticket=${encodeURIComponent(data.ticket)}`
        : `/calls/${id}/recording/${scope === 'DOWNLOAD' ? 'download' : 'stream'}`)

    const resolvedUrl = resolveApiUrl(rawTarget)
    const parsedExpiry = data.expiresAt ? new Date(data.expiresAt).getTime() : null

    return {
      url: resolvedUrl,
      expiresAt: parsedExpiry && Number.isFinite(parsedExpiry) ? parsedExpiry : null,
      isExternal: Boolean(data.isExternal || /^https?:\/\//i.test(rawTarget.trim())),
    }
  },

  getRecording: (id: string) =>
    client
      .get<{
        status: 'AVAILABLE' | 'PROCESSING' | 'FAILED' | 'NONE'
        url?: string
        streamUrl?: string
        downloadUrl?: string
      }>(`/calls/${id}/recording`)
      .then((r) => r.data),

  uploadRecording: async (id: string, audioBlob: Blob) => {
    const formData = new FormData()
    const mimeType = audioBlob.type || 'audio/webm'
    const ext = mimeType.includes('wav') ? 'wav' : mimeType.includes('ogg') ? 'ogg' : 'webm'
    formData.append('file', audioBlob, `call-${id}.${ext}`)
    formData.append('mimeType', mimeType)

    return client
      .post(`/calls/${id}/recording/upload`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      })
      .then((r) => r.data)
  },

  downloadRecording: async (id: string, label?: string) => {
    let data
    try {
      data = await callsApi.getRecording(id)
    } catch (err: any) {
      if (err?.response?.status === 404) {
        throw new Error('No recording is available for this call.')
      }
      throw err
    }

    if (data.status !== 'AVAILABLE' || (!data.url && !data.downloadUrl)) {
      throw new Error(
        data.status === 'PROCESSING'
          ? 'Recording is still processing. Please try again shortly.'
          : data.status === 'FAILED'
            ? 'The recording failed to generate for this call.'
            : 'No recording is available for this call.',
      )
    }
    // If the endpoint starts with /api/, strip it so client baseURL (/api or VITE_API_URL) does not duplicate /api
    const rawEndpoint = (data.downloadUrl || `/calls/${id}/recording/download`).trim()
    const isExternalUrl = /^https?:\/\//i.test(rawEndpoint)
    const downloadEndpoint = isExternalUrl ? rawEndpoint : normalizeApiPath(rawEndpoint)

    const ext = 'webm'
    const filename = `call-recording-${label ?? id}.${ext}`

    try {
      const response = await client.get(downloadEndpoint, { responseType: 'blob' })
      const contentType = typeof response.headers['content-type'] === 'string' ? response.headers['content-type'] : 'audio/webm'
      const blob = new Blob([response.data], { type: contentType })
      const url = window.URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      document.body.appendChild(link)
      link.click()
      setTimeout(() => {
        document.body.removeChild(link)
        window.URL.revokeObjectURL(url)
      }, 100)
    } catch {
      // Fallback: external presigned URL directly, or bounded short-lived DOWNLOAD ticket
      if (isExternalUrl) {
        window.open(downloadEndpoint, '_blank')
        return
      }
      const target = await callsApi.getRecordingPlaybackUrl(id, 'DOWNLOAD')
      window.open(target.url, '_blank')
    }
  },

  create: (data: {
    callSessionId?: string
    customerId?: string
    collectionCaseId?: string
    duration?: number
    outcome?: string
    transcript?: string
    summary?: string
    stage?: string
    metadata?: Record<string, any>
    livekitRoom?: string
    recordingEgressId?: string
  }) => client.post<CallSession>('/calls', data).then((r) => r.data),

  update: (
    id: string,
    data: {
      customerId?: string
      collectionCaseId?: string
      duration?: number
      outcome?: string
      transcript?: string
      summary?: string
      stage?: string
      metadata?: Record<string, any>
      livekitRoom?: string
      recordingEgressId?: string
    },
  ) => client.patch<CallSession>(`/calls/${id}`, data).then((r) => r.data),

  updateOutcome: (id: string, outcome: string, notes?: string) =>
    client.patch<CallSession>(`/calls/${id}/outcome`, { outcome, notes }).then((r) => r.data),

  initiateOutbound: (data: {
    customerId: string
    phone?: string
    collectionCaseId?: string
    reason?: string
  }) => client.post<any>('/calls/outbound/initiate', data).then((r) => r.data),
}

