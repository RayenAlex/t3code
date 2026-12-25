import type { ModelPartnerTurnStep } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MessageResolver } from "~/i18n/messages";
import { type Msg, msg, useMessages } from "gt-react";
import { CheckIcon, ChevronRightIcon, HandshakeIcon, TriangleAlertIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./ComposerBannerStack";
import { type ModelPartnerCatalog, modelPartnerSummary } from "./modelPartner.logic";
import type { TurnModelPartnerState, TurnPartnerNotice } from "./turnModelPartner.logic";

const STEP_LABELS: Record<ModelPartnerTurnStep["id"], string | Msg> = {
  plan: msg("Plan"),
  implement: msg("Implement"),
  review: msg("Review"),
  fix: msg("Fix"),
  lead_fix: msg("Lead fix"),
};

const NO_ITEMS: ReadonlyArray<ComposerBannerStackItem> = [];

function stepStatusIcon(status: ModelPartnerTurnStep["status"]): ReactNode {
  if (status === "done") return <CheckIcon aria-hidden="true" className="size-3" />;
  if (status === "running") return <Spinner size="xs" aria-hidden="true" />;
  if (status === "warn") {
    return <TriangleAlertIcon aria-hidden="true" className="size-3 text-warning-foreground" />;
  }
  return (
    <span
      aria-hidden="true"
      className="inline-block size-2 rounded-full border border-muted-foreground/60"
    />
  );
}

/** `Implement → Review → Fix` or `… → Lead fix`. A step that ran as its own thread opens that thread. */
function TurnPartnerSteps(props: {
  readonly steps: ReadonlyArray<ModelPartnerTurnStep>;
  /** Opens a step's thread where it ran: in its linked environment when that is not this one. */
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId | undefined) => void;
}) {
  const m = useMessages();
  return (
    <div className="flex flex-wrap items-center gap-x-1 gap-y-1 ps-7 sm:ps-6">
      {props.steps.map((step, index) => {
        const label = m(STEP_LABELS[step.id]);
        const threadId = step.subagentThreadId;
        const content = (
          <>
            {stepStatusIcon(step.status)}
            <span>{label}</span>
          </>
        );
        return (
          <Fragment key={step.id}>
            {index > 0 ? (
              <ChevronRightIcon aria-hidden="true" className="size-3 text-muted-foreground/60" />
            ) : null}
            {threadId === undefined ? (
              <span
                className="inline-flex h-5 items-center gap-1 text-xs"
                data-model-partner-step={step.id}
                data-status={step.status}
              >
                {content}
              </span>
            ) : (
              <Button
                size="micro"
                variant="ghost"
                data-model-partner-step={step.id}
                data-status={step.status}
                aria-label={label}
                onClick={() => props.onOpenThread(threadId, step.subagentEnvironmentId)}
              >
                {content}
              </Button>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * The turn's partner notices for the composer's banner lane: the steps a partner ran, the review
 * it owes, or the split a solo turn ran by hand that is worth keeping.
 */
export function turnModelPartnerBannerItems(input: {
  readonly state: TurnModelPartnerState;
  readonly notice: TurnPartnerNotice | null;
  /** The partner the thread runs with, named while its steps show. */
  readonly partnerName: string | null;
  readonly catalog: ModelPartnerCatalog;
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId | undefined) => void;
  readonly onRunReviewer: () => void;
  /** What the partner's reviewer lacks to run, when it cannot: the owed review cannot be started. */
  readonly reviewerUnavailable: string | null;
  readonly onSavePartner: () => void;
  readonly onDismiss: () => void;
  readonly resolve: MessageResolver;
}): ReadonlyArray<ComposerBannerStackItem> {
  const { state, notice } = input;
  const savable = state.savablePartner;
  if (notice === "save" && savable !== null) {
    return [
      {
        id: "model-partner-save",
        variant: "default",
        icon: <HandshakeIcon />,
        title: input.resolve(msg("This turn split the work by hand. Keep it as a model partner?")),
        description: modelPartnerSummary(savable, input.catalog, input.resolve),
        actions: (
          <Button size="xs" variant="ghost" onClick={input.onSavePartner}>
            {input.resolve(msg("Save partner"))}
          </Button>
        ),
        dismissLabel: input.resolve(msg("Dismiss")),
        onDismiss: input.onDismiss,
      },
    ];
  }
  if ((notice === "review" || notice === "progress") && input.partnerName !== null) {
    const review = notice === "review";
    const reviewerUnavailable = input.reviewerUnavailable;
    return [
      {
        id: review ? "model-partner-review" : "model-partner-progress",
        variant: review ? "warning" : "default",
        icon: <HandshakeIcon />,
        title: input.resolve(msg`Partner: ${{ partner: input.partnerName }}`),
        ...(review
          ? {
              description: (
                <>
                  {input.resolve(msg("Code changed, but no review ran."))}
                  {reviewerUnavailable === null ? null : (
                    <>
                      {" "}
                      {input.resolve(
                        msg`${{ partner: input.partnerName }} needs ${{ models: reviewerUnavailable }} to review the changes.`,
                      )}
                    </>
                  )}
                </>
              ),
              actions: (
                // A message asking for a review the reviewer cannot run would only spend a turn.
                <Button
                  size="xs"
                  variant="warning-outline"
                  disabled={reviewerUnavailable !== null}
                  onClick={input.onRunReviewer}
                >
                  {input.resolve(msg("Run reviewer"))}
                </Button>
              ),
              dismissLabel: input.resolve(msg("Dismiss")),
              onDismiss: input.onDismiss,
            }
          : state.canRequestManualReview === true
            ? {
                actions: (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={reviewerUnavailable !== null}
                    onClick={input.onRunReviewer}
                  >
                    {input.resolve(msg("Run reviewer"))}
                  </Button>
                ),
              }
            : {}),
        children: <TurnPartnerSteps steps={state.steps} onOpenThread={input.onOpenThread} />,
      },
    ];
  }
  return NO_ITEMS;
}

/** The strip alone, as a notice apart from the composer. */
export function TurnModelPartnerStrip(props: Parameters<typeof turnModelPartnerBannerItems>[0]) {
  return <ComposerBannerStack items={turnModelPartnerBannerItems(props)} detached />;
}
