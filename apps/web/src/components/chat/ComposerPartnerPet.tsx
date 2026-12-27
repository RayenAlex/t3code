import { HandshakeIcon } from "lucide-react";
import { type ComponentPropsWithRef, type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";

import blushArt from "~/assets/whale-musume/blush.webp";
import failureArt from "~/assets/whale-musume/failure.webp";
import idleCuteArt from "~/assets/whale-musume/idle-cute.webp";
import runningArt from "~/assets/whale-musume/running.webp";
import sleepArt from "~/assets/whale-musume/sleep.webp";
import successArt from "~/assets/whale-musume/success.webp";
import thinkingArt from "~/assets/whale-musume/thinking.webp";
import workReviewArt from "~/assets/whale-musume/work-review.webp";
import { ComposerControl, type ComposerControlSize } from "./ComposerControl";
import type { PartnerPose, PartnerTone } from "./turnModelPartner.logic";

export const PARTNER_TONE_TEXT: Record<PartnerTone, string> = {
  info: "text-info-foreground",
  warn: "text-warning-foreground",
  ok: "text-success-foreground",
  muted: "text-muted-foreground",
};

export const PARTNER_TONE_PILL: Record<PartnerTone, string> = {
  info: "border-info/28 bg-info/11 text-info-foreground",
  warn: "border-warning/30 bg-warning/11 text-warning-foreground",
  ok: "border-success/28 bg-success/11 text-success-foreground",
  muted: "border-border bg-muted/50 text-muted-foreground",
};

/** MIT-licensed art; its license sits in `public/licenses` and must ship with it. */
const POSE_ART: Record<PartnerPose | "blush", string> = {
  "idle-cute": idleCuteArt,
  running: runningArt,
  thinking: thinkingArt,
  "work-review": workReviewArt,
  failure: failureArt,
  success: successArt,
  sleep: sleepArt,
  blush: blushArt,
};

type DrawnPose = PartnerPose | "blush";

/** The caller keys this by its pose, so a new pose mounts a new image and plays its entrance once. */
function PoseArt(props: {
  readonly pose: DrawnPose;
  readonly className: string;
  readonly fallbackClassName: string;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return <HandshakeIcon aria-hidden="true" className={props.fallbackClassName} />;
  return (
    <img
      src={POSE_ART[props.pose]}
      alt=""
      aria-hidden="true"
      draggable={false}
      onError={() => setFailed(true)}
      className={props.className}
    />
  );
}

const WARN_PIP_CLASS =
  "pointer-events-none absolute inline-flex items-center justify-center rounded-full bg-warning-foreground text-center text-3xs leading-none font-bold text-card ring-card transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none";

/** Five pixels wider than the pet on each side: the pill may overhang its column, never the ten-pixel gap to the card. */
const PILL_CLASS =
  "inline-flex h-5 max-w-[112px] items-center gap-1 rounded-full border text-3xs leading-none font-semibold whitespace-nowrap shadow-xs";

export interface ComposerPartnerPetProps {
  /** `gutter` stands the pet in the blank space beside the composer; `inline` is its avatar among controls. */
  readonly variant: "gutter" | "inline";
  readonly pose: PartnerPose;
  /** The pet blushes while its menu is open. */
  readonly open: boolean;
  readonly tone: PartnerTone;
  readonly busy: boolean;
  /** The short line over the pet's head; null keeps its place but says nothing. */
  readonly bubble: string | null;
  /** The plate under the pet: its partner's name, or its state in a word. */
  readonly plate: string;
  readonly size?: ComposerControlSize | undefined;
  /** The words beside the inline avatar. */
  readonly label?: ReactNode | undefined;
}

/** The whale-musume pet: the partner's state as a drawing, and the trigger of its menu. */
export function ComposerPartnerPet({
  variant,
  pose,
  open,
  tone,
  busy,
  bubble,
  plate,
  size = "sm",
  label,
  className,
  ...trigger
}: ComposerPartnerPetProps & ComponentPropsWithRef<"button">) {
  const renderedPose: DrawnPose = open ? "blush" : pose;
  const showWarnPip = tone === "warn";
  if (variant === "inline") {
    return (
      <ComposerControl
        {...trigger}
        size={size}
        data-partner-pet="inline"
        data-partner-pose={renderedPose}
        data-partner-tone={tone}
        className={cn(
          "shrink-0",
          showWarnPip && "text-warning-foreground hover:text-warning-foreground",
          className,
        )}
      >
        <span className="relative inline-flex shrink-0">
          <PoseArt
            key={renderedPose}
            pose={renderedPose}
            className="wm-pose-in size-7 rounded-full object-cover"
            fallbackClassName="size-4 text-muted-foreground"
          />
          <WarnPip shown={showWarnPip} className="top-0 right-0 h-3.5 min-w-3.5 ring-1 px-0" />
        </span>
        {label}
      </ComposerControl>
    );
  }
  return (
    <div
      data-partner-pet="gutter"
      data-partner-pose={renderedPose}
      data-partner-tone={tone}
      data-partner-busy={busy ? "true" : "false"}
      className="flex w-[102px] flex-col items-center"
    >
      <span
        aria-hidden="true"
        className={cn(
          PILL_CLASS,
          "-mb-1 px-1.5",
          PARTNER_TONE_PILL[tone],
          bubble === null && "invisible",
        )}
      >
        <span className="size-[5px] shrink-0 rounded-full bg-current" />
        <span className="min-w-0 truncate">{bubble}</span>
      </span>
      <button
        {...trigger}
        type="button"
        className={cn(
          "wm-pet-trigger relative flex cursor-pointer flex-col items-center rounded-2xl outline-none [-webkit-app-region:no-drag] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          className,
        )}
      >
        <PoseArt
          key={renderedPose}
          pose={renderedPose}
          className={cn(
            "wm-pet-frame wm-pose-in block size-[102px] object-contain",
            renderedPose === "sleep" && "opacity-80",
          )}
          fallbackClassName="size-12 text-muted-foreground"
        />
        <WarnPip shown={showWarnPip} className="top-1 right-2 h-[17px] min-w-[17px] ring-2 px-1" />
        <span
          aria-hidden="true"
          className={cn(PILL_CLASS, "mt-0.5 px-1.5", PARTNER_TONE_PILL[tone])}
        >
          <span className="size-1.5 shrink-0 rounded-full bg-current" />
          <span className="min-w-0 truncate">{plate}</span>
        </span>
      </button>
    </div>
  );
}

function WarnPip(props: { readonly shown: boolean; readonly className?: string | undefined }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        WARN_PIP_CLASS,
        props.shown ? "scale-100 opacity-100" : "scale-80 opacity-0",
        props.className,
      )}
    >
      {props.shown ? "!" : null}
    </span>
  );
}
