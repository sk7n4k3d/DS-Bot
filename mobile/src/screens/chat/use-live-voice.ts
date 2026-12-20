import { useCallback, useEffect, useRef, useState } from 'react'
import { DeviceEventEmitter, NativeModules, PermissionsAndroid, Platform } from 'react-native'
import {
  createLiveVoiceController,
  type LiveVoiceController,
  type LiveVoiceInfo,
  type LiveVoiceSocket,
  type LiveVoiceState,
} from './live-voice.ts'

type NativeLiveAudio = {
  liveStart(): Promise<boolean>
  liveStop(): void
  livePlay(chunkBase64: string): void
  liveFlush(): void
  liveStopPlayback(): void
}

export function useLiveVoice(fetchInfo: () => Promise<LiveVoiceInfo | null>) {
  const [state, setState] = useState<LiveVoiceState>('idle')
  const fetchRef = useRef(fetchInfo)
  fetchRef.current = fetchInfo
  const mountedRef = useRef(true)
  const captureSubRef = useRef<(() => void) | null>(null)

  const controllerRef = useRef<LiveVoiceController | null>(null)
  if (controllerRef.current === null) {
    const native = Platform.OS === 'android' ? (NativeModules.DsBotSpeech as NativeLiveAudio | undefined) : undefined
    controllerRef.current = createLiveVoiceController({
      enabled: Platform.OS === 'android' && native !== undefined,
      requestPermission: () => PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO),
      fetchInfo: () => fetchRef.current(),
      openSocket: url => new WebSocket(url) as unknown as LiveVoiceSocket,
      capture: {
        start: async onChunk => {
          if (native === undefined) throw new Error('unavailable')
          captureSubRef.current?.()
          const sub = DeviceEventEmitter.addListener('DsBotLiveAudio', (event: { data?: unknown }) => {
            if (typeof event?.data === 'string') onChunk(event.data)
          })
          captureSubRef.current = () => sub.remove()
          const started = await native.liveStart()
          if (!started) throw new Error('unavailable')
        },
        stop: () => {
          captureSubRef.current?.()
          captureSubRef.current = null
          native?.liveStop()
        },
      },
      playback: {
        play: chunk => native?.livePlay(chunk),
        flush: () => native?.liveFlush(),
        stop: () => native?.liveStopPlayback(),
      },
      onStateChange: next => {
        if (mountedRef.current) setState(next)
      },
    })
  }
  const controller = controllerRef.current

  const start = useCallback(() => controller.start(), [controller])
  const stop = useCallback(() => controller.stop(), [controller])
  const isActive = useCallback(() => controller.isActive(), [controller])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      controller.stop()
    }
  }, [controller])

  return { state, start, stop, isActive }
}
