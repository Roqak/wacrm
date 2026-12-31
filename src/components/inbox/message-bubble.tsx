"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import type { Message, MessageReaction } from "@/types";
import {
  Clock,
  Check,
  CheckCheck,
  XCircle,
  MapPin,
  LayoutTemplate,
  CornerDownLeft,
  Sparkles,
  ClipboardCheck,
  PhoneIncoming,
  PhoneOutgoing,
  RotateCw,
} from "lucide-react";
import { format } from "date-fns";
import { ReplyQuote } from "./reply-quote";
import { MessageReactions } from "./message-reactions";
import {
  MediaAudioBubble,
  MediaDocumentBubble,
  MediaImageBubble,
  MediaUnavailable,
  MediaVideoBubble,
} from "./message-media";
import { InteractivePreview } from "@/components/interactive/interactive-preview";
import { LinkifyText } from "@/lib/inbox/linkify-text";
import {
  formatFieldValue,
  humanizeFieldName,
} from "@/lib/whatsapp/wa-flows/definition";
import type { MessageFlowResponse } from "@/types";
import { useTranslations } from "next-intl";

interface MessageBubbleProps {
  message: Message;
  /** Pre-computed quote info for messages that reply to another. */
  reply?: { authorLabel: string; preview: string } | null;
  /**
   * Display name of the teammate who sent this outbound message.
   * The parent resolves it (and decides when to repeat it across a
   * run of consecutive messages) — the bubble just renders what it
   * is handed. Absent means "don't attribute": a solo account, an
   * inbound message, or a send with no recorded sender.
   */
  senderLabel?: string | null;
  reactions?: MessageReaction[];
  onToggleReaction?: (emoji: string) => void;
  /**
   * Opens the thread's media viewer on this message. Only images and videos
   * call it; omitted when the parent renders no viewer, in which case media
   * stays inline and non-clickable.
   */
  onOpenMedia?: (messageId: string) => void;
  /**
   * Re-sends a failed outbound message. Passed only when the message is
   * retryable (saved with its original send request); the bubble then
   * shows a Retry button under the failure reason.
   */
  onRetry?: () => void;
}

/** Meta's 24-hour customer-service window has closed — retrying the same
 *  free-form message can't work, only a template can. */
const META_WINDOW_CLOSED = 131047;
/** The WhatsApp Business account has an unsettled Meta bill. */
const META_PAYMENT_ISSUE = 131042;
/** Reasons longer than this start collapsed to two lines. */
const LONG_REASON = 120;

function FailureNote({
  message,
  onRetry,
  t,
}: {
  message: Message;
  onRetry?: () => void;
  t: ReturnType<typeof useTranslations>;
}) {
  const [expanded, setExpanded] = useState(false);
  const reason = [message.error_title, message.error_details]
    .filter(Boolean)
    .join(" — ");
  const retrying = message.status === "sending";

  // Known codes get a plain-English line; Meta's raw text stays available
  // under "Show details".
  const summary =
    message.error_code === META_WINDOW_CLOSED
      ? t("windowClosed")
      : message.error_code === META_PAYMENT_ISSUE
        ? t(onRetry ? "paymentIssue" : "paymentIssueNoRetry")
        : null;
  const text = summary ?? (reason ? t("notSentReason", { reason }) : t("notSent"));
  const details = summary && reason ? reason : null;
  const collapsible = !summary && reason.length > LONG_REASON;

  return (
    // w-full + min-w-0 keep a long unbroken URL inside the bubble column
    // instead of widening it past the thread edge.
    <div className="mt-1 flex w-full min-w-0 flex-col items-end gap-0.5 text-[11px]">
      {!retrying && (
        <div className="w-full text-right text-red-500 [overflow-wrap:anywhere] dark:text-red-400">
          <span className={cn(collapsible && !expanded && "line-clamp-2")}>
            <LinkifyText text={text} isAgent={false} />
          </span>
          {expanded && details && (
            <span className="mt-0.5 block text-muted-foreground">
              <LinkifyText text={details} isAgent={false} />
            </span>
          )}
        </div>
      )}
      <div className="flex items-center gap-1">
        {!retrying && (collapsible || details) && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="rounded-md px-1.5 py-0.5 text-muted-foreground hover:bg-muted"
          >
            {expanded ? t("showLess") : collapsible ? t("showMore") : t("showDetails")}
          </button>
        )}
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            disabled={retrying}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-primary hover:bg-muted disabled:opacity-60"
          >
            <RotateCw className={cn("h-3 w-3", retrying && "animate-spin")} />
            {retrying ? t("retrying") : t("retry")}
          </button>
        )}
      </div>
    </div>
  );
}

function StatusIcon({ status }: { status: Message["status"] }) {
  switch (status) {
    case "sending":
      return <Clock className="h-3 w-3 text-muted-foreground" />;
    case "sent":
      return <Check className="h-3 w-3 text-muted-foreground" />;
    case "delivered":
      return <CheckCheck className="h-3 w-3 text-muted-foreground" />;
    case "read":
      return <CheckCheck className="h-3 w-3 text-blue-400" />;
    case "failed":
      return <XCircle className="h-3 w-3 text-red-400" />;
    default:
      return null;
  }
}

