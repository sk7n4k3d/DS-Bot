import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  appendTranscript,
  createDictationController,
  type DictationPermission,
  type DictationSpeechBridge,
  type DictationState,
} from './dictation.ts'

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')

const flushMicrotasks = () => new Promise<void>(resolve => setImmediate(resolve))
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function createMockSpeech() {
  const readyListeners = new Set<(requestId: string) => void>()
  const levelListeners = new Set<(event: { requestId: string; level: number }) => void>()
  const starts: {
    requestId: string
    resolve: (value: string | null) => void
    reject: (error: Error) => void
  }[] = []
  let stopCount = 0
  let cancelCount = 0

  const speech: DictationSpeechBridge = {
    isAvailable: async () => true,
    start: (requestId: string) => new Promise<string | null>((resolve, reject) => {
      starts.push({ requestId, resolve, reject })
    }),
    stop: () => {
      stopCount += 1
    },
    cancel: () => {
      cancelCount += 1
    },
    onReady: (listener: (requestId: string) => void) => {
      readyListeners.add(listener)
      return () => {
        readyListeners.delete(listener)
      }
    },
    onLevel: (listener: (event: { requestId: string; level: number }) => void) => {
      levelListeners.add(listener)
      return () => {
        levelListeners.delete(listener)
      }
    },
  }

  return {
    speech,
    starts,
    get stopCount() { return stopCount },
    get cancelCount() { return cancelCount },
    get readyListenerCount() { return readyListeners.size },
    get levelListenerCount() { return levelListeners.size },
    emitReady: (requestId: string) => {
      for (const listener of [...readyListeners]) listener(requestId)
    },
    emitLevel: (requestId: string, level: number) => {
      for (const listener of [...levelListeners]) listener({ requestId, level })
    },
  }
}

function createController(mock: ReturnType<typeof createMockSpeech>, options: {
  transcribe?: (audio: string) => Promise<string>
  onTranscript?: (text: string) => void
  onStateChange?: (state: DictationState) => void
  onLevel?: (level: number) => void
  startingTimeoutMs?: number
  finishingTimeoutMs?: number
  autoStopMs?: number
  requestPermission?: () => Promise<DictationPermission>
} = {}) {
  return createDictationController({
    enabled: true,
    speech: mock.speech,
    requestPermission: options.requestPermission ?? (async (): Promise<DictationPermission> => 'granted'),
    transcribe: options.transcribe ?? (async () => '  spoken text  '),
    onTranscript: options.onTranscript ?? (() => {}),
    onStateChange: options.onStateChange ?? (() => {}),
    onLevel: options.onLevel,
    startingTimeoutMs: options.startingTimeoutMs ?? 100,
    finishingTimeoutMs: options.finishingTimeoutMs ?? 100,
    autoStopMs: options.autoStopMs ?? 100_000,
  })
}

test('hold to speak: begin, ready, release, transcribe, then append', async () => {
  const mock = createMockSpeech()
  const states: DictationState[] = []
  const transcripts: string[] = []
  const levels: number[] = []
  let capturedAudio = ''
  const controller = createController(mock, {
    transcribe: async audio => { capturedAudio = audio; return '  hello world  ' },
    onTranscript: text => transcripts.push(text),
    onStateChange: state => states.push(state),
    onLevel: level => levels.push(level),
  })

  const beginRun = controller.begin()
  await flushMicrotasks()
  assert.equal(controller.state, 'starting')
  assert.equal(controller.isActive(), true)
  assert.equal(mock.starts.length, 1)

  mock.emitReady(mock.starts[0].requestId)
  assert.equal(controller.state, 'listening')
  mock.emitLevel(mock.starts[0].requestId, 0.4)
  assert.deepEqual(levels, [0.4])

  const endRun = controller.end()
  assert.equal(controller.state, 'finishing')
  assert.equal(mock.stopCount, 1)

  mock.starts[0].resolve('QUJD')
  await endRun
  await beginRun
  assert.equal(capturedAudio, 'QUJD')
  assert.equal(controller.state, 'idle')
  assert.equal(controller.isActive(), false)
  assert.deepEqual(transcripts, ['hello world'])
  assert.equal(states.at(-1), 'idle')
})

