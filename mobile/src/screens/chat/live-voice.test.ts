import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  base64ToBytes,
  bytesToBase64,
  createLiveVoiceController,
  type LiveVoiceSocket,
  type LiveVoiceState,
} from './live-voice.ts'

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
const flush = () => new Promise<void>(resolve => setImmediate(resolve))

class FakeSocket implements LiveVoiceSocket {
  binaryType?: string
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: (() => void) | null = null
  sent: unknown[] = []
  closed = false
  send(data: string | ArrayBuffer) { this.sent.push(data) }
  close() { this.closed = true }
  open() { this.onopen?.() }
  message(data: unknown) { this.onmessage?.({ data }) }
}

function setup(overrides: {
  permission?: 'granted' | 'denied' | 'never_ask_again'
  info?: { url: string; token: string } | null
} = {}) {
  const sock = new FakeSocket()
  const states: LiveVoiceState[] = []
  const played: string[] = []
  let flushed = 0
  let captureStopped = 0
  let chunk: ((base64: string) => void) | undefined
  let openedUrl = ''
  const controller = createLiveVoiceController({
    enabled: true,
    requestPermission: async () => overrides.permission ?? 'granted',
    fetchInfo: async () => (overrides.info === undefined ? { url: 'wss://dsh.sk7.sh/dsh-realtime/audio', token: 'tok' } : overrides.info),
    openSocket: url => { openedUrl = url; return sock },
    capture: { start: async onChunk => { chunk = onChunk }, stop: () => { captureStopped += 1 } },
    playback: { play: b64 => played.push(b64), flush: () => { flushed += 1 }, stop: () => {} },
    onStateChange: next => states.push(next),
  })
  return { controller, sock, states, played, get flushed() { return flushed }, get captureStopped() { return captureStopped }, chunk: () => chunk, openedUrl: () => openedUrl }
}

test('base64 codec round-trips the PCM bytes', () => {
  const bytes = new Uint8Array([0, 1, 2, 3, 254, 255, 128, 64, 7])
  assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes)
  assert.equal(bytesToBase64(new Uint8Array([0, 1, 2, 255])), 'AAEC/w==')
  assert.deepEqual(base64ToBytes('AAEC/w=='), new Uint8Array([0, 1, 2, 255]))
})

test('live voice: connect, stream mic chunks, play returned audio, stop', async () => {
  const h = setup()
  await h.controller.start()
  assert.equal(h.controller.state, 'starting')
  assert.equal(h.openedUrl(), 'wss://dsh.sk7.sh/dsh-realtime/audio?t=tok')
  assert.equal(h.sock.binaryType, 'arraybuffer')

  h.sock.open()
  await flush()
  assert.equal(h.controller.state, 'live')

  h.chunk()?.(bytesToBase64(new Uint8Array([1, 2, 3])))
  assert.equal(h.sock.sent.length, 1)
  assert.deepEqual(new Uint8Array(h.sock.sent[0] as ArrayBuffer), new Uint8Array([1, 2, 3]))

  h.sock.message(new Uint8Array([9, 8, 7]).buffer)
  assert.deepEqual(h.played, [bytesToBase64(new Uint8Array([9, 8, 7]))])
  h.sock.message(JSON.stringify({ type: 'speech.flush' }))
  assert.equal(h.flushed, 1)

  h.controller.stop()
  assert.equal(h.controller.state, 'idle')
  assert.equal(h.sock.closed, true)
  assert.equal(h.captureStopped, 1)
})

test('live voice: a refused permission never fetches the info', async () => {
  const h = setup({ permission: 'denied' })
  await h.controller.start()
  assert.equal(h.controller.state, 'failed')
  assert.equal(h.openedUrl(), '')
})

test('live voice: no info from the host means failed', async () => {
  const h = setup({ info: null })
  await h.controller.start()
  assert.equal(h.controller.state, 'failed')
})

