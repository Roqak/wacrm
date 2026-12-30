"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  deleteCustomRingtone,
  loadCustomRingtone,
  playCustomRingtone,
  RingtoneFileError,
  saveCustomRingtone,
  type RingtoneFileProblem,
} from "@/lib/custom-ringtone";
import { primeAudio } from "@/lib/notification-sound";
import {
  currentRingtone,
  DEFAULT_RINGTONE,
  playRingtone,
  RINGTONE_STORAGE_KEY,
  type RingtoneId,
} from "@/lib/ringtones";

/** A preview of an uploaded file plays at most this long. */
const PREVIEW_SECONDS = 6;

export interface UseRingtone {
  ringtone: RingtoneId;
  /** Name of the uploaded file on this device, or null. */
  customName: string | null;
  busy: boolean;
  /** Save the choice for this device and play it once. */
  choose: (id: RingtoneId) => void;
  /** Store a file as the custom ringtone and select it. */
  upload: (file: File) => Promise<RingtoneFileProblem | "decode" | "storage" | null>;
  /** Delete the uploaded file; falls back to the default if it was selected. */
  remove: () => Promise<void>;
}

function persist(id: RingtoneId) {
  try {
    localStorage.setItem(RINGTONE_STORAGE_KEY, id);
  } catch {
    // Private mode: the choice still applies for this page's previews.
  }
}

export function useRingtone(): UseRingtone {
  // Lazy initializer, same as use-message-sound: the value is knowable
  // up front, so no mount-time effect.
  const [ringtone, setRingtone] = useState<RingtoneId>(currentRingtone);
  const [customName, setCustomName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const stopPreview = useRef<(() => void) | null>(null);

  // The file lives in IndexedDB, which is async, so its name arrives
  // after mount.
  useEffect(() => {
    let alive = true;
    void loadCustomRingtone().then((row) => {
      if (alive) setCustomName(row?.name ?? null);
    });
    return () => {
      alive = false;
      stopPreview.current?.();
    };
  }, []);

  const preview = useCallback((id: RingtoneId) => {
    stopPreview.current?.();
    stopPreview.current = null;
    // The click is the user gesture that lets audio play.
    primeAudio();
    if (id !== "custom") {
      playRingtone(id);
      return;
    }
    void playCustomRingtone({ loop: false, maxSeconds: PREVIEW_SECONDS }).then((stop) => {
      stopPreview.current = stop;
    });
  }, []);

  const choose = useCallback(
    (id: RingtoneId) => {
      setRingtone(id);
      persist(id);
      preview(id);
    },
    [preview],
  );

  const upload = useCallback(
    async (file: File) => {
      setBusy(true);
      primeAudio();
      try {
        const row = await saveCustomRingtone(file);
        setCustomName(row.name);
        setRingtone("custom");
        persist("custom");
        preview("custom");
        return null;
      } catch (err) {
        return err instanceof RingtoneFileError ? err.problem : "storage";
      } finally {
        setBusy(false);
      }
    },
    [preview],
  );

  const remove = useCallback(async () => {
    stopPreview.current?.();
    stopPreview.current = null;
    await deleteCustomRingtone();
    setCustomName(null);
    setRingtone((current) => {
      if (current !== "custom") return current;
      persist(DEFAULT_RINGTONE);
      return DEFAULT_RINGTONE;
    });
  }, []);

  return { ringtone, customName, busy, choose, upload, remove };
}
