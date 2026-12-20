import { useEffect, useState } from 'react'
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { t } from '../../ui/i18n.ts'
import { CloseIcon, MicIcon, MicOffIcon, SpeakerIcon, SpeakerOffIcon } from '../../ui/icons.tsx'
import { useTheme, type as typeScale } from '../../ui/tokens.ts'
import type { LiveVoiceState } from './live-voice.ts'

const clock = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`
const IDLE_BARS = [0.06, 0.14, 0.09, 0.2, 0.11, 0.17, 0.08, 0.12, 0.19, 0.1, 0.15, 0.07, 0.16, 0.09, 0.13, 0.2, 0.08, 0.12, 0.18, 0.1, 0.15]

export interface LiveOverlayProps {
  visible: boolean
  state: LiveVoiceState
  level: number
  elapsedMs: number
  micMuted: boolean
  speakerMuted: boolean
  onToggleMic: () => void
  onToggleSpeaker: () => void
  onStop: () => void
}

// The full-screen surface of a live voice call: the waveform field is the whole
// stage, and the chrome is three things only — mute (the trust control, fixed
// spot, slashed mic + label), the clock (proof the line is open), and the red
// end button. Everything else is deliberately not here.
export function LiveOverlay({ visible, state, level, elapsedMs, micMuted, speakerMuted, onToggleMic, onToggleSpeaker, onStop }: LiveOverlayProps) {
  const { p } = useTheme()
  const insets = useSafeAreaInsets()
  const [levels, setLevels] = useState<number[]>([])

  useEffect(() => {
    if (!visible) {
      setLevels([])
      return
    }
    setLevels(prev => [...prev.slice(-(IDLE_BARS.length - 1)), level])
  }, [level, visible])

  const failed = state === 'failed'
  const status = failed
    ? t('Live voice failed.')
    : state === 'starting'
      ? t('Connecting live voice…')
      : micMuted
        ? t('Microphone muted')
        : t('Just talk — the voice answers')
  const bars = levels.length === 0 ? IDLE_BARS : levels

  return (
    <Modal visible={visible} transparent animationType="fade" statusBarTranslucent onRequestClose={onStop}>
      <View style={[styles.root, { backgroundColor: p.main, paddingTop: insets.top + 16, paddingBottom: insets.bottom + 20 }]}>
        <View style={styles.header}>
          <Text style={[typeScale.small, { color: p.ink2 }]}>{t('Live voice')}</Text>
          <Text style={[typeScale.largeTitle, { color: p.ink, fontVariant: ['tabular-nums'] }]}>{clock(elapsedMs)}</Text>
        </View>

        <View style={styles.stage} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <View style={[styles.halo, { borderColor: p.accent, opacity: 0.25 + Math.min(0.45, level * 0.6) }]} />
          <View style={[styles.disc, { backgroundColor: p.accent, opacity: 0.1 + Math.min(0.2, level * 0.2), transform: [{ scale: 0.88 + Math.min(1, level) * 0.24 }] }]} />
          <View style={styles.wave}>
            {bars.map((value, index) => (
              <View key={index} style={[styles.waveBar, { height: 6 + Math.round(Math.min(1, value) * 58), backgroundColor: p.accent }]} />
            ))}
          </View>
        </View>

        <Text accessibilityLiveRegion="polite" style={[typeScale.settingsRow, { color: failed ? p.danger : p.ink2 }]}>{status}</Text>

        <View style={styles.controls}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={micMuted ? t('Unmute microphone') : t('Mute microphone')}
            accessibilityState={{ selected: micMuted }}
            onPress={onToggleMic}
            style={styles.control}
          >
            <View style={[styles.controlButton, { backgroundColor: micMuted ? p.danger : p.hover, borderColor: micMuted ? p.danger : p.line2 }]}>
              {micMuted ? <MicOffIcon size={26} color="#fff" /> : <MicIcon size={26} color={p.ink} />}
            </View>
            <Text style={[typeScale.caption, { color: micMuted ? p.danger : p.ink2 }]}>{micMuted ? t('Unmute') : t('Mute')}</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('Stop live voice')}
            onPress={onStop}
            style={styles.control}
          >
            <View style={[styles.controlButton, styles.endButton, { backgroundColor: p.danger }]}>
              <CloseIcon size={26} color="#fff" />
            </View>
            <Text style={[typeScale.caption, { color: p.ink2 }]}>{t('End')}</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={speakerMuted ? t('Unmute voice') : t('Mute voice')}
            accessibilityState={{ selected: speakerMuted }}
            onPress={onToggleSpeaker}
            style={styles.control}
          >
            <View style={[styles.controlButton, { backgroundColor: speakerMuted ? p.accent : p.hover, borderColor: speakerMuted ? p.accent : p.line2 }]}>
              {speakerMuted ? <SpeakerOffIcon size={26} color={p.accentInk} /> : <SpeakerIcon size={26} color={p.ink} />}
            </View>
            <Text style={[typeScale.caption, { color: speakerMuted ? p.accent : p.ink2 }]}>{speakerMuted ? t('Unmute voice') : t('Mute voice')}</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: 'center', justifyContent: 'space-between' },
  header: { alignItems: 'center', gap: 2 },
  stage: { width: 280, height: 280, alignItems: 'center', justifyContent: 'center' },
  halo: { position: 'absolute', width: 270, height: 270, borderRadius: 135, borderWidth: 1.5 },
  disc: { position: 'absolute', width: 190, height: 190, borderRadius: 95 },
  wave: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 3, height: 70 },
  waveBar: { width: 4, borderRadius: 2 },
  controls: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'center', gap: 32 },
  control: { alignItems: 'center', gap: 6, minWidth: 72 },
  controlButton: { width: 64, height: 64, borderRadius: 32, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
  endButton: { width: 70, height: 70, borderRadius: 35 },
})
