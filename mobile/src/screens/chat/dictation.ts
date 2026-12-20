export type DictationPermission = 'granted' | 'denied' | 'never_ask_again'
export type DictationError = 'permission-denied' | 'permission-blocked' | 'unavailable' | 'no-speech' | 'failed'
export type DictationState = 'idle' | 'requesting' | 'starting' | 'listening' | 'finishing' | DictationError

export const STARTING_TIMEOUT_MS = 10_000
// Transcription goes over the link to the Host's own speech model; allow it more time
// than a local recognizer would need, while still unlocking the composer if it stalls.
export const FINISHING_TIMEOUT_MS = 30_000
// The Host's speech controller accepts at most 120 s of canonical 16 kHz mono PCM16.
export const MAX_RECORDING_MS = 120_000
// Stop just short of the Host limit so an exact-length clip never trips validateWave.
export const AUTO_STOP_MS = 118_000

export interface DictationSpeechBridge {
  isAvailable(): Promise<boolean>
  // Resolves with the recording's base64 WAV once the capture ends, null when cancelled.
  start(requestId: string): Promise<string | null>
  stop(): void
  cancel(): void
  onReady(listener: (requestId: string) => void): () => void
  onLevel(listener: (event: { requestId: string; level: number }) => void): () => void
}

export interface DictationController {
  readonly state: DictationState
  isActive(): boolean
  begin(): Promise<void>
  end(): Promise<void>
  cancel(): void
}

export function appendTranscript(draft: string, transcript: string): string {
  const spoken = transcript.trim()
  if (spoken === '') return draft
  return draft + (draft === '' || /\s$/.test(draft) ? '' : ' ') + spoken
}

function errorState(error: unknown): DictationError | undefined {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'permission-denied' || code === 'unavailable' || code === 'no-speech' || code === 'failed') {
    return code
  }
  return undefined
}

// Hold-to-speak state machine: begin() on press, end() on release. The native side
// owns the microphone and returns one complete WAV; transcribe turns it into text.
export function createDictationController({
  enabled,
  speech,
  requestPermission,
  transcribe,
  onTranscript,
  onStateChange,
  onLevel,
  startingTimeoutMs = STARTING_TIMEOUT_MS,
  finishingTimeoutMs = FINISHING_TIMEOUT_MS,
  autoStopMs = AUTO_STOP_MS,
}: {
  enabled: boolean
  speech: DictationSpeechBridge | undefined
  requestPermission: () => Promise<DictationPermission>
  transcribe: (audioBase64: string, signal: AbortSignal) => Promise<string>
  onTranscript: (text: string) => void
  onStateChange: (state: DictationState) => void
  onLevel?: (level: number) => void
  startingTimeoutMs?: number
  finishingTimeoutMs?: number
  autoStopMs?: number
}): DictationController {
  let state: DictationState = 'idle'
  let active: AbortController | null = null
  let audio: Promise<string | null> | null = null
  let watchdog: ReturnType<typeof setTimeout> | null = null
  let autoStop: ReturnType<typeof setTimeout> | null = null
  let removeReady: (() => void) | null = null
  let removeLevel: (() => void) | null = null
  let nextRequestId = 0

  const clearWatchdog = () => {
    if (watchdog !== null) {
      clearTimeout(watchdog)
      watchdog = null
    }
  }
  const clearAutoStop = () => {
    if (autoStop !== null) {
      clearTimeout(autoStop)
      autoStop = null
    }
  }
  const clearListeners = () => {
    if (removeReady !== null) {
      const off = removeReady
      removeReady = null
      off()
    }
    if (removeLevel !== null) {
      const off = removeLevel
      removeLevel = null
      off()
    }
  }

  const setState = (next: DictationState) => {
    state = next
    onStateChange(next)
  }

  const settle = () => {
    clearWatchdog()
    clearAutoStop()
    clearListeners()
    active = null
    audio = null
    onLevel?.(0)
  }

  const fail = (code: DictationError) => {
    clearWatchdog()
    clearAutoStop()
    clearListeners()
    const request = active
    active = null
    audio = null
    if (request !== null) request.abort()
    speech?.cancel()
    setState(code)
  }

  const armWatchdog = (request: AbortController, ms: number) => {
    clearWatchdog()
    watchdog = setTimeout(() => {
      watchdog = null
      if (active !== request) return
      fail('failed')
    }, ms)
  }

  const cancel = () => {
    clearWatchdog()
    clearAutoStop()
    clearListeners()
    if (active !== null) {
      const request = active
      active = null
      audio = null
      request.abort()
      speech?.cancel()
    }
    onLevel?.(0)
    setState('idle')
  }

  const begin = async () => {
    if (active !== null) return
    if (!enabled) return
    const request = new AbortController()
    active = request
    setState('requesting')
    let available = false
    try {
      available = (await speech?.isAvailable()) ?? false
    } catch {
      available = false
    }
    if (active !== request) return
    if (!available) {
      active = null
      setState('unavailable')
      return
    }
    let permission: DictationPermission = 'denied'
    try {
      permission = await requestPermission()
    } catch {
      permission = 'denied'
    }
    if (active !== request) return
    if (permission !== 'granted') {
      active = null
      setState(permission === 'never_ask_again' ? 'permission-blocked' : 'permission-denied')
      return
    }
    if (speech === undefined) {
      active = null
      setState('unavailable')
      return
    }
    setState('starting')
    const requestId = String(++nextRequestId)
    removeReady = speech.onReady(id => {
      if (id !== requestId || active !== request || state !== 'starting') return
      clearWatchdog()
      setState('listening')
      clearAutoStop()
      autoStop = setTimeout(() => {
        autoStop = null
        if (active === request && state === 'listening') void end()
      }, autoStopMs)
    })
    removeLevel = speech.onLevel(event => {
      if (event.requestId === requestId && active === request) onLevel?.(event.level)
    })
    armWatchdog(request, startingTimeoutMs)
    try {
      audio = speech.start(requestId)
    } catch (error) {
      if (active === request) fail(errorState(error) ?? 'failed')
      return
    }
    audio.catch(error => {
      if (active === request) fail(errorState(error) ?? 'failed')
    })
  }

  const end = async () => {
    if (active === null) return
    if (state !== 'listening') {
      // Released before the microphone was ready: that is a cancel, not a clip.
      cancel()
      return
    }
    const request = active
    setState('finishing')
    clearWatchdog()
    clearAutoStop()
    armWatchdog(request, finishingTimeoutMs)
    try {
      speech?.stop()
    } catch (error) {
      if (active === request) fail(errorState(error) ?? 'failed')
      return
    }
    try {
      const base64 = await audio
      if (active !== request) return
      if (base64 === null) {
        settle()
        setState('idle')
        return
      }
      let text: string
      try {
        text = await transcribe(base64, request.signal)
      } catch (error) {
        if (active === request) fail(errorState(error) ?? 'failed')
        return
      }
      if (active !== request) return
      const spoken = typeof text === 'string' ? text.trim() : ''
      settle()
      if (spoken === '') {
        setState('no-speech')
        return
      }
      onTranscript(spoken)
      setState('idle')
    } catch (error) {
      if (active === request) fail(errorState(error) ?? 'failed')
    }
  }

  return {
    get state() {
      return state
    },
    isActive: () => active !== null,
    begin,
    end,
    cancel,
  }
}