function MessageContent({
  message,
  t,
  isAgent,
  onOpenMedia,
}: {
  message: Message;
  t: ReturnType<typeof useTranslations>;
  /** Outbound bubbles sit on the primary fill — badges must invert. */
  isAgent: boolean;
  onOpenMedia?: (messageId: string) => void;
}) {
  // Passed to the media bubbles as a no-arg callback; `undefined` when the
  // parent wired up no viewer, which is what makes them non-clickable.
  const openMedia = onOpenMedia ? () => onOpenMedia(message.id) : undefined;

  switch (message.content_type) {
    case "text":
      return (
        <p className="whitespace-pre-wrap break-words text-sm">
          <LinkifyText text={message.content_text ?? ""} isAgent={isAgent} />
        </p>
      );

    case "image":
      return (
        <div>
          {message.media_url ? (
            <MediaImageBubble message={message} onOpen={openMedia} t={t} />
          ) : (
            <MediaUnavailable label={t("photo")} t={t} />
          )}
          {message.content_text && (
            <p className="mt-1 whitespace-pre-wrap break-words text-sm">
              <LinkifyText text={message.content_text ?? ""} isAgent={isAgent} />
            </p>
          )}
        </div>
      );

    case "video":
      return (
        <div>
          {message.media_url ? (
            <MediaVideoBubble message={message} onOpen={openMedia} t={t} />
          ) : (
            <MediaUnavailable label={t("video")} t={t} />
          )}
          {message.content_text && (
            <p className="mt-1 whitespace-pre-wrap break-words text-sm">
              <LinkifyText text={message.content_text ?? ""} isAgent={isAgent} />
            </p>
          )}
        </div>
      );

    case "audio":
      return (
        <div>
          {message.media_url ? (
            <MediaAudioBubble message={message} t={t} />
          ) : (
            <MediaUnavailable label={t("audio")} t={t} />
          )}
        </div>
      );

    case "document":
      if (!message.media_url) {
        return <MediaUnavailable label={message.content_text || t("document")} t={t} />;
      }
      return <MediaDocumentBubble message={message} t={t} />;

    case "template":
      // Templates are almost always outbound, where the bubble fill IS
      // `primary` — so the old `bg-primary/20 text-primary` chip was
      // primary-on-primary and invisible. Paired with a null
      // content_text (issue #483) that rendered a bubble with nothing
      // in it at all. Invert on the primary fill, and fall back to the
      // template's name when we have no stored body (legacy rows sent
      // before the fix).
      return (
        <div>
          <span
            className={cn(
              "mb-1 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium",
              isAgent
                ? "bg-primary-foreground/20 text-primary-foreground"
                : "bg-primary/20 text-primary",
            )}
          >
            <LayoutTemplate className="h-3 w-3" />
            {t("template")}
          </span>
          {message.content_text ? (
            <p className="mt-1 whitespace-pre-wrap break-words text-sm">
              <LinkifyText text={message.content_text ?? ""} isAgent={isAgent} />
            </p>
          ) : (
            message.template_name && (
              <p className="mt-1 break-words text-sm italic opacity-80">
                {message.template_name}
              </p>
            )
          )}
        </div>
      );

    case "location":
      return (
        <div className="flex items-center gap-2 text-sm">
          <MapPin className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span>{message.content_text || t("locationShared")}</span>
        </div>
      );

    case "call":
      // A terminated WhatsApp call (migration 052). Customer rows point
      // in, agent rows point out; `content_text` already carries the
      // human summary ("Call (4:32)" / "Missed call").
      return (
        <div className="flex items-center gap-2 text-sm">
          {message.sender_type === "agent" ? (
            <PhoneOutgoing className="h-4 w-4 shrink-0 text-muted-foreground" />
          ) : (
            <PhoneIncoming className="h-4 w-4 shrink-0 text-muted-foreground" />
          )}
          <span>{message.content_text}</span>
        </div>
      );

    case "interactive": {
      // Three cases share content_type='interactive':
      //  - OUTBOUND with payload (composer / automation / Flow send after
      //    migration 035): render the buttons/list as they appear on the phone.
      //  - INBOUND tap (customer chose an option, sender_type='customer'):
      //    no payload; show the tapped option's title with a reply affordance
      //    so agents can tell it's a tap, not the customer typing.
      //  - OUTBOUND with NO payload (legacy bot/Flow sends from before
      //    migration 035 backfilled the column): show the body text plainly —
      //    it is our own message, NOT a customer tap.
      if (message.interactive_payload) {
        return <InteractivePreview payload={message.interactive_payload} />;
      }
      // INBOUND completed WhatsApp Form: the submitted answers.
      if (message.flow_response) {
        return <FormResponseCard response={message.flow_response} />;
      }
      if (message.sender_type === "customer") {
        return (
          <div className="flex flex-col gap-0.5">
            <span className="inline-flex items-center gap-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              <CornerDownLeft className="h-3 w-3" />
              {t("buttonReply")}
            </span>
            <p className="whitespace-pre-wrap break-words text-sm">
              <LinkifyText text={message.content_text || t("interactiveReply")} isAgent={isAgent} />
            </p>
          </div>
        );
      }
      return (
        <p className="whitespace-pre-wrap break-words text-sm">
          <LinkifyText text={message.content_text || t("interactiveReply")} isAgent={isAgent} />
        </p>
      );
    }

    default:
      return (
        <p className="whitespace-pre-wrap break-words text-sm">
          <LinkifyText text={message.content_text || t("unsupported")} isAgent={isAgent} />
        </p>
      );
  }
}

