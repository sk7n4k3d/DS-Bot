import type { DictationPermission } from './dictation.ts'

export type LiveVoiceState = 'idle' | 'starting' | 'live' | 'failed'

export interface LiveVoiceInfo {
  readonly url: string
  readonly token: string
}

// The slice of the WebSocket API the controller uses; React Native's WebSocket
// satisfies it, and a test hands in a plain fake.
export interface LiveVoiceSocket {
  binaryType?: string
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: (() => void) | null
  send(data: string | ArrayBuffer): void
  close(): void
}

export interface LiveVoiceController {
  readonly state: LiveVoiceState
  isActive(): boolean
  start(): Promise<void>
  stop(): void
  setMicMuted(muted: boolean): void
  setSpeakerMuted(muted: boolean): void
}

export interface LiveVoiceDeps {
  enabled: boolean
  requestPermission: () => Promise<DictationPermission>
  fetchInfo: () => Promise<LiveVoiceInfo | null>
  openSocket: (url: string) => LiveVoiceSocket
  capture: {
    start: (onChunk: (base64: string) => void) => Promise<void>
    stop: () => void
  }
  playback: {
    play: (base64: string) => void
    flush: () => void
    stop: () => void
  }
  onStateChange: (state: LiveVoiceState) => void
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// Hermes has no Buffer; the WS wire is binary PCM, not JSON, so the bridge's
// base64 strings need a small codec of their own.
export function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    out += ALPHABET[b0 >> 2]
    out += ALPHABET[((b0 & 3) << 4) | (b1 >> 4)]
    out += i + 1 < bytes.length ? ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '='
    out += i + 2 < bytes.length ? ALPHABET[b2 & 63] : '='
  }
  return out
}

export function base64ToBytes(text: string): Uint8Array {
  const clean = text.replace(/[^A-Za-z0-9+/]/g, '')
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4))
  let written = 0
  let buffer = 0
  let bits = 0
  for (const char of clean) {
    const value = ALPHABET.indexOf(char)
    if (value < 0) continue
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[written++] = (buffer >> bits) & 0xff
    }
  }
  return out.subarray(0, written)
}

function bytesOf(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  return null
}

// The live voice is the DSH realtime voice session (dsh-realtime-audio-ws):
// the phone opens its WebSocket, streams 24 kHz PCM16 mic frames, and plays
// what the model sends back. Text frames carry control (`speech.flush`).
export function createLiveVoiceController(deps: LiveVoiceDeps): LiveVoiceController {
  let state: LiveVoiceState = 'idle'
  let socket: LiveVoiceSocket | null = null
  let generation = 0
  let micMuted = false
  let speakerMuted = false

  const setState = (next: LiveVoiceState) => {
    state = next
    deps.onStateChange(next)
  }

  const teardown = () => {
    const current = socket
    socket = null
    if (current !== null) {
      current.onopen = null
      current.onmessage = null
      current.onerror = null
      current.onclose = null
      try { current.close() } catch {}
    }
    deps.capture.stop()
    deps.playback.stop()
  }

  const stop = () => {
    generation += 1
    teardown()
    if (state !== 'idle') setState('idle')
  }

  const start = async (): Promise<void> => {
    if (state === 'starting' || state === 'live') return
    if (!deps.enabled) {
      setState('failed')
      return
    }
    generation += 1
    const run = generation
    micMuted = false
    speakerMuted = false
    setState('starting')
    try {
      const permission = await deps.requestPermission()
      if (run !== generation) return
      if (permission !== 'granted') {
        setState('failed')
        return
      }
      const info = await deps.fetchInfo()
      if (run !== generation) return
      if (info === null) {
        setState('failed')
        return
      }
      const url = `${info.url}${info.url.includes('?') ? '&' : '?'}t=${encodeURIComponent(info.token)}`
      const ws = deps.openSocket(url)
      socket = ws
      ws.binaryType = 'arraybuffer'
      ws.onmessage = event => {
        if (run !== generation) return
        const data = event.data
        if (typeof data === 'string') {
          try {
            const message = JSON.parse(data) as { type?: unknown }
            if (message?.type === 'speech.flush') deps.playback.flush()
          } catch {}
          return
        }
        const bytes = bytesOf(data)
        if (bytes !== null && !speakerMuted) deps.playback.play(bytesToBase64(bytes))
      }
      ws.onerror = () => {
        if (run !== generation) return
        teardown()
        setState('failed')
      }
      ws.onclose = () => {
        if (run !== generation) return
        if (state !== 'failed') {
          teardown()
          setState('idle')
        }
      }
      ws.onopen = () => {
        if (run !== generation) return
        void deps.capture.start(chunk => {
          if (run !== generation || socket !== ws || micMuted) return
          try {
            ws.send(base64ToBytes(chunk).buffer as ArrayBuffer)
          } catch {}
        }).then(() => {
          if (run !== generation) return
          setState('live')
        }).catch(() => {
          if (run !== generation) return
          teardown()
          setState('failed')
        })
      }
    } catch {
      if (run === generation) setState('failed')
    }
  }

  return {
    get state() { return state },
    isActive: () => state === 'starting' || state === 'live',
    start,
    stop,
    setMicMuted: muted => { micMuted = muted },
    setSpeakerMuted: muted => {
      speakerMuted = muted
      if (muted) deps.playback.flush()
    },
  }
}
