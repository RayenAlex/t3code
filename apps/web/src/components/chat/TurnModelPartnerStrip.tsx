import type { ModelPartnerTurnStep } from "@t3tools/client-runtime/state/models";
import type {
  ModelPartnerAcceptanceItem,
  ModelPartnerAcceptanceSnapshot,
  ModelPartnerControlState,
  ModelPartnerEvidenceLevel,
  ModelPartnerEvidenceSource,
  ModelPartnerInterventionAction,
  ModelPartnerPrototypeVerdict,
} from "@t3tools/contracts/modelPartner";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MessageResolver } from "~/i18n/messages";
import { type Msg, msg, useMessages } from "gt-react";
import { CheckIcon, ChevronRightIcon, HandshakeIcon, TriangleAlertIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./ComposerBannerStack";
import {
  type ModelPartnerCatalog,
  MODEL_PARTNER_REVIEW_DIMENSION_LABELS,
  modelPartnerSummary,
} from "./modelPartner.logic";
import { TurnModelPartnerReport } from "./TurnModelPartnerReport";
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

const CRITERION_STATUS_LABELS: Record<ModelPartnerAcceptanceItem["status"], string | Msg> = {
  pass: msg("Passed"),
  fail: msg("Failed"),
  unverified: msg("Unverified"),
  pending: msg("Pending"),
};

const EVIDENCE_SOURCE_LABELS: Record<ModelPartnerEvidenceSource, string | Msg> = {
  reviewer_self: msg("Reviewer checked"),
  lead_report: msg("Lead report"),
  implementer_report: msg("Implementer report"),
};

const EVIDENCE_LEVEL_SHORT_LABELS: Record<ModelPartnerEvidenceLevel, string | Msg> = {
  L0: msg("L0 claim"),
  L1: msg("L1 code"),
  L2: msg("L2 tests"),
  L3: msg("L3 UI"),
  L4: msg("L4 e2e"),
};

const PROTOTYPE_VERDICT_LABELS: Record<ModelPartnerPrototypeVerdict, string | Msg> = {
  match: msg("Prototype match"),
  minor_diff: msg("Minor prototype differences"),
  major_mismatch: msg("Prototype mismatch"),
  unverified: msg("Prototype not compared"),
};

/** What the partner's acceptance list and its latest review evidence say, never masking open work. */
function PartnerAcceptanceSummary(props: { readonly acceptance: ModelPartnerAcceptanceSnapshot }) {
  const m = useMessages();
  const { acceptance } = props;
  const unmetItems = acceptance.items.filter((item) => item.status !== "pass");
  const openBlockers = acceptance.findings.filter(
    (finding) => finding.severity === "blocking" && finding.status === "open",
  );
  const openFindings = acceptance.findings
    .filter((finding) => finding.status === "open")
    .toSorted((a, b) => Number(b.severity === "blocking") - Number(a.severity === "blocking"));
  const passed = acceptance.independentReviewPassed;
  const unmet =
    !passed &&
    (unmetItems.length > 0 ||
      openBlockers.length > 0 ||
      acceptance.reviewVerdict === "changes_needed");
  const statusKind = passed ? "passed" : unmet ? "unmet" : "in_progress";
  const heading = passed
    ? m(msg("Independent review passed"))
    : unmet
      ? m(msg("Acceptance not yet met"))
      : m(msg("Acceptance pending"));

  return (
    <div
      className="mx-0 mt-1 grid min-w-0 grid-cols-1 gap-1 rounded-md border border-border/60 bg-card/40 px-2.5 py-2 text-xs sm:ms-7"
      data-partner-acceptance="true"
      data-partner-acceptance-status={statusKind}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-medium text-foreground">
        <span className="inline-flex items-center gap-1">
          {passed ? (
            <CheckIcon aria-hidden="true" className="size-3.5 text-success-foreground" />
          ) : null}
          {unmet ? (
            <TriangleAlertIcon aria-hidden="true" className="size-3.5 text-warning-foreground" />
          ) : null}
          <span>{heading}</span>
        </span>
        {unmet && (unmetItems.length > 0 || openBlockers.length > 0) ? (
          <span className="font-normal text-muted-foreground">
            {unmetItems.length > 0 ? `${m(msg("Unmet items:"))} ${unmetItems.length}` : null}
            {unmetItems.length > 0 && openBlockers.length > 0 ? " · " : null}
            {openBlockers.length > 0 ? `${m(msg("Open blockers:"))} ${openBlockers.length}` : null}
          </span>
        ) : null}
      </div>
      {acceptance.items.length > 0 ? (
        <ul className="grid min-w-0 grid-cols-1 gap-0.5 text-muted-foreground">
          {acceptance.items.map((item) => (
            <li
              key={item.id}
              className="flex min-w-0 items-center justify-between gap-2"
              data-partner-criterion={item.id}
              data-status={item.status}
            >
              <span className="min-w-0 truncate">
                <span className="text-foreground/80">{item.id}</span> {item.text}
                {item.origin === "engineering" ? (
                  <span className="ms-1.5 rounded bg-muted px-1 text-3xs">
                    {m(msg("Added check"))}
                  </span>
                ) : null}
              </span>
              <span className="flex shrink-0 items-center gap-1.5 text-2xs">
                {item.evidenceLevel === undefined ? null : (
                  <span>{m(EVIDENCE_LEVEL_SHORT_LABELS[item.evidenceLevel])}</span>
                )}
                {item.evidenceSource === undefined ? null : (
                  <span>{m(EVIDENCE_SOURCE_LABELS[item.evidenceSource])}</span>
                )}
                <span
                  className={item.status === "pass" ? "text-foreground" : "text-warning-foreground"}
                >
                  {m(CRITERION_STATUS_LABELS[item.status])}
                </span>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {openFindings.length > 0 ? (
        <div
          className="grid min-w-0 grid-cols-1 gap-0.5 text-2xs"
          data-partner-open-blockers="true"
        >
          <ul className="grid min-w-0 grid-cols-1 gap-0.5">
            {openFindings.slice(0, 3).map((finding) => (
              <li
                key={`${finding.dimension}:${finding.summary}`}
                className="flex min-w-0 items-center gap-1.5"
              >
                <span
                  className="shrink-0 rounded bg-muted px-1 text-3xs text-muted-foreground"
                  data-partner-finding-dimension={finding.dimension}
                >
                  {m(MODEL_PARTNER_REVIEW_DIMENSION_LABELS[finding.dimension])}
                </span>
                <span
                  className={
                    finding.severity === "blocking"
                      ? "min-w-0 truncate text-warning-foreground"
                      : "min-w-0 truncate text-muted-foreground"
                  }
                >
                  {finding.summary}
                </span>
              </li>
            ))}
          </ul>
          {openFindings.length > 3 ? (
            <div
              className="text-3xs text-muted-foreground"
              data-partner-more-findings={openFindings.length - 3}
            >
              {m(msg`And ${{ count: openFindings.length - 3 }} more open findings`)}
            </div>
          ) : null}
        </div>
      ) : null}
      {acceptance.prototypeReview !== undefined || acceptance.prototypeHash === undefined ? null : (
        <div
          className="border-t border-border/40 pt-1 text-2xs text-muted-foreground"
          data-partner-prototype-hash={acceptance.prototypeHash.slice(0, 8)}
        >
          #{acceptance.prototypeHash.slice(0, 8)}
        </div>
      )}
      {acceptance.prototypeReview === undefined ? null : (
        <div
          className="grid min-w-0 grid-cols-1 gap-0.5 border-t border-border/40 pt-1"
          data-partner-prototype-verdict={acceptance.prototypeReview.verdict}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={
                acceptance.prototypeReview.verdict === "major_mismatch"
                  ? "font-medium text-warning-foreground"
                  : "text-foreground/80"
              }
            >
              {m(PROTOTYPE_VERDICT_LABELS[acceptance.prototypeReview.verdict])}
            </span>
            {acceptance.prototypeHash === undefined ? null : (
              <span
                className="text-2xs text-muted-foreground"
                data-partner-prototype-hash={acceptance.prototypeHash.slice(0, 8)}
              >
                #{acceptance.prototypeHash.slice(0, 8)}
              </span>
            )}
          </div>
          {acceptance.prototypeReview.mismatches.length > 0 ? (
            <ul className="grid min-w-0 grid-cols-1 gap-0.5 text-2xs text-muted-foreground">
              {acceptance.prototypeReview.mismatches.slice(0, 3).map((mismatch) => (
                <li
                  key={`${mismatch.blocking}:${mismatch.description}`}
                  className={
                    mismatch.blocking ? "min-w-0 truncate font-medium" : "min-w-0 truncate"
                  }
                >
                  {mismatch.blocking ? `• ${mismatch.description}` : mismatch.description}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * The turn's partner notices for the composer's banner lane: the steps a partner ran, the review
 * it owes, or the split a solo turn ran by hand that is worth keeping.
 */
function PartnerInterventionControls(props: {
  readonly control: ModelPartnerControlState;
  readonly onIntervene: (action: ModelPartnerInterventionAction) => void;
  readonly canIntervene?: boolean;
}) {
  const m = useMessages();
  const { control, onIntervene } = props;
  const disabled = props.canIntervene === false;
  const showSkipHint = control.skipReviewCount > 0;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-1 text-2xs text-muted-foreground sm:ms-7">
      <div className="flex flex-wrap items-center gap-1.5">
        {control.stopped || control.paused ? (
          <Button
            size="micro"
            variant="outline"
            data-partner-intervention="resume"
            disabled={disabled}
            onClick={() => onIntervene("resume")}
          >
            {m(msg("Resume partner"))}
          </Button>
        ) : (
          <Button
            size="micro"
            variant="outline"
            data-partner-intervention="pause"
            disabled={disabled}
            onClick={() => onIntervene("pause")}
          >
            {m(msg("Pause partner"))}
          </Button>
        )}
        <Button
          size="micro"
          variant="outline"
          data-partner-intervention="add_fix_budget"
          disabled={disabled}
          onClick={() => onIntervene("add_fix_budget")}
        >
          {m(msg("Add fix budget"))}
        </Button>
        <Button
          size="micro"
          variant="outline"
          data-partner-intervention="skip_review_once"
          disabled={disabled}
          onClick={() => onIntervene("skip_review_once")}
        >
          {m(msg("Skip next review"))}
        </Button>
        {!control.stopped ? (
          <Button
            size="micro"
            variant="outline"
            data-partner-intervention="stop"
            disabled={disabled}
            onClick={() => onIntervene("stop")}
          >
            {m(msg("Stop auto mode"))}
          </Button>
        ) : null}
      </div>
      {control.stopped || control.paused || showSkipHint || control.bonusFixBudget > 0 ? (
        <div className="flex flex-wrap gap-x-3 gap-y-0.5">
          {control.bonusFixBudget > 0 ? (
            <span>
              {m(msg("Bonus fix budget:"))} <span>+{control.bonusFixBudget}</span>
            </span>
          ) : null}
          {control.stopped ? (
            <span>{m(msg("Auto mode stopped"))}</span>
          ) : control.paused ? (
            <span>{m(msg("Partner paused"))}</span>
          ) : null}
          {showSkipHint ? <span>{m(msg("Next review will be skipped"))}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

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
  readonly control?: ModelPartnerControlState | null;
  readonly onIntervene?: (action: ModelPartnerInterventionAction) => void;
  readonly canIntervene?: boolean;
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
  if (
    (notice === "review" ||
      notice === "progress" ||
      (notice === null && input.control != null && input.onIntervene != null)) &&
    input.partnerName !== null
  ) {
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
        children: (
          <div className="grid min-w-0 grid-cols-1 gap-1">
            <TurnPartnerSteps steps={state.steps} onOpenThread={input.onOpenThread} />
            {state.acceptance == null ? null : (
              <PartnerAcceptanceSummary acceptance={state.acceptance} />
            )}
            {state.report == null ? null : <TurnModelPartnerReport report={state.report} />}
            {input.control != null && input.onIntervene != null ? (
              <PartnerInterventionControls
                control={input.control}
                onIntervene={input.onIntervene}
                canIntervene={input.canIntervene ?? true}
              />
            ) : null}
          </div>
        ),
      },
    ];
  }
  return NO_ITEMS;
}

/** The strip alone, as a notice apart from the composer. */
export function TurnModelPartnerStrip(props: Parameters<typeof turnModelPartnerBannerItems>[0]) {
  return <ComposerBannerStack items={turnModelPartnerBannerItems(props)} detached />;
}
