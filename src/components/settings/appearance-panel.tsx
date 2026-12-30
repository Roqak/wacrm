"use client";

import {
  Bell,
  Check,
  Moon,
  Palette,
  PhoneIncoming,
  Play,
  SunMoon,
  Sun,
  VolumeX,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useMessageSound } from "@/hooks/use-message-sound";
import { useRingtone } from "@/hooks/use-ringtone";
import { RINGTONE_IDS } from "@/lib/ringtones";
import { useTheme } from "@/hooks/use-theme";
import { MODES, THEMES, type Mode, type ThemeId } from "@/lib/themes";
import { cn } from "@/lib/utils";
import { useTranslations } from "next-intl";
import { SettingsPanelHead } from "./settings-panel-head";
import { BrandingCard } from "./branding-card";

/**
 * Appearance panel — light/dark mode, accent colour, the
 * inbound-message sound, the call ringtone, and branding.
 *
 * The first three are device-scoped and save themselves the moment
 * they change: there's no Save button because there's nothing to roll
 * back. Persistence is localStorage, and the boot script in layout.tsx
 * replays the theme and mode before first paint on subsequent loads
 * (the sound preference needs no such replay, since nothing about it
 * is visible).
 *
 * Branding is the odd one out and is treated differently on purpose:
 * it's account-wide, admin-only, and every member sees the result, so
 * it saves explicitly to the database rather than on each keystroke.
 * That's why it sits last, after the personal settings.
 */
