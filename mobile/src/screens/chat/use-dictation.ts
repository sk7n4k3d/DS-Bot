import { useFocusEffect } from '@react-navigation/native'
import { useCallback, useEffect, useRef, useState } from 'react'
import { DeviceEventEmitter, NativeModules, PermissionsAndroid, Platform } from 'react-native'
import { createDictationController, type DictationController, type DictationState } from './dictation.ts'

type NativeSpeech = {
  isAvailable(): Promise<boolean>
  start(requestId: string): Promise<string | null>
  stop(): void
  cancel(): void
}

export function useDictation(
  onTranscript: (text: string) => void,
  transcribe: (audioBase64: string, signal: AbortSignal) => Promise<string>,
) {
  const [state, setState] = useState<DictationState>('idle')
  const [level, setLevel] = useState(0)
  const [elapsedMs, setElapsedMs] = useState(0)
  const onTranscriptRef = useRef(onTranscript)
  onTranscriptRef.current = onTranscript
  const transcribeRef = useRef(transcribe)
  transcribeRef.current = transcribe
  const mountedRef = useRef(true)

  const controllerRef = useRef<DictationController | null>(null)
  if (controllerRef.current === null) {
    const nativeSpeech = Platform.OS === 'android'
      ? NativeModules.DsBotSpeech as NativeSpeech | undefined
      : undefined
    controllerRef.current = createDictationController({
      enabled: Platform.OS === 'android',
      speech: nativeSpeech === undefined ? undefined : {
        isAvailable: () => nativeSpeech.isAvailable(),
        start: (requestId: string) => nativeSpeech.start(requestId),
        stop: () => nativeSpeech.stop(),
        cancel: () => nativeSpeech.cancel(),
        onReady: (listener: (requestId: string) => void) => {
          const ready = DeviceEventEmitter.addListener('DsBotSpeechReady', listener)
          return () => ready.remove()
        },
        onLevel: (listener: (event: { requestId: string; level: number }) => void) => {
          const levelEvent = DeviceEventEmitter.addListener('DsBotSpeechLevel', listener)
          return () => levelEvent.remove()
        },
      },
      requestPermission: () => PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO),
      transcribe: (audioBase64: string, signal: AbortSignal) => transcribeRef.current(audioBase64, signal),
      onTranscript: (text: string) => onTranscriptRef.current(text),
      onStateChange: (next: DictationState) => {
        if (mountedRef.current) setState(next)
      },
      onLevel: next => {
        if (mountedRef.current) setLevel(next)
      },
    })
  }
  const controller = controllerRef.current

  const cancel = useCallback(() => {
    controller.cancel()
  }, [controller])

  const begin = useCallback(() => controller.begin(), [controller])
  const end = useCallback(() => controller.end(), [controller])
  const isActive = useCallback(() => controller.isActive(), [controller])

  // The recording screen shows 0:15 / 2:00: count from the moment recording starts.
  useEffect(() => {
    if (state !== 'listening') {
      setElapsedMs(0)
      return undefined
    }
    const startedAt = Date.now()
    const timer = setInterval(() => setElapsedMs(Date.now() - startedAt), 200)
    return () => clearInterval(timer)
  }, [state])

  useFocusEffect(useCallback(() => cancel, [cancel]))
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      controller.cancel()
    }
  }, [controller])

  return { state, begin, end, cancel, isActive, level, elapsedMs }
}
