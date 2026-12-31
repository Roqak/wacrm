import { describe, expect, it } from 'vitest'

import {
  DEFAULT_RINGTONE,
  isRingtoneId,
  readRingtonePreference,
  RINGTONE_IDS,
  ringtoneIntervalMs,
} from './ringtones'

describe('ringtone preference', () => {
  it('defaults to classic when nothing is stored', () => {
    expect(readRingtonePreference(null)).toBe(DEFAULT_RINGTONE)
    expect(DEFAULT_RINGTONE).toBe('classic')
  })

  it('keeps a known ringtone', () => {
    for (const id of RINGTONE_IDS) expect(readRingtonePreference(id)).toBe(id)
  })

  it('falls back to the default for unknown or tampered values', () => {
    expect(readRingtonePreference('')).toBe(DEFAULT_RINGTONE)
    expect(readRingtonePreference('nope')).toBe(DEFAULT_RINGTONE)
    expect(isRingtoneId(42)).toBe(false)
  })

  it('gives every audible ringtone a repeat interval and silent none', () => {
    for (const id of RINGTONE_IDS) {
      if (id === 'silent') expect(ringtoneIntervalMs(id)).toBe(0)
      else expect(ringtoneIntervalMs(id)).toBeGreaterThan(500)
    }
  })
})
