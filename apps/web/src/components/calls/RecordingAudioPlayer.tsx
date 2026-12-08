import { useCallback, useEffect, useRef, useState } from 'react'
import { callsApi } from '../../api/calls'
import { extractSafeErrorMessage } from '../../utils/safeError'

const MAX_ERROR_RETRIES = 2
const EXPIRY_REFRESH_BUFFER_MS = 5_000

interface RecordingAudioPlayerProps {
  callId: string
  autoPlay?: boolean
  className?: string
}

export function RecordingAudioPlayer(props: RecordingAudioPlayerProps) {
  return <RecordingAudioPlayerInner key={props.callId} {...props} />
}

function RecordingAudioPlayerInner({
  callId,
  autoPlay = false,
  className = 'h-8 w-full rounded',
}: RecordingAudioPlayerProps) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const mountedRef = useRef(true)
  const pendingSeekRef = useRef<number | null>(null)
  const shouldResumeRef = useRef<boolean>(autoPlay)
  const errorRetriesRef = useRef<number>(0)
  const inFlightRef = useRef<Promise<void> | null>(null)

  const [streamUrl, setStreamUrl] = useState<string | null>(null)
  const [expiresAt, setExpiresAt] = useState<number | null>(null)
  const [isExternal, setIsExternal] = useState<boolean>(false)
  const [loading, setLoading] = useState<boolean>(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const fetchTicket = useCallback(
    async (options?: { preservePosition?: boolean; resumePlayback?: boolean }) => {
      if (inFlightRef.current) {
        return inFlightRef.current
      }

      if (options?.preservePosition && audioRef.current) {
        const current = audioRef.current.currentTime
        if (Number.isFinite(current) && current > 0) {
          pendingSeekRef.current = current
        }
      }
      if (options?.resumePlayback !== undefined) {
        shouldResumeRef.current = options.resumePlayback
      }

      const task = (async () => {
        if (mountedRef.current) {
          setLoading(true)
          setError(null)
        }
        try {
          const result = await callsApi.getRecordingPlaybackUrl(callId, 'STREAM')
          if (!mountedRef.current) return
          setStreamUrl(result.url)
          setExpiresAt(result.expiresAt)
          setIsExternal(result.isExternal)
        } catch (err: unknown) {
          if (!mountedRef.current) return
          setError(extractSafeErrorMessage(err, 'Unable to load call recording playback.'))
        } finally {
          if (mountedRef.current) {
            setLoading(false)
          }
          inFlightRef.current = null
        }
      })()

      inFlightRef.current = task
      return task
    },
    [callId],
  )

  useEffect(() => {
    let active = true
    errorRetriesRef.current = 0
    pendingSeekRef.current = null
    shouldResumeRef.current = autoPlay

    callsApi
      .getRecordingPlaybackUrl(callId, 'STREAM')
      .then((result) => {
        if (!active || !mountedRef.current) return
        setStreamUrl(result.url)
        setExpiresAt(result.expiresAt)
        setIsExternal(result.isExternal)
        setError(null)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!active || !mountedRef.current) return
        setError(extractSafeErrorMessage(err, 'Unable to load call recording playback.'))
        setLoading(false)
      })

    return () => {
      active = false
    }
  }, [callId, autoPlay])

  const isNearExpiry = useCallback(() => {
    if (isExternal || expiresAt === null) return false
    return Date.now() >= expiresAt - EXPIRY_REFRESH_BUFFER_MS
  }, [expiresAt, isExternal])

  const handleProactiveRefresh = useCallback(() => {
    if (!isNearExpiry() || inFlightRef.current) return
    const audio = audioRef.current
    const wasPaused = audio ? audio.paused : true
    void fetchTicket({
      preservePosition: true,
      resumePlayback: !wasPaused || shouldResumeRef.current,
    })
  }, [fetchTicket, isNearExpiry])

  const handleLoadedMetadata = () => {
    const audio = audioRef.current
    if (!audio) return

    if (pendingSeekRef.current !== null && Number.isFinite(pendingSeekRef.current)) {
      const targetTime = pendingSeekRef.current
      pendingSeekRef.current = null
      try {
        audio.currentTime = targetTime
      } catch {
        // Ignore seek errors on streams without duration metadata yet
      }
    }

    if (shouldResumeRef.current) {
      shouldResumeRef.current = false
      const playPromise = audio.play()
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {})
      }
    }
  }

  const handleCanPlay = () => {
    errorRetriesRef.current = 0
  }

  const handleAudioError = () => {
    if (isExternal) {
      setError('Unable to play call recording audio.')
      return
    }

    if (errorRetriesRef.current >= MAX_ERROR_RETRIES) {
      setError('Playback session expired or unavailable. Click Retry to reload.')
      return
    }

    errorRetriesRef.current += 1
    const audio = audioRef.current
    const resume = audio ? !audio.paused : true
    void fetchTicket({ preservePosition: true, resumePlayback: resume })
  }

  if (error) {
    return (
      <div className="flex items-center justify-between gap-2 text-xs text-rose-300 bg-rose-950/40 border border-rose-800/60 rounded px-2.5 py-1.5">
        <span className="truncate">{error}</span>
        <button
          type="button"
          onClick={() => {
            errorRetriesRef.current = 0
            void fetchTicket({ preservePosition: true, resumePlayback: true })
          }}
          className="px-2 py-0.5 rounded bg-rose-800/70 hover:bg-rose-700 text-white text-[11px] font-medium shrink-0 cursor-pointer"
        >
          Retry
        </button>
      </div>
    )
  }

  if (!streamUrl && loading) {
    return (
      <div className="text-[11px] text-slate-400 px-2 py-1">
        Loading secure audio stream…
      </div>
    )
  }

  if (!streamUrl) {
    return null
  }

  return (
    <audio
      ref={audioRef}
      controls
      autoPlay={autoPlay}
      preload="metadata"
      className={className}
      src={streamUrl}
      onPlay={handleProactiveRefresh}
      onSeeking={handleProactiveRefresh}
      onLoadedMetadata={handleLoadedMetadata}
      onCanPlay={handleCanPlay}
      onError={handleAudioError}
    >
      Your browser does not support audio playback.
    </audio>
  )
}
