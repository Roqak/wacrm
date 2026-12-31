"use client";

import { useRef, useState } from "react";
import { Check, Music, PhoneIncoming, Play, Trash2, Upload, VolumeX } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { useRingtone } from "@/hooks/use-ringtone";
import { MAX_RINGTONE_BYTES } from "@/lib/custom-ringtone";
import { RINGTONE_IDS, type RingtoneId } from "@/lib/ringtones";
import { cn } from "@/lib/utils";

/**
 * Incoming-call ringtone: the built-in tones plus one file the user
 * uploads. Everything is device-scoped — the upload stays in this
 * browser (IndexedDB) and is never sent to the server.
 *
 * Picking a ringtone plays it, so you hear each choice as you go; the
 * click is also the gesture that unlocks audio.
 */
export function RingtonePicker() {
  const t = useTranslations("Settings.appearance");
  const ringtone = useRingtone();
  const fileInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    const problem = await ringtone.upload(file);
    if (problem) {
      setError(
        t(`ringtoneUploadError.${problem}`, {
          max: Math.round(MAX_RINGTONE_BYTES / 1024 / 1024),
        }),
      );
    }
    // Let the same file be picked again after a remove.
    if (fileInput.current) fileInput.current.value = "";
  };

  const openPicker = () => fileInput.current?.click();

  return (
    <div className="max-w-2xl rounded-lg border border-border bg-card p-4">
      <p className="flex items-center gap-2 text-sm font-medium text-foreground">
        <PhoneIncoming className="size-4 text-muted-foreground" />
        {t("callRingtone")}
      </p>
      <p className="text-xs text-muted-foreground">{t("callRingtoneDesc")}</p>

      <div
        role="radiogroup"
        aria-label={t("callRingtone")}
        className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3"
      >
        {RINGTONE_IDS.map((id) => (
          <Option
            key={id}
            id={id}
            label={t(`ringtones.${id}`)}
            active={id === ringtone.ringtone}
            onPick={() => ringtone.choose(id)}
          />
        ))}
        {ringtone.customName && (
          <Option
            id="custom"
            label={ringtone.customName}
            active={ringtone.ringtone === "custom"}
            onPick={() => ringtone.choose("custom")}
          />
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <input
          ref={fileInput}
          type="file"
          accept="audio/*"
          className="hidden"
          onChange={(e) => void onFile(e.target.files?.[0])}
        />
        <Button
          variant="outline"
          size="sm"
          onClick={openPicker}
          disabled={ringtone.busy}
        >
          <Upload className="size-4" />
          {ringtone.customName ? t("replaceRingtone") : t("uploadRingtone")}
        </Button>
        {ringtone.customName && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setError(null);
              void ringtone.remove();
            }}
            disabled={ringtone.busy}
          >
            <Trash2 className="size-4" />
            {t("removeRingtone")}
          </Button>
        )}
        <span className="text-xs text-muted-foreground">
          {t("uploadRingtoneHint", {
            max: Math.round(MAX_RINGTONE_BYTES / 1024 / 1024),
          })}
        </span>
      </div>

      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

function Option({
  id,
  label,
  active,
  onPick,
}: {
  id: RingtoneId;
  label: string;
  active: boolean;
  onPick: () => void;
}) {
  const Idle = id === "silent" ? VolumeX : id === "custom" ? Music : Play;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      onClick={onPick}
      title={label}
      className={cn(
        "flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-sm transition-colors",
        active
          ? "border-primary/60 bg-primary/5 ring-2 ring-primary/40"
          : "border-border hover:bg-muted/40",
      )}
    >
      <span className="truncate font-medium text-foreground">{label}</span>
      {active ? (
        <Check className="size-4 shrink-0 text-primary" />
      ) : (
        <Idle className="size-3.5 shrink-0 text-muted-foreground" />
      )}
    </button>
  );
}
