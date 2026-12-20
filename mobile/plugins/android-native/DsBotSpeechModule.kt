package io.github.fei2411.dsbot.system

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaPlayer
import android.media.MediaRecorder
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
    private const val STARTING_TIMEOUT_MS = 10_000L
    private const val SAMPLE_RATE = 16000
    private const val CHANNEL = AudioFormat.CHANNEL_IN_MONO
    private const val ENCODING = AudioFormat.ENCODING_PCM_16BIT
    private const val MAX_DURATION_MS = 120_000L
    private const val LEVEL_INTERVAL_MS = 90L
    private const val READ_BUFFER_BYTES = 3200
  }

  private val mainHandler = Handler(Looper.getMainLooper())
  private var session: Session? = null
  private var player: MediaPlayer? = null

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

  override fun onHostResume() = Unit
  override fun onHostPause() {
    session?.cancelSession()
    stopPlayer()
  }
  override fun onHostDestroy() {
    session?.cancelSession()
    stopPlayer()
  }

  override fun invalidate() {
    context.removeLifecycleEventListener(this)
    session?.cancelSession()
    stopPlayer()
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
    private var timeoutRunnable: Runnable? = null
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
      scheduleTimeout(STARTING_TIMEOUT_MS)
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

    private fun clearTimeout() {
      timeoutRunnable?.let { mainHandler.removeCallbacks(it) }
      timeoutRunnable = null
    }

    private fun scheduleTimeout(delayMs: Long) {
      clearTimeout()
      val runnable = Runnable {
        if (session === this) fail("failed")
      }
      timeoutRunnable = runnable
      mainHandler.postDelayed(runnable, delayMs)
    }

    private fun finish() {
      val done = synchronized(this) {
        if (finished) return@synchronized false
        finished = true
        true
      }
      if (!done) return
      clearTimeout()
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
      clearTimeout()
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
