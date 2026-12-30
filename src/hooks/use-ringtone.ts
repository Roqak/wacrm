"use client";

import { useCallback, useState } from "react";

import { primeAudio } from "@/lib/notification-sound";
import {
  currentRingtone,
  playRingtone,
  RINGTONE_STORAGE_KEY,
  type RingtoneId,
} from "@/lib/ringtones";

export interface UseRingtone {
  ringtone: RingtoneId;
  /** Save the choice for this device and play it once. */
  choose: (id: RingtoneId) => void;
}

export function useRingtone(): UseRingtone {
  // Lazy initializer, same as use-message-sound: the value is knowable
  // up front, so no mount-time effect.
  const [ringtone, setRingtone] = useState<RingtoneId>(currentRingtone);

  const choose = useCallback((id: RingtoneId) => {
    setRingtone(id);
    try {
      localStorage.setItem(RINGTONE_STORAGE_KEY, id);
    } catch {
      // Private mode: the choice still applies for this session's preview.
    }
    // The click is the user gesture that lets audio play.
    primeAudio();
    playRingtone(id);
  }, []);

  return { ringtone, choose };
}
