"use client";

// ============================================================
// Answer WhatsApp calls in the browser (migration 053).
//
// Mounted in the dashboard shell so a call rings wherever the agent is
// in the app, and an answered call survives client-side navigation.
//
// Flow, for a user-initiated call:
//   1. The webhook INSERTs a whatsapp_calls row carrying the customer's
//      SDP offer → realtime → this component rings.
//   2. Answer: mic → RTCPeerConnection(offer) → SDP answer (full ICE
//      gathering; Meta takes no trickle candidates) → POST pre_accept
//      (claims the call server-side) → wait briefly for media → POST
//      accept.
//   3. Hang up → POST terminate. Customer hangs up → Meta's terminate
//      webhook sets `status` on the row → realtime → we tear down.
//
// Other tabs stop ringing when the claim UPDATE (answered_by set) or the
// terminate UPDATE (status set) reaches them. Media flows browser ↔ Meta
// directly; the server never touches audio.
// ============================================================

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Mic, MicOff, Phone, PhoneIncoming, PhoneOff } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { createClient } from "@/lib/supabase/client";
import { playChime } from "@/lib/notification-sound";
import type { WhatsAppCallRow } from "@/types";

/** Meta stops ringing well before this; it only clears rows whose
 *  terminate webhook never arrived. */
const RING_TIMEOUT_MS = 75_000;
const RING_INTERVAL_MS = 1_500;
const ICE_GATHER_TIMEOUT_MS = 3_000;
const MEDIA_CONNECT_TIMEOUT_MS = 5_000;

interface RingingCall {
  row: WhatsAppCallRow;
  callerName: string | null;
  receivedAt: number;
}

interface ActiveCall {
  callId: string;
  callerName: string | null;
  phase: "connecting" | "active";
  startedAt: number | null;
}

class CallActionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function postCallAction(
  callId: string,
  action: "pre_accept" | "accept" | "reject" | "terminate",
  sdp?: string,
) {
  const res = await fetch("/api/whatsapp/calls", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ call_id: callId, action, sdp }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new CallActionError(data.error || `HTTP ${res.status}`, res.status);
  }
}

function isRingable(row: WhatsAppCallRow, accountId: string | null) {
  return (
    row.account_id === accountId &&
    row.direction === "USER_INITIATED" &&
    !!row.sdp_offer &&
    row.status === null &&
    row.answered_by === null
  );
}

/** Resolves once ICE gathering is complete, or after the timeout with
 *  whatever candidates were gathered so far. */
function waitForIceGathering(pc: RTCPeerConnection) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", onChange);
      clearTimeout(timer);
      resolve();
    };
    const onChange = () => {
      if (pc.iceGatheringState === "complete") done();
    };
    const timer = setTimeout(done, ICE_GATHER_TIMEOUT_MS);
    pc.addEventListener("icegatheringstatechange", onChange);
  });
}

/** Resolves when media connects, or after the timeout — accept is sent
 *  either way; a call that never connects is caught by the state
 *  listener. */
function waitForConnected(pc: RTCPeerConnection) {
  if (pc.connectionState === "connected") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      pc.removeEventListener("connectionstatechange", onChange);
      clearTimeout(timer);
      resolve();
    };
    const onChange = () => {
      if (pc.connectionState === "connected" || pc.connectionState === "failed") done();
    };
    const timer = setTimeout(done, MEDIA_CONNECT_TIMEOUT_MS);
    pc.addEventListener("connectionstatechange", onChange);
  });
}

function formatElapsed(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, "0");
  return `${m}:${s}`;
}

