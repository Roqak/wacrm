// ============================================================
// A ringtone uploaded by the user.
//
// Kept in this browser's IndexedDB, not uploaded anywhere: like the
// built-in ringtone choice it is a preference about this machine's
// speakers. IndexedDB rather than localStorage because audio is too big
// for localStorage's ~5 MB string budget (and base64 would inflate it).
//
// Played through the shared AudioContext (see notification-sound.ts),
// so the same first-click unlock covers it.
// ============================================================

import { getAudioContext } from './notification-sound'

export const MAX_RINGTONE_BYTES = 5 * 1024 * 1024
/** Longer clips are allowed but only this much is kept for ringing. */
export const MAX_RINGTONE_SECONDS = 30

const DB_NAME = 'wacrm'
const STORE = 'ringtones'
const KEY = 'custom'

export interface StoredRingtone {
  name: string
  type: string
  blob: Blob
  savedAt: number
}

export type RingtoneFileProblem = 'type' | 'size' | 'empty'

/** Cheap checks before trying to decode. Pure, so it is unit-tested. */
export function checkRingtoneFile(file: { type: string; size: number; name: string }): RingtoneFileProblem | null {
  if (file.size === 0) return 'empty'
  if (file.size > MAX_RINGTONE_BYTES) return 'size'
  // Some systems report no MIME type for .m4a/.opus; fall back to the extension.
  const looksAudio =
    file.type.startsWith('audio/') ||
    (file.type === '' && /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac|webm)$/i.test(file.name))
  return looksAudio ? null : 'type'
}

/**
 * Gain that brings a clip's loudest sample to `targetPeak`, so a loudly
 * mastered MP3 rings at about the level of the built-in tones. Never
 * amplifies more than 4x, so near-silent noise is not boosted into hiss.
 */
export function normalizingGain(peak: number, targetPeak: number): number {
  if (!(peak > 0)) return 1
  return Math.min(targetPeak / peak, 4)
}

// ------------------------------------------------------------
// IndexedDB
// ------------------------------------------------------------

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'))
      return
    }
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'))
  })
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode)
      const req = run(tx.objectStore(STORE))
      tx.oncomplete = () => resolve(req.result)
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB request failed'))
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB request aborted'))
    })
  } finally {
    db.close()
  }
}

export async function loadCustomRingtone(): Promise<StoredRingtone | null> {
  try {
    const row = await withStore<StoredRingtone | undefined>('readonly', (s) => s.get(KEY))
    return row && row.blob instanceof Blob ? row : null
  } catch {
    return null
  }
}

// ------------------------------------------------------------
// Decoding (cached for the page's lifetime)
// ------------------------------------------------------------

let cached: { savedAt: number; buffer: AudioBuffer; gain: number } | null = null

function peakOf(buffer: AudioBuffer): number {
  let peak = 0
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c)
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i])
      if (v > peak) peak = v
    }
  }
  return peak
}

async function decode(blob: Blob): Promise<AudioBuffer> {
  // Decoding works on a suspended context too, so this succeeds before
  // the first click; only playback waits for the gesture.
  const ctx = getAudioContext()
  if (!ctx) throw new Error('Web Audio unavailable')
  return ctx.decodeAudioData(await blob.arrayBuffer())
}

const TARGET_PEAK = 0.5

async function decoded(row: StoredRingtone) {
  if (cached && cached.savedAt === row.savedAt) return cached
  const buffer = await decode(row.blob)
  cached = { savedAt: row.savedAt, buffer, gain: normalizingGain(peakOf(buffer), TARGET_PEAK) }
  return cached
}

/**
 * Save a file as the custom ringtone. Decodes it first, so a file the
 * browser can't play is refused here rather than failing silently when
 * a call comes in.
 */
export async function saveCustomRingtone(file: File): Promise<StoredRingtone> {
  const problem = checkRingtoneFile(file)
  if (problem) throw new RingtoneFileError(problem)
  let buffer: AudioBuffer
  try {
    buffer = await decode(file)
  } catch {
    throw new RingtoneFileError('decode')
  }
  const row: StoredRingtone = {
    name: file.name,
    type: file.type,
    blob: file,
    savedAt: Date.now(),
  }
  await withStore('readwrite', (s) => s.put(row, KEY))
  cached = { savedAt: row.savedAt, buffer, gain: normalizingGain(peakOf(buffer), TARGET_PEAK) }
  return row
}

export async function deleteCustomRingtone(): Promise<void> {
  cached = null
  try {
    await withStore('readwrite', (s) => s.delete(KEY))
  } catch {
    // Nothing stored, or IndexedDB unavailable — either way it's gone.
  }
}

export class RingtoneFileError extends Error {
  constructor(readonly problem: RingtoneFileProblem | 'decode') {
    super(`ringtone file rejected: ${problem}`)
    this.name = 'RingtoneFileError'
  }
}

// ------------------------------------------------------------
// Playback
// ------------------------------------------------------------

/**
 * Play the custom ringtone. `loop` rings until stopped; otherwise it
 * plays once (capped at `maxSeconds`) for a preview. Resolves to a stop
 * function, or null when there is no playable custom ringtone, so the
 * caller can fall back to a built-in tone.
 */
export async function playCustomRingtone(opts: {
  loop: boolean
  volume?: number
  maxSeconds?: number
}): Promise<(() => void) | null> {
  const row = await loadCustomRingtone()
  if (!row) return null
  const ctx = getAudioContext()
  if (!ctx || ctx.state !== 'running') return () => {}

  let clip: Awaited<ReturnType<typeof decoded>>
  try {
    clip = await decoded(row)
  } catch {
    return null
  }

  const source = ctx.createBufferSource()
  source.buffer = clip.buffer
  const gain = ctx.createGain()
  // `volume` is on the built-in tones' scale (0.25 default ≈ peak 0.5 here).
  gain.gain.value = clip.gain * ((opts.volume ?? 0.25) / 0.25)
  source.connect(gain)
  gain.connect(ctx.destination)

  const clipSeconds = Math.min(clip.buffer.duration, MAX_RINGTONE_SECONDS)
  if (opts.loop) {
    source.loop = true
    source.loopEnd = clipSeconds
  }
  const start = ctx.currentTime
  source.start(start, 0, opts.loop ? undefined : Math.min(clipSeconds, opts.maxSeconds ?? clipSeconds))

  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    // Short fade so stopping mid-clip doesn't pop.
    const now = ctx.currentTime
    gain.gain.cancelScheduledValues(now)
    gain.gain.setValueAtTime(gain.gain.value, now)
    gain.gain.linearRampToValueAtTime(0, now + 0.05)
    try {
      source.stop(now + 0.06)
    } catch {
      // Already finished.
    }
  }
}