test('live voice: mute the mic stops its frames; muting the voice flushes and skips playback', async () => {
  const h = setup()
  await h.controller.start()
  h.sock.open()
  await flush()

  h.chunk()?.(bytesToBase64(new Uint8Array([1, 2, 3])))
  assert.equal(h.sock.sent.length, 1)
  h.controller.setMicMuted(true)
  h.chunk()?.(bytesToBase64(new Uint8Array([4, 5, 6])))
  assert.equal(h.sock.sent.length, 1)
  h.controller.setMicMuted(false)
  h.chunk()?.(bytesToBase64(new Uint8Array([4, 5, 6])))
  assert.equal(h.sock.sent.length, 2)

  h.controller.setSpeakerMuted(true)
  assert.equal(h.flushed, 1)
  h.sock.message(new Uint8Array([9, 8, 7]).buffer)
  assert.deepEqual(h.played, [])
  h.controller.setSpeakerMuted(false)
  h.sock.message(new Uint8Array([9, 8, 7]).buffer)
  assert.equal(h.played.length, 1)
})

test('the composer wires live voice through the host realtime-info endpoint', () => {
  const composer = read('./composer.tsx')
  assert.match(composer, /useLiveVoice\(/)
  assert.match(composer, /call\('realtime-info', \{\}\)/)
  assert.match(composer, /t\('Start live voice'\)/)
  assert.match(composer, /live\.start\(\)/)
  assert.match(composer, /<LiveOverlay/)
  assert.match(composer, /t\('Live voice'\)/)
})

test('the live overlay is a full-screen surface with mute, clock and end controls', () => {
  const overlay = read('./live-overlay.tsx')
  assert.match(overlay, /<Modal/)
  assert.match(overlay, /t\('Stop live voice'\)/)
  assert.match(overlay, /t\('Mute microphone'\)/)
  assert.match(overlay, /t\('Unmute microphone'\)/)
  assert.match(overlay, /t\('Mute voice'\)/)
  assert.match(overlay, /t\('Unmute voice'\)/)
  assert.match(overlay, /t\('Microphone muted'\)/)
  assert.match(overlay, /clock\(elapsedMs\)/)
})

test('the Android speech module streams 24 kHz PCM16 live capture and playback', () => {
  const kotlin = read('../../../plugins/android-native/DsBotSpeechModule.kt')
  assert.match(kotlin, /private const val LIVE_EVENT = "DsBotLiveAudio"/)
  assert.match(kotlin, /private const val LIVE_SAMPLE_RATE = 24000/)
  assert.match(kotlin, /fun liveStart\(promise: Promise\)/)
  assert.match(kotlin, /fun liveStop\(\)/)
  assert.match(kotlin, /fun livePlay\(chunkBase64: String\)/)
  assert.match(kotlin, /fun liveFlush\(\)/)
  assert.match(kotlin, /AudioTrack\.Builder\(\)/)
  assert.match(kotlin, /putDouble\("level", level\)/)
})

test('the live voice path turns on the echo canceller in communication mode', () => {
  const kotlin = read('../../../plugins/android-native/DsBotSpeechModule.kt')
  assert.match(kotlin, /AcousticEchoCanceler\.isAvailable\(\)/)
  assert.match(kotlin, /AcousticEchoCanceler\.create\(record\.audioSessionId\)/)
  assert.match(kotlin, /NoiseSuppressor\.isAvailable\(\)/)
  assert.match(kotlin, /AudioManager\.MODE_IN_COMMUNICATION/)
  assert.match(kotlin, /LIVE_AUDIO_SOURCE = MediaRecorder\.AudioSource\.VOICE_COMMUNICATION/)
  assert.match(kotlin, /USAGE_VOICE_COMMUNICATION/)
  const plugin = read('../../../plugins/android-native.js')
  assert.match(plugin, /android\.permission\.MODIFY_AUDIO_SETTINGS/)
})