export function IncomingCall() {
  const t = useTranslations("Calls");
  const { user, accountId, canSendMessages } = useAuth();
  const userId = user?.id ?? null;

  const [ringing, setRinging] = useState<RingingCall[]>([]);
  const [active, setActive] = useState<ActiveCall | null>(null);
  const [muted, setMuted] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeRef = useRef<ActiveCall | null>(null);
  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  const teardown = useCallback(() => {
    pcRef.current?.close();
    pcRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (audioRef.current) audioRef.current.srcObject = null;
    setActive(null);
    setMuted(false);
  }, []);

  const addRinging = useCallback(async (row: WhatsAppCallRow) => {
    const supabase = createClient();
    let callerName: string | null = null;
    if (row.contact_id) {
      const { data } = await supabase
        .from("contacts")
        .select("name, phone")
        .eq("id", row.contact_id)
        .maybeSingle();
      callerName = data?.name || data?.phone || null;
    }
    setRinging((prev) =>
      prev.some((c) => c.row.call_id === row.call_id)
        ? prev
        : [...prev, { row, callerName, receivedAt: Date.now() }],
    );
  }, []);

  // Realtime: ring on connect, stop on claim/terminate.
  useEffect(() => {
    if (!accountId || !canSendMessages) return;
    const supabase = createClient();
    let cancelled = false;

    // Calls that started ringing before this tab loaded.
    void supabase
      .from("whatsapp_calls")
      .select("*")
      .eq("account_id", accountId)
      .eq("direction", "USER_INITIATED")
      .is("status", null)
      .is("answered_by", null)
      .not("sdp_offer", "is", null)
      .gte("created_at", new Date(Date.now() - RING_TIMEOUT_MS).toISOString())
      .then(({ data }) => {
        if (cancelled) return;
        for (const row of (data ?? []) as WhatsAppCallRow[]) void addRinging(row);
      });

    const channel = supabase
      .channel("incoming-calls")
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "whatsapp_calls" },
        (payload) => {
          const row = payload.new as WhatsAppCallRow;
          if (isRingable(row, accountId)) void addRinging(row);
        },
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "whatsapp_calls" },
        (payload) => {
          const row = payload.new as WhatsAppCallRow;
          if (!isRingable(row, accountId)) {
            setRinging((prev) => prev.filter((c) => c.row.call_id !== row.call_id));
          }
          // The customer (or Meta) ended the call we're on.
          if (row.status !== null && activeRef.current?.callId === row.call_id) {
            teardown();
            toast(t("ended"));
          }
        },
      )
      .subscribe();

    return () => {
      cancelled = true;
      supabase.removeChannel(channel);
    };
  }, [accountId, canSendMessages, addRinging, teardown, t]);

  // Ring sound while something rings and we're not already on a call.
  const shouldRing = ringing.length > 0 && !active;
  useEffect(() => {
    if (!shouldRing) return;
    playChime(0.25);
    const timer = setInterval(() => playChime(0.25), RING_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [shouldRing]);

  // One clock for the call timer and expiring stale rings.
  const needsClock = ringing.length > 0 || active?.phase === "active";
  useEffect(() => {
    if (!needsClock) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      setRinging((prev) => {
        const next = prev.filter((c) => current - c.receivedAt < RING_TIMEOUT_MS);
        return next.length === prev.length ? prev : next;
      });
    }, 1_000);
    return () => clearInterval(timer);
  }, [needsClock]);

  // Closing the tab mid-call: tell Meta, or the customer hears silence
  // until Meta times the call out.
  useEffect(() => {
    if (!active) return;
    const onUnload = () => {
      navigator.sendBeacon(
        "/api/whatsapp/calls",
        new Blob([JSON.stringify({ call_id: active.callId, action: "terminate" })], {
          type: "application/json",
        }),
      );
    };
    window.addEventListener("pagehide", onUnload);
    return () => window.removeEventListener("pagehide", onUnload);
  }, [active]);

  // Unmount (sign-out) mid-call: release media.
  useEffect(() => teardown, [teardown]);

  const answer = useCallback(
    async (call: RingingCall) => {
      if (activeRef.current) return;
      if (typeof RTCPeerConnection === "undefined" || !navigator.mediaDevices) {
        toast.error(t("unsupported"));
        return;
      }
      const callId = call.row.call_id;

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        toast.error(t("micDenied"));
        return;
      }

      setRinging((prev) => prev.filter((c) => c.row.call_id !== callId));
      const pending: ActiveCall = {
        callId,
        callerName: call.callerName,
        phase: "connecting",
        startedAt: null,
      };
      activeRef.current = pending;
      setActive(pending);
      streamRef.current = stream;

      const pc = new RTCPeerConnection({ bundlePolicy: "max-bundle" });
      pcRef.current = pc;
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));
      pc.ontrack = (event) => {
        if (!audioRef.current) return;
        audioRef.current.srcObject = event.streams[0] ?? new MediaStream([event.track]);
        void audioRef.current.play().catch(() => null);
      };

      let claimed = false;
      try {
        await pc.setRemoteDescription({ type: "offer", sdp: call.row.sdp_offer! });
        await pc.setLocalDescription(await pc.createAnswer());
        await waitForIceGathering(pc);
        const sdp = pc.localDescription?.sdp;
        if (!sdp) throw new Error("no local SDP");

        await postCallAction(callId, "pre_accept", sdp);
        claimed = true;
        // Hung up (or ended remotely) while connecting: we hold the
        // claim, so we are the one who must end it with Meta.
        if (pcRef.current !== pc) {
          void postCallAction(callId, "terminate").catch(() => null);
          return;
        }
        await waitForConnected(pc);
        if (pcRef.current !== pc) {
          void postCallAction(callId, "terminate").catch(() => null);
          return;
        }
        await postCallAction(callId, "accept", sdp);
      } catch (err) {
        if (claimed) void postCallAction(callId, "terminate").catch(() => null);
        if (pcRef.current !== pc) return; // already torn down; nothing to report
        teardown();
        if (err instanceof CallActionError && err.status === 409) {
          toast.error(t("takenByTeammate"));
        } else {
          toast.error(
            t("answerFailed", { error: err instanceof Error ? err.message : String(err) }),
          );
        }
        return;
      }

      if (pcRef.current !== pc) return; // ended between accept and here

      pc.onconnectionstatechange = () => {
        if (pcRef.current !== pc) return;
        if (pc.connectionState === "failed") {
          void postCallAction(callId, "terminate").catch(() => null);
          teardown();
          toast.error(t("connectionLost"));
        }
      };
      const started: ActiveCall = { ...pending, phase: "active", startedAt: Date.now() };
      activeRef.current = started;
      setActive(started);
    },
    [t, teardown],
  );

  const decline = useCallback(
    async (call: RingingCall) => {
      setRinging((prev) => prev.filter((c) => c.row.call_id !== call.row.call_id));
      try {
        await postCallAction(call.row.call_id, "reject");
      } catch (err) {
        if (err instanceof CallActionError && err.status === 409) return;
        toast.error(t("actionFailed", { error: err instanceof Error ? err.message : String(err) }));
      }
    },
    [t],
  );

  const hangUp = useCallback(async () => {
    const current = activeRef.current;
    if (!current) return;
    teardown();
    // Still connecting: answer() sees the teardown and ends the call
    // itself once its pre_accept claim lands.
    if (current.phase === "connecting") return;
    try {
      await postCallAction(current.callId, "terminate");
    } catch (err) {
      toast.error(t("actionFailed", { error: err instanceof Error ? err.message : String(err) }));
    }
  }, [t, teardown]);

  const toggleMute = useCallback(() => {
    const next = !muted;
    streamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = !next;
    });
    setMuted(next);
  }, [muted]);

  // The remote-audio sink must exist before ontrack fires, so it renders
  // unconditionally (for agents who can take calls).
  if (!userId || !canSendMessages) return null;

  return (
    <>
      <audio ref={audioRef} autoPlay className="hidden" />
      {(active || ringing.length > 0) && (
        <div className="fixed bottom-4 right-4 z-50 flex w-80 flex-col gap-2">
          {active && (
            <div
              role="status"
              className="rounded-xl border bg-card p-4 text-card-foreground shadow-lg"
            >
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                  <Phone className="h-5 w-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">
                    {active.callerName ?? t("unknownCaller")}
                  </p>
                  <p className="text-sm text-muted-foreground tabular-nums">
                    {active.phase === "connecting"
                      ? t("connecting")
                      : `${t("onCall")} · ${formatElapsed(now - (active.startedAt ?? now))}`}
                  </p>
                </div>
              </div>
              <div className="mt-3 flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="flex-1 gap-2"
                  onClick={toggleMute}
                  disabled={active.phase !== "active"}
                >
                  {muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                  {muted ? t("unmute") : t("mute")}
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  className="flex-1 gap-2"
                  onClick={hangUp}
                >
                  <PhoneOff className="h-4 w-4" />
                  {t("hangUp")}
                </Button>
              </div>
            </div>
          )}
          {ringing.slice(0, 3).map((call) => (
            <div
              key={call.row.call_id}
              role="alertdialog"
              aria-label={t("incomingTitle")}
              className="rounded-xl border bg-card p-4 text-card-foreground shadow-lg"
            >
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 animate-pulse items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                  <PhoneIncoming className="h-5 w-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs text-muted-foreground">{t("incomingTitle")}</p>
                  <p className="truncate font-medium">
                    {call.callerName ?? t("unknownCaller")}
                  </p>
                </div>
              </div>
              <div className="mt-3 flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="flex-1 gap-2"
                  onClick={() => decline(call)}
                >
                  <PhoneOff className="h-4 w-4" />
                  {t("decline")}
                </Button>
                <Button
                  size="sm"
                  className="flex-1 gap-2 bg-emerald-600 text-white hover:bg-emerald-700"
                  onClick={() => answer(call)}
                  disabled={!!active}
                >
                  <Phone className="h-4 w-4" />
                  {t("answer")}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