export function AppearancePanel() {
  const { theme, setTheme, mode, setMode } = useTheme();
  const sound = useMessageSound();
  const ringtone = useRingtone();
  const t = useTranslations("Settings.appearance");

  return (
    <section className="max-w-3xl animate-in fade-in-50 duration-200">
      <SettingsPanelHead
        title={t("title")}
        description={t("description")}
      />

      <div className="space-y-4">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <SunMoon className="size-4 text-muted-foreground" />
          {t("mode")}
        </h3>

        <div
          role="radiogroup"
          aria-label="Color mode"
          className="grid max-w-md grid-cols-2 gap-3"
        >
          {MODES.map((m) => (
            <ModeCard
              key={m}
              mode={m}
              isActive={m === mode}
              onPick={() => setMode(m)}
            />
          ))}
        </div>
      </div>

      <div className="mt-8 space-y-4">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Palette className="size-4 text-muted-foreground" />
          {t("accentColor")}
        </h3>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {THEMES.map((tObj) => (
            <ThemeCard
              key={tObj.id}
              id={tObj.id}
              name={tObj.name}
              tagline={tObj.tagline}
              swatch={tObj.swatch}
              isActive={tObj.id === theme}
              onPick={() => setTheme(tObj.id)}
            />
          ))}
        </div>
      </div>

      <div className="mt-8 space-y-4">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Bell className="size-4 text-muted-foreground" />
          {t("sound")}
        </h3>

        <div className="flex max-w-2xl items-center justify-between gap-4 rounded-lg border border-border bg-card p-4">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">
              {t("messageSound")}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("messageSoundDesc")}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {/* A preview matters more here than on a visual setting:
                you cannot tell from a switch whether the volume is
                right, or whether the browser has actually let audio
                through yet. Clicking it is also the user gesture that
                unlocks playback. */}
            <Button
              variant="outline"
              size="sm"
              onClick={sound.preview}
              aria-label={t("playSample")}
            >
              <Play className="size-4" />
              {t("playSample")}
            </Button>
            <Switch
              checked={sound.enabled}
              onCheckedChange={sound.setEnabled}
              aria-label={t("messageSound")}
            />
          </div>
        </div>

        <div className="max-w-2xl rounded-lg border border-border bg-card p-4">
          <p className="flex items-center gap-2 text-sm font-medium text-foreground">
            <PhoneIncoming className="size-4 text-muted-foreground" />
            {t("callRingtone")}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("callRingtoneDesc")}
          </p>
          {/* Picking a ringtone plays it, so you hear each choice as
              you go — the click is also the gesture that unlocks audio. */}
          <div
            role="radiogroup"
            aria-label={t("callRingtone")}
            className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3"
          >
            {RINGTONE_IDS.map((id) => {
              const isActive = id === ringtone.ringtone;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={isActive}
                  onClick={() => ringtone.choose(id)}
                  className={cn(
                    "flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-sm transition-colors",
                    isActive
                      ? "border-primary/60 bg-primary/5 ring-2 ring-primary/40"
                      : "border-border hover:bg-muted/40",
                  )}
                >
                  <span className="truncate font-medium text-foreground">
                    {t(`ringtones.${id}`)}
                  </span>
                  {isActive ? (
                    <Check className="size-4 shrink-0 text-primary" />
                  ) : id === "silent" ? (
                    <VolumeX className="size-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <Play className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <p className="max-w-2xl text-xs text-muted-foreground">
          {t("soundGestureHint")}
        </p>
      </div>

      {/* Account-wide, admin-only, and saved explicitly — unlike the
          two device-scoped controls above, which persist themselves to
          localStorage the moment they're clicked. */}
      <BrandingCard />
    </section>
  );
}

function ModeCard({
  mode,
  isActive,
  onPick,
}: {
  mode: Mode;
  isActive: boolean;
  onPick: () => void;
}) {
  const t = useTranslations("Settings.appearance");
  const isLight = mode === "light";
  const Icon = isLight ? Sun : Moon;
  return (
    <button
      type="button"
      role="radio"
      onClick={onPick}
      aria-checked={isActive}
      aria-label={t("useMode", { mode })}
      className={cn(
        "flex items-center gap-3 rounded-lg border bg-card p-4 text-left transition-colors",
        isActive
          ? "border-primary/60 ring-2 ring-primary/40"
          : "border-border hover:border-border hover:bg-muted/40",
      )}
    >
      <span
        aria-hidden
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-muted text-foreground"
      >
        <Icon className="h-4 w-4" />
      </span>
      <span className="flex-1 text-sm font-semibold capitalize text-foreground">
        {mode}
      </span>
      {isActive && (
        <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
          <Check className="h-3 w-3" />
          {t("active")}
        </span>
      )}
    </button>
  );
}

function ThemeCard({
  id,
  name,
  tagline,
  swatch,
  isActive,
  onPick,
}: {
  id: ThemeId;
  name: string;
  tagline: string;
  swatch: string;
  isActive: boolean;
  onPick: () => void;
}) {
  const t = useTranslations("Settings.appearance");
  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={isActive}
      aria-label={t("useTheme", { name })}
      className={cn(
        "flex flex-col gap-3 rounded-lg border bg-card p-4 text-left transition-colors",
        isActive
          ? "border-primary/60 ring-2 ring-primary/40"
          : "border-border hover:border-border hover:bg-muted/40",
      )}
    >
      <div className="flex items-center justify-between">
        <span
          aria-hidden
          className="h-8 w-8 shrink-0 rounded-full"
          style={{
            background: swatch,
            boxShadow: "inset 0 0 0 1px oklch(1 0 0 / 0.15)",
          }}
        />
        {isActive && (
          <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-primary">
            <Check className="h-3 w-3" />
            {t("active")}
          </span>
        )}
      </div>
      <div>
        <div className="text-sm font-semibold text-foreground">{name}</div>
        <div className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {tagline}
        </div>
      </div>
      <div
        className="mt-1 flex h-2 overflow-hidden rounded-full"
        aria-hidden
      >
        <span className="flex-1" style={{ background: swatch }} />
        <span className="w-3 bg-muted-foreground/60" />
        <span className="w-3 bg-muted" />
        <span className="w-3 bg-card" />
      </div>
      <span className="sr-only">Theme id: {id}</span>
    </button>
  );
}
