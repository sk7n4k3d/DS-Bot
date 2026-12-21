package io.github.fei2411.dsbot.system

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.common.LifecycleState
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * The phone's half of DS Bot's server-side voice stack.
 *
 * Voice input records a canonical 16 kHz mono PCM16 WAV and gives its base64 to JS,
 * which sends it to the Host's speech controller (speech-transcribe). Read-aloud gets
 * WAV bytes from the Host's text-to-speech service (speech-synthesize) and plays them.
 * No Android speech recognizer is involved: the Host's own models do the work.
 */
class DsBotSpeechModule(private val context: ReactApplicationContext) :
  ReactContextBaseJavaModule(context), LifecycleEventListener {
  companion object {
    const val NAME = "DsBotSpeech"
    private const val READY_EVENT = "DsBotSpeechReady"
    private const val LEVEL_EVENT = "DsBotSpeechLevel"
    private const val SAMPLE_RATE = 16000
    private const val CHANNEL = AudioFormat.CHANNEL_IN_MONO
    private const val ENCODING = AudioFormat.ENCODING_PCM_16BIT
    private const val MAX_DURATION_MS = 120_000L
    private const val LEVEL_INTERVAL_MS = 90L
    private const val READ_BUFFER_BYTES = 3200
    private const val LIVE_EVENT = "DsBotLiveAudio"
    private const val LIVE_SAMPLE_RATE = 24000
    private const val LIVE_CHUNK_BYTES = 4800
    // VOICE_COMMUNICATION : source VoIP → la chaîne AEC/NS du téléphone peut agir.
    private const val LIVE_AUDIO_SOURCE = MediaRecorder.AudioSource.VOICE_COMMUNICATION
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var session: Session? = null
  private var player: MediaPlayer? = null
  private var liveRecorder: AudioRecord? = null
  private var liveThread: Thread? = null
  private var liveTrack: AudioTrack? = null
  @Volatile private var liveRecording = false
  // Effets audio du mode vocal (AEC/NS) et l'état du AudioManager avant l'appel.
  private var liveAec: AcousticEchoCanceler? = null
  private var liveNoise: NoiseSuppressor? = null
  private var liveAudioManager: AudioManager? = null
  private var livePrevMode: Int? = null
  private var livePrevSpeaker: Boolean? = null

  init {
    context.addLifecycleEventListener(this)
  }

  override fun getName(): String = NAME

  private fun onMainThread(action: () -> Unit) {
    if (UiThreadUtil.isOnUiThread()) action() else UiThreadUtil.runOnUiThread { action() }
  }

  @ReactMethod
  fun isAvailable(promise: Promise) = onMainThread {
    promise.resolve(true)
  }

  @ReactMethod
  fun start(requestId: String, promise: Promise) = onMainThread {
    if (context.lifecycleState != LifecycleState.RESUMED) {
      promise.resolve(null)
      return@onMainThread
    }
    if (session != null) {
      promise.reject("failed", "Voice recording is already running")
      return@onMainThread
    }
    val next = Session(requestId, promise)
    session = next
    next.begin()
  }

  @ReactMethod
  fun stop() = onMainThread {
    session?.stop()
  }

  @ReactMethod
  fun cancel() = onMainThread {
    session?.cancelSession()
  }

  /** Play a Host-synthesized WAV (base64). Resolves true when playback finishes. */
  @ReactMethod
  fun speak(audioBase64: String, promise: Promise) = onMainThread {
    stopPlayer()
    if (audioBase64.isEmpty()) {
      promise.reject("failed", "No audio to play")
      return@onMainThread
    }
    val file = File(context.cacheDir, "dsbot-speech-${SystemClock.elapsedRealtime()}.wav")
    try {
      file.writeBytes(Base64.decode(audioBase64, Base64.DEFAULT))
      val mp = MediaPlayer()
      mp.setDataSource(file.absolutePath)
      mp.setOnCompletionListener {
        if (player === it) player = null
        runCatching { it.release() }
        runCatching { file.delete() }
        promise.resolve(true)
      }
      mp.setOnErrorListener { _, what, extra ->
        if (player === mp) player = null
        runCatching { mp.release() }
        runCatching { file.delete() }
        promise.reject("failed", "Audio playback failed ($what/$extra)")
        true
      }
      player = mp
      mp.prepare()
      mp.start()
    } catch (error: Exception) {
      player = null
      runCatching { file.delete() }
      promise.reject("failed", error.message ?: "Audio playback failed", error)
    }
  }

  @ReactMethod
  fun stopSpeaking() = onMainThread {
    stopPlayer()
  }

  private fun stopPlayer() {
    val mp = player
    player = null
    if (mp != null) {
      runCatching { mp.stop() }
      runCatching { mp.release() }
    }
  }

  // Live voice: the DSH realtime voice session. Capture is 24 kHz mono PCM16
  // (the wire format of the dsh-realtime audio route) and playback is a
  // streaming AudioTrack fed by the session's audio frames.
  @ReactMethod
  fun liveStart(promise: Promise) = onMainThread {
    if (liveRecorder != null) {
      promise.reject("failed", "Live voice is already running")
      return@onMainThread
    }
    val minBuffer = AudioRecord.getMinBufferSize(LIVE_SAMPLE_RATE, CHANNEL, ENCODING)
    val bufferSize = if (minBuffer > 0) maxOf(minBuffer * 2, LIVE_CHUNK_BYTES * 4) else 19200
    val record = try {
      AudioRecord.Builder()
        .setAudioSource(LIVE_AUDIO_SOURCE)
        .setAudioFormat(
          AudioFormat.Builder()
            .setEncoding(ENCODING)
            .setSampleRate(LIVE_SAMPLE_RATE)
            .setChannelMask(CHANNEL)
            .build()
        )
        .setBufferSizeInBytes(bufferSize)
        .build()
    } catch (error: Exception) {
      promise.reject(if (error is SecurityException) "permission-denied" else "failed", error.message ?: "Live voice failed")
      return@onMainThread
    }
    // Mode « communication » + haut-parleur : c'est ce que le système exige pour
    // brancher sa chaîne d'écho (AEC) sur la capture et la lecture du mode vocal.
    val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    if (audioManager != null) {
      liveAudioManager = audioManager
      livePrevMode = audioManager.mode
      livePrevSpeaker = audioManager.isSpeakerphoneOn
      runCatching { audioManager.mode = AudioManager.MODE_IN_COMMUNICATION }
      runCatching { audioManager.isSpeakerphoneOn = true }
    }
    if (AcousticEchoCanceler.isAvailable()) {
      liveAec = runCatching { AcousticEchoCanceler.create(record.audioSessionId) }.getOrNull()
      liveAec?.let { runCatching { it.enabled = true } }
    }
    if (NoiseSuppressor.isAvailable()) {
      liveNoise = runCatching { NoiseSuppressor.create(record.audioSessionId) }.getOrNull()
      liveNoise?.let { runCatching { it.enabled = true } }
    }
    try {
      record.startRecording()
    } catch (error: Exception) {
      runCatching { record.release() }
      promise.reject(if (error is SecurityException) "permission-denied" else "failed", error.message ?: "Live voice failed")
      return@onMainThread
    }
    if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
      runCatching { record.release() }
      promise.reject("failed", "Live voice microphone did not start")
      return@onMainThread
    }
    liveRecorder = record
    liveRecording = true
    val thread = Thread {
      val buffer = ByteArray(LIVE_CHUNK_BYTES)
      try {
        while (liveRecording) {
          val read = record.read(buffer, 0, buffer.size)
          if (read <= 0) break
          var sum = 0.0
          var count = 0
          var i = 0
          while (i + 1 < read) {
            val sample = ((buffer[i + 1].toInt() shl 8) or (buffer[i].toInt() and 0xFF)).toShort().toInt()
            sum += sample.toDouble() * sample.toDouble()
            count += 1
            i += 2
          }
          val level = if (count > 0) Math.min(1.0, Math.sqrt(sum / count) / 32768.0 * 8.0) else 0.0
          val base64 = Base64.encodeToString(buffer, 0, read, Base64.NO_WRAP)
          if (context.hasActiveReactInstance()) {
            context.emitDeviceEvent(LIVE_EVENT, Arguments.createMap().apply {
              putString("data", base64)
              putDouble("level", level)
            })
          }
        }
      } catch (_: Exception) {
      }
    }
    liveThread = thread
    thread.start()
    promise.resolve(true)
  }

  @ReactMethod
  fun liveStop() = onMainThread {
    stopLiveCapture()
  }

  private fun stopLiveCapture() {
    liveRecording = false
    val rec = liveRecorder
    liveRecorder = null
    runCatching { rec?.stop() }
    runCatching { rec?.release() }
    liveThread = null
    liveAec?.let { runCatching { it.enabled = false }; runCatching { it.release() } }
    liveAec = null
    liveNoise?.let { runCatching { it.enabled = false }; runCatching { it.release() } }
    liveNoise = null
    val am = liveAudioManager
    liveAudioManager = null
    if (am != null) {
      livePrevMode?.let { runCatching { am.mode = it } }
      livePrevSpeaker?.let { runCatching { am.isSpeakerphoneOn = it } }
    }
    livePrevMode = null
    livePrevSpeaker = null
  }

  @ReactMethod
  fun livePlay(chunkBase64: String) {
    val bytes = try { Base64.decode(chunkBase64, Base64.DEFAULT) } catch (_: Exception) { return }
    val track = liveTrack ?: createLiveTrack() ?: return
    try { track.write(bytes, 0, bytes.size) } catch (_: Exception) {}
  }

  private fun createLiveTrack(): AudioTrack? {
    val minBuffer = AudioTrack.getMinBufferSize(LIVE_SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
    val bufferSize = if (minBuffer > 0) maxOf(minBuffer * 2, 19200) else 19200
    val track = try {
      AudioTrack.Builder()
        .setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
        )
        .setAudioFormat(
          AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(LIVE_SAMPLE_RATE)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build()
        )
        .setBufferSizeInBytes(bufferSize)
        .setTransferMode(AudioTrack.MODE_STREAM)
        .build()
    } catch (_: Exception) {
      return null
    }
    try { track.play() } catch (_: Exception) { runCatching { track.release() }; return null }
    liveTrack = track
    return track
  }

  @ReactMethod
  fun liveFlush() = onMainThread {
    val track = liveTrack ?: return@onMainThread
    runCatching { track.pause() }
    runCatching { track.flush() }
    runCatching { track.play() }
  }

  @ReactMethod
  fun liveStopPlayback() = onMainThread {
    stopLivePlayback()
  }

  private fun stopLivePlayback() {
    val track = liveTrack
    liveTrack = null
    if (track != null) {
      runCatching { track.stop() }
      runCatching { track.release() }
    }
  }

  override fun onHostResume() = Unit
  override fun onHostPause() {
    session?.cancelSession()
    stopPlayer()
    stopLiveCapture()
    stopLivePlayback()
  }
  override fun onHostDestroy() {
    session?.cancelSession()
    stopPlayer()
    stopLiveCapture()
    stopLivePlayback()
  }

  override fun invalidate() {
    context.removeLifecycleEventListener(this)
    session?.cancelSession()
    stopPlayer()
    stopLiveCapture()
    stopLivePlayback()
    super.invalidate()
  }

  private inner class Session(
    private val requestId: String,
    private val promise: Promise,
  ) {
    private val pcm = ByteArrayOutputStream()
    private var recorder: AudioRecord? = null
    @Volatile private var stopRequested = false
    @Volatile private var cancelled = false
    private var finished = false
    private var lastLevelAt = 0L

    fun begin() {
      val minBuffer = AudioRecord.getMinBufferSize(SAMPLE_RATE, CHANNEL, ENCODING)
      val bufferSize = if (minBuffer > 0) maxOf(minBuffer * 2, 4096) else 6400
      val record = try {
        AudioRecord.Builder()
          .setAudioSource(MediaRecorder.AudioSource.MIC)
          .setAudioFormat(
            AudioFormat.Builder()
              .setEncoding(ENCODING)
              .setSampleRate(SAMPLE_RATE)
              .setChannelMask(CHANNEL)
              .build()
          )
          .setBufferSizeInBytes(bufferSize)
          .build()
      } catch (error: Exception) {
        fail(if (error is SecurityException) "permission-denied" else "failed")
        return
      }
      try {
        record.startRecording()
      } catch (error: Exception) {
        runCatching { record.release() }
        fail(if (error is SecurityException) "permission-denied" else "failed")
        return
      }
      if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
        runCatching { record.release() }
        fail("failed")
        return
      }
      recorder = record
      // AudioRecord is already recording and verified above — there is no asynchronous
      // start left to time out. (A leftover 10 s timer from the old recognizer days
      // failed every healthy recording ten seconds in.)
      if (context.hasActiveReactInstance()) context.emitDeviceEvent(READY_EVENT, requestId)
      Thread { loop(record) }.start()
    }

    private fun loop(record: AudioRecord) {
      val buffer = ByteArray(READ_BUFFER_BYTES)
      val maxBytes = (SAMPLE_RATE * 2 * MAX_DURATION_MS / 1000).toInt()
      try {
        while (!stopRequested) {
          val read = record.read(buffer, 0, buffer.size)
          if (read < 0) {
            fail("failed")
            return
          }
          if (read == 0) continue
          synchronized(pcm) { pcm.write(buffer, 0, read) }
          emitLevel(buffer, read)
          if (pcm.size() >= maxBytes) break
        }
        finish()
      } catch (error: Exception) {
        if (cancelled) finish() else fail("failed")
      }
    }

    fun stop() {
      if (session !== this || stopRequested) return
      stopRequested = true
    }

    fun cancelSession() {
      if (session !== this) return
      cancelled = true
      stopRequested = true
      runCatching { recorder?.stop() }
    }

    private fun finish() {
      val done = synchronized(this) {
        if (finished) return@synchronized false
        finished = true
        true
      }
      if (!done) return
      val record = recorder
      recorder = null
      runCatching { record?.stop() }
      runCatching { record?.release() }
      if (session === this) session = null
      if (cancelled) {
        mainHandler.post { promise.resolve(null) }
        return
      }
      val audio = ByteArrayOutputStream()
      synchronized(pcm) { audio.write(pcm.toByteArray()) }
      val wav = wavBytes(audio.toByteArray())
      val base64 = Base64.encodeToString(wav, Base64.NO_WRAP)
      mainHandler.post { promise.resolve(base64) }
    }

    private fun fail(code: String) {
      val done = synchronized(this) {
        if (finished) return@synchronized false
        finished = true
        true
      }
      if (!done) return
      val record = recorder
      recorder = null
      runCatching { record?.stop() }
      runCatching { record?.release() }
      if (session === this) session = null
      mainHandler.post { promise.reject(code, "Voice recording did not complete") }
    }

    private fun emitLevel(buffer: ByteArray, length: Int) {
      val now = SystemClock.elapsedRealtime()
      if (now - lastLevelAt < LEVEL_INTERVAL_MS) return
      lastLevelAt = now
      var sum = 0.0
      var count = 0
      var i = 0
      while (i + 1 < length) {
        val sample = ((buffer[i + 1].toInt() shl 8) or (buffer[i].toInt() and 0xFF)).toShort().toInt()
        sum += sample.toDouble() * sample.toDouble()
        count += 1
        i += 2
      }
      val rms = if (count > 0) Math.sqrt(sum / count) / 32768.0 else 0.0
      val level = Math.min(1.0, rms * 8.0)
      mainHandler.post {
        if (context.hasActiveReactInstance()) {
          context.emitDeviceEvent(LEVEL_EVENT, Arguments.createMap().apply {
            putString("requestId", requestId)
            putDouble("level", level)
          })
        }
      }
    }
  }

  private fun wavBytes(pcm: ByteArray): ByteArray {
    val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
    header.put("RIFF".toByteArray(Charsets.US_ASCII))
    header.putInt(36 + pcm.size)
    header.put("WAVE".toByteArray(Charsets.US_ASCII))
    header.put("fmt ".toByteArray(Charsets.US_ASCII))
    header.putInt(16)
    header.putShort(1)
    header.putShort(1)
    header.putInt(SAMPLE_RATE)
    header.putInt(SAMPLE_RATE * 2)
    header.putShort(2)
    header.putShort(16)
    header.put("data".toByteArray(Charsets.US_ASCII))
    header.putInt(pcm.size)
    return header.array() + pcm
  }
}