test('a text-free transcript reports no speech and does not change the draft', async () => {
  const mock = createMockSpeech()
  const transcripts: string[] = []
  const controller = createController(mock, { transcribe: async () => '   ', onTranscript: text => transcripts.push(text) })
  const beginRun = controller.begin()
  await flushMicrotasks()
  mock.emitReady(mock.starts[0].requestId)
  const endRun = controller.end()
  mock.starts[0].resolve('QUJD')
  await endRun
  await beginRun
  assert.equal(controller.state, 'no-speech')
  assert.deepEqual(transcripts, [])
})

test('releasing before the microphone is ready cancels instead of sending', async () => {
  const mock = createMockSpeech()
  const transcripts: string[] = []
  const controller = createController(mock, { onTranscript: text => transcripts.push(text) })
  const beginRun = controller.begin()
  await flushMicrotasks()
  assert.equal(controller.state, 'starting')
  await controller.end()
  await beginRun
  assert.equal(controller.state, 'idle')
  assert.equal(mock.cancelCount, 1)
  assert.equal(mock.stopCount, 0)
  assert.equal(mock.readyListenerCount, 0)
  assert.deepEqual(transcripts, [])
})

test('cancel clears timers and listeners and ignores a late recording', async () => {
  const mock = createMockSpeech()
  const transcripts: string[] = []
  const controller = createController(mock, { onTranscript: text => transcripts.push(text) })
  const beginRun = controller.begin()
  await flushMicrotasks()
  mock.emitReady(mock.starts[0].requestId)
  assert.equal(controller.state, 'listening')
  controller.cancel()
  assert.equal(controller.state, 'idle')
  assert.equal(controller.isActive(), false)
  assert.equal(mock.cancelCount, 1)
  assert.equal(mock.readyListenerCount, 0)
  assert.equal(mock.levelListenerCount, 0)

  mock.emitReady(mock.starts[0].requestId)
  mock.starts[0].resolve('stale audio')
  await beginRun
  await wait(30)
  assert.equal(controller.state, 'idle')
  assert.deepEqual(transcripts, [])
})

test('the starting watchdog fails a recording that never becomes ready', async () => {
  const mock = createMockSpeech()
  const controller = createController(mock, { startingTimeoutMs: 25 })
  const run = controller.begin()
  await flushMicrotasks()
  await wait(45)
  assert.equal(controller.state, 'failed')
  assert.equal(controller.isActive(), false)
  assert.equal(mock.cancelCount, 1)

  mock.starts[0].resolve('late audio')
  await run
  assert.equal(controller.state, 'failed')
})

test('hitting the maximum duration ends the recording and transcribes it', async () => {
  const mock = createMockSpeech()
  const transcripts: string[] = []
  const controller = createController(mock, {
    autoStopMs: 20,
    transcribe: async () => 'long answer',
    onTranscript: text => transcripts.push(text),
  })
  const beginRun = controller.begin()
  await flushMicrotasks()
  mock.emitReady(mock.starts[0].requestId)
  await wait(45)
  assert.equal(controller.state, 'finishing')
  assert.equal(mock.stopCount, 1)
  mock.starts[0].resolve('QUJD')
  await wait(10)
  await beginRun
  assert.equal(controller.state, 'idle')
  assert.deepEqual(transcripts, ['long answer'])
})

test('a transcription failure unlocks the composer with failed state', async () => {
  const mock = createMockSpeech()
  const controller = createController(mock, { transcribe: async () => { throw new Error('host said no') } })
  const beginRun = controller.begin()
  await flushMicrotasks()
  mock.emitReady(mock.starts[0].requestId)
  const endRun = controller.end()
  mock.starts[0].resolve('QUJD')
  await endRun
  await beginRun
  assert.equal(controller.state, 'failed')
  assert.equal(controller.isActive(), false)
})

test('a microphone permission refusal never starts the recorder', async () => {
  for (const [permission, expected] of [
    ['denied', 'permission-denied'],
    ['never_ask_again', 'permission-blocked'],
  ] as const) {
    const mock = createMockSpeech()
    const controller = createController(mock, { requestPermission: async () => permission })
    await controller.begin()
    assert.equal(controller.state, expected)
    assert.equal(mock.starts.length, 0)
  }
})

