import { describe, expect, it } from 'vitest'

import { checkRingtoneFile, MAX_RINGTONE_BYTES, normalizingGain } from './custom-ringtone'
import { isRingtoneId, readRingtonePreference, ringtoneIntervalMs } from './ringtones'

const file = (type: string, size: number, name = 'tone.mp3') => ({ type, size, name })

describe('checkRingtoneFile', () => {
  it('accepts audio files within the size limit', () => {
    expect(checkRingtoneFile(file('audio/mpeg', 1000))).toBeNull()
    expect(checkRingtoneFile(file('audio/wav', MAX_RINGTONE_BYTES))).toBeNull()
  })

  it('accepts a missing MIME type when the extension is audio', () => {
    expect(checkRingtoneFile(file('', 1000, 'ring.m4a'))).toBeNull()
    expect(checkRingtoneFile(file('', 1000, 'notes.txt'))).toBe('type')
  })

  it('rejects non-audio, oversized and empty files', () => {
    expect(checkRingtoneFile(file('image/png', 1000, 'a.png'))).toBe('type')
    expect(checkRingtoneFile(file('audio/mpeg', MAX_RINGTONE_BYTES + 1))).toBe('size')
    expect(checkRingtoneFile(file('audio/mpeg', 0))).toBe('empty')
  })
})

describe('normalizingGain', () => {
  it('brings the loudest sample to the target', () => {
    expect(normalizingGain(1, 0.5)).toBe(0.5)
    expect(normalizingGain(0.25, 0.5)).toBe(2)
  })

  it('never boosts more than 4x, and leaves silence alone', () => {
    expect(normalizingGain(0.01, 0.5)).toBe(4)
    expect(normalizingGain(0, 0.5)).toBe(1)
  })
})

describe('custom ringtone preference', () => {
  it('is a valid stored choice that loops itself', () => {
    expect(isRingtoneId('custom')).toBe(true)
    expect(readRingtonePreference('custom')).toBe('custom')
    expect(ringtoneIntervalMs('custom')).toBe(0)
  })
})