/** A customer's WhatsApp Form submission: one row per answered field. */
function FormResponseCard({ response }: { response: MessageFlowResponse }) {
  const t = useTranslations("Inbox.bubble");
  const entries = Object.entries(response.response ?? {})
    .map(([key, value]) => [key, formatFieldValue(value)] as const)
    .filter(([, value]) => value !== "");
  return (
    <div className="flex min-w-48 flex-col gap-1">
      <span className="inline-flex items-center gap-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
        <ClipboardCheck className="h-3 w-3" />
        {response.flow_name
          ? t("formSubmittedNamed", { name: response.flow_name })
          : t("formSubmitted")}
      </span>
      {entries.length === 0 ? (
        <p className="text-sm italic opacity-80">{t("formEmpty")}</p>
      ) : (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-sm">
          {entries.map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="text-muted-foreground">{humanizeFieldName(key)}</dt>
              <dd className="whitespace-pre-wrap break-words">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

export function MessageBubble({
  message,
  reply,
  senderLabel,
  reactions,
  onToggleReaction,
  onOpenMedia,
  onRetry,
}: MessageBubbleProps) {
  const t = useTranslations("Inbox.bubble");

  const isAgent = message.sender_type === "agent" || message.sender_type === "bot";
  const time = format(new Date(message.created_at), "HH:mm");

  // Row alignment + width cap are owned by <MessageActions> so its hover
  // group matches the bubble's content area, not the full row.
  return (
    <div
      className={cn(
        "flex flex-col",
        isAgent ? "items-end" : "items-start",
      )}
    >
      <div
        className={cn(
          "relative rounded-2xl px-3 py-2",
          isAgent
            ? "rounded-br-md bg-primary text-primary-foreground"
            : "rounded-bl-md bg-muted text-foreground",
        )}
      >
        {/* Sender attribution. Sits above the quote so the reading
            order is who → what-they-replied-to → what-they-said,
            matching how the same block reads in a group chat. The
            `isAgent` guard is not redundant: the colour below is
            written for the primary fill, so a label on an inbound
            bubble would render near-invisible. */}
        {isAgent && senderLabel && (
          <div className="mb-0.5 truncate text-[11px] font-semibold text-primary-foreground/80">
            {senderLabel}
          </div>
        )}
        {reply && (
          <ReplyQuote
            authorLabel={reply.authorLabel}
            preview={reply.preview}
            onPrimary={isAgent}
          />
        )}
        <MessageContent
          message={message}
          t={t}
          isAgent={isAgent}
          onOpenMedia={onOpenMedia}
        />
        <div
          className={cn(
            "mt-1 flex items-center gap-1",
            isAgent ? "justify-end" : "justify-start",
          )}
        >
          {/* AI badge — only on replies the auto-reply bot generated
              (always outbound, so it sits on the primary fill). Lets
              agents tell an AI reply from their own / a Flow's at a
              glance. */}
          {message.ai_generated && (
            <span
              className="inline-flex items-center gap-0.5 rounded-full bg-primary-foreground/20 px-1.5 py-px text-[9px] font-semibold uppercase leading-none tracking-wide text-primary-foreground"
              title={t("aiBadgeTitle")}
            >
              <Sparkles className="h-2.5 w-2.5" />
              {t("aiBadge")}
            </span>
          )}
          <span
            className={cn(
              "text-[10px]",
              // Outbound bubbles sit on the primary fill, so the
              // timestamp must read against that (not the neutral
              // foreground) — otherwise it goes low-contrast in light
              // mode. Inbound bubbles use the muted surface.
              isAgent ? "text-primary-foreground/70" : "text-muted-foreground",
            )}
          >
            {time}
          </span>
          {isAgent && <StatusIcon status={message.status} />}
        </div>
      </div>
      {message.sender_type === "agent" &&
        (message.status === "failed" || (onRetry && message.status === "sending")) && (
          <FailureNote message={message} onRetry={onRetry} t={t} />
        )}
      {reactions && reactions.length > 0 && onToggleReaction && (
        <MessageReactions
          reactions={reactions}
          onToggle={onToggleReaction}
        />
      )}
    </div>
  );
}