test('dictation appends to the current draft without trimming any typed text', () => {
  assert.equal(appendTranscript('  Draft edited while listening', '  hello world  '), '  Draft edited while listening hello world')
  assert.equal(appendTranscript('Draft\n', 'hello'), 'Draft\nhello')
  assert.equal(appendTranscript('', 'hello'), 'hello')
  assert.equal(appendTranscript('  Draft ', '  '), '  Draft ')
})

test('the composer uses hold-to-speak and the Host speech endpoint', () => {
  const composer = read('./composer.tsx')
  assert.match(composer, /const send = \(\) => \{\s*if \(voice\.isActive\(\)\) return/)
  assert.match(composer, /accessibilityLabel=\{t\('Send'\)\} disabled=\{!ready \|\| dictating\} onPress=\{send\}/)
  assert.match(composer, /t\('Hold to speak'\)/)
  assert.match(composer, /t\('Release to send'\)/)
  assert.match(composer, /t\('Cancel recording'\)/)
  assert.match(composer, /t\('Discard transcript'\)/)
  assert.match(composer, /t\('Switch to keyboard'\)/)
  assert.match(composer, /\/ 2:00/)
  assert.match(composer, /call\('speech-transcribe', \{ audioBase64 \}\)/)
  assert.match(composer, /onPressIn=\{\(\) => \{/)
  assert.match(composer, /onPressOut=\{\(\) => \{ void voice\.end\(\) \}\}/)
  assert.match(composer, /setVoiceTranscript\(transcript\)/)
  assert.match(composer, /sendVoiceTranscript\(transcript\)/)
  assert.match(composer, /t\('Tap to send'\)/)
  assert.match(composer, /voiceAutoSend/)
})

test('the hold bar is a large target and cancels only through an explicit button', () => {
  const composer = read('./composer.tsx')
  assert.match(composer, /holdBar: \{[^}]*minHeight: 72/)
  assert.match(composer, /accessibilityLabel=\{t\('Cancel recording'\)\}/)
  assert.match(composer, /voice\.cancel\(\)/)
  // A pane slide must not cancel the recording: no touch-move tracker, no armed flag.
  assert.doesNotMatch(composer, /onTouchMove/)
  assert.doesNotMatch(composer, /voiceCancelArmed/)
  assert.doesNotMatch(composer, /Slide up to cancel/)
  assert.doesNotMatch(composer, /Release to cancel/)
})

test('leaving the chat or unmounting aborts the recording', () => {
  const hook = read('./use-dictation.ts')
  assert.match(hook, /useFocusEffect\(useCallback\(\(\) => cancel, \[cancel\]\)\)/)
  assert.match(hook, /controller\.cancel\(\)/)
  assert.match(hook, /DeviceEventEmitter\.addListener\('DsBotSpeechReady', listener\)/)
  assert.match(hook, /DeviceEventEmitter\.addListener\('DsBotSpeechLevel', listener\)/)
})

test('the Android speech module records PCM16 at 16 kHz and plays a synthesized WAV', () => {
  const kotlin = read('../../../plugins/android-native/DsBotSpeechModule.kt')
  assert.match(kotlin, /private const val SAMPLE_RATE = 16000/)
  assert.match(kotlin, /AudioRecord\.Builder\(\)/)
  assert.match(kotlin, /setAudioSource\(MediaRecorder\.AudioSource\.MIC\)/)
  assert.match(kotlin, /private const val LEVEL_EVENT = "DsBotSpeechLevel"/)
  assert.match(kotlin, /fun speak\(audioBase64: String, promise: Promise\)/)
  assert.match(kotlin, /fun stopSpeaking\(\)/)
  assert.match(kotlin, /private fun wavBytes\(pcm: ByteArray\): ByteArray/)
  // No native starting timer: AudioRecord starts synchronously, and a leftover 10 s
  // timer from the SpeechRecognizer days killed every healthy recording at 10 s.
  assert.doesNotMatch(kotlin, /STARTING_TIMEOUT_MS/)
  assert.doesNotMatch(kotlin, /scheduleTimeout/)
  assert.ok(!kotlin.includes('SpeechRecognizer'), 'Android recognizer must not be used')
})
