// ============================================================
// Incoming-call ringtones.
//
// Synthesized with Web Audio for the same reasons as the message chime
// (see notification-sound.ts): nothing to license, host or fetch, and
// they share its AudioContext, so the first click of the session
// unlocks both.
//
// Device-scoped (localStorage): which sound this machine makes is a
// preference about its speakers, not about the account.
// ============================================================

import { getAudioContext } from './notification-sound'
import { playCustomRingtone } from './custom-ringtone'

export const RINGTONE_STORAGE_KEY = 'wacrm.callRingtone'

/** Built-in choices, in the order the picker shows them. */
export const RINGTONE_IDS = ['classic', 'phone', 'marimba', 'digital', 'gentle', 'silent'] as const
/** `custom` is a file the user uploaded to this browser (custom-ringtone.ts). */
export type RingtoneId = (typeof RINGTONE_IDS)[number] | 'custom'

export const DEFAULT_RINGTONE: RingtoneId = 'classic'

interface Note {
  freq: number
  at: number
  length: number
  type?: OscillatorType
  /** Relative level, for notes that sound together (default 1). */
  gain?: number
}

interface Ringtone {
  /** One ring cycle: played, then repeated every `intervalMs`. */
  notes: Note[]
  intervalMs: number
}

const RINGTONES: Record<Exclude<RingtoneId, 'silent' | 'custom'>, Ringtone> = {
  // The original sound: the message chime's rising fourth, repeated.
  classic: {
    notes: [
      { freq: 660, at: 0, length: 0.12 },
      { freq: 880, at: 0.1, length: 0.18 },
    ],
    intervalMs: 1_500,
  },
  // Two bursts of the 440 + 480 Hz dual tone a landline rings with.
  phone: {
    notes: [
      // Half level each: the two tones add together.
      { freq: 440, at: 0, length: 0.4, gain: 0.5 },
      { freq: 480, at: 0, length: 0.4, gain: 0.5 },
      { freq: 440, at: 0.6, length: 0.4, gain: 0.5 },
      { freq: 480, at: 0.6, length: 0.4, gain: 0.5 },
    ],
    intervalMs: 3_000,
  },
  // A quick rising arpeggio (C E G C), soft triangle tone.
  marimba: {
    notes: [
      { freq: 523.25, at: 0, length: 0.16, type: 'triangle' },
      { freq: 659.25, at: 0.12, length: 0.16, type: 'triangle' },
      { freq: 783.99, at: 0.24, length: 0.16, type: 'triangle' },
      { freq: 1046.5, at: 0.36, length: 0.3, type: 'triangle' },
    ],
    intervalMs: 2_000,
  },
  // Four short electronic beeps.
  digital: {
    notes: [0, 0.12, 0.24, 0.36].map((at) => ({
      freq: 1_000,
      at,
      length: 0.06,
      type: 'square' as const,
    })),
    intervalMs: 1_500,
  },
  // Two long, low notes for a quieter room.
  gentle: {
    notes: [
      { freq: 392, at: 0, length: 0.5 },
      { freq: 523.25, at: 0.45, length: 0.7 },
    ],
    intervalMs: 2_500,
  },
}

export function isRingtoneId(value: unknown): value is RingtoneId {
  return (
    typeof value === 'string' &&
    (value === 'custom' || (RINGTONE_IDS as readonly string[]).includes(value))
  )
}

/** Stored value → ringtone, falling back to the default for anything unknown. */
export function readRingtonePreference(raw: string | null): RingtoneId {
  return isRingtoneId(raw) ? raw : DEFAULT_RINGTONE
}

/** Read the current device preference; safe on the server and in private mode. */
export function currentRingtone(): RingtoneId {
  if (typeof window === 'undefined') return DEFAULT_RINGTONE
  try {
    return readRingtonePreference(localStorage.getItem(RINGTONE_STORAGE_KEY))
  } catch {
    return DEFAULT_RINGTONE
  }
}

/** Repeat interval for a built-in tone; 0 for silent and for a custom file (it loops itself). */
export function ringtoneIntervalMs(id: RingtoneId): number {
  return id === 'silent' || id === 'custom' ? 0 : RINGTONES[id].intervalMs
}

// Scale by waveform so every ringtone sounds about as loud as the
// classic sine (a square wave carries more energy at the same peak).
const TYPE_GAIN: Record<OscillatorType, number> = {
  sine: 1,
  triangle: 0.9,
  square: 0.6,
  sawtooth: 0.4,
  custom: 1,
}

/** Play one cycle of a ringtone. A no-op until audio is unlocked. */
export function playRingtone(id: RingtoneId, volume = 0.25): void {
  if (id === 'silent' || id === 'custom') return
  const ctx = getAudioContext()
  if (!ctx || ctx.state !== 'running') return

  const now = ctx.currentTime
  for (const note of RINGTONES[id].notes) {
    const type = note.type ?? 'sine'
    const peak = volume * TYPE_GAIN[type] * (note.gain ?? 1)
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = type
    osc.frequency.value = note.freq

    // Attack/decay envelope so notes don't click on and off.
    const start = now + note.at
    const end = start + note.length
    gain.gain.setValueAtTime(0, start)
    gain.gain.linearRampToValueAtTime(peak, start + 0.015)
    gain.gain.setValueAtTime(peak, Math.max(start + 0.015, end - 0.08))
    gain.gain.exponentialRampToValueAtTime(0.0001, end)

    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start(start)
    osc.stop(end + 0.02)
  }
}

/**
 * Ring until the returned stop function is called. Reads the device
 * preference when ringing starts, so a change in Settings applies to
 * the next call without a reload. A custom file that is missing or
 * can't be decoded falls back to the default tone rather than silence.
 */
export function startRinging(volume = 0.25): () => void {
  const id = currentRingtone()
  if (id === 'silent') return () => {}
  if (id === 'custom') return startCustomRinging(volume)
  return startBuiltIn(id, volume)
}

function startBuiltIn(id: RingtoneId, volume: number): () => void {
  playRingtone(id, volume)
  const timer = setInterval(() => playRingtone(id, volume), ringtoneIntervalMs(id))
  return () => clearInterval(timer)
}

function startCustomRinging(volume: number): () => void {
  let stop: (() => void) | null = null
  let cancelled = false
  void playCustomRingtone({ loop: true, volume }).then((stopCustom) => {
    const next = stopCustom ?? startBuiltIn(DEFAULT_RINGTONE, volume)
    // Ringing may have ended while the file loaded.
    if (cancelled) next()
    else stop = next
  })
  return () => {
    cancelled = true
    stop?.()
  }
}
