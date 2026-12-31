import {
  effectiveModelPartnerReviewVerdict,
  isModelPartnerAcceptancePassed,
  isModelPartnerOpenBlocker,
  isModelPartnerRedesignRequired,
  isModelPartnerVerdictCalibrated,
  isUnstartedModelImplement,
  modelPartnerFindingCalibrationBadge,
  type ModelPartnerTurnStep,
} from "@t3tools/client-runtime/state/models";
import type {
  ModelPartnerAcceptanceSnapshot,
  ModelPartnerControlState,
  ModelPartnerEvidenceLevel,
  ModelPartnerEvidenceSource,
  ModelPartnerFindingCalibrationReason,
  ModelPartnerFindingItem,
  ModelPartnerInterventionAction,
  ModelPartnerPrototypeVerdict,
  ModelPartnerReport,
} from "@t3tools/contracts/modelPartner";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MessageResolver } from "~/i18n/messages";
import { type Msg, msg, part, plural, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useId, useState, type KeyboardEvent, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { ComposerBanner } from "./ComposerBanner";
import {
  composerModelPartnerBannerItems,
  modelPartnerUnavailableWarning,
} from "./composerModelPartnerBanner";
import { PARTNER_TONE_PILL, PARTNER_TONE_TEXT } from "./ComposerPartnerPet";
import {
  type ModelPartnerCatalog,
  MODEL_PARTNER_REVIEW_DIMENSION_LABELS,
  modelPartnerModelLabel,
} from "./modelPartner.logic";
import type { ComposerModelPartner } from "./useComposerModelPartner";
import {
  derivePartnerDisplayState,
  isOpenBlocker,
  NO_TURN_PARTNER_STATE,
  type PartnerDisplayInput,
  type PartnerDisplayState,
  type PartnerTone,
  PARTNER_STEP_LABELS,
  type TurnPartnerPresentation,
} from "./turnModelPartner.logic";

const STEP_STATUS_LABELS: Record<ModelPartnerTurnStep["status"], string | Msg> = {
  done: msg("Done"),
  running: msg("Running…"),
  warn: msg("Needs attention"),
  idle: msg("Waiting"),
};

const LEAD_LABEL = msg({ context: "the thread's own model, which a partner role can name" })`Lead`;

const NO_FINDINGS: ReadonlyArray<ModelPartnerFindingItem> = [];

/** The identity mark's lit dots, one grid per state of the turn. */
const MATRIX_PATTERNS = {
  leadFix: [1, 0, 1, 0, 1, 0, 1, 1, 1],
  running: [0, 1, 0, 1, 1, 1, 0, 1, 0],
  review: [1, 1, 0, 0, 1, 1, 1, 0, 1],
  warn: [1, 0, 1, 0, 1, 0, 0, 1, 0],
  ok: [0, 0, 1, 1, 0, 1, 0, 1, 0],
  idle: [0, 0, 0, 0, 1, 0, 0, 0, 0],
} as const;

const STEP_NODE_TONE: Record<ModelPartnerTurnStep["status"], string> = {
  done: "bg-success/11 text-success-foreground",
  running: "bg-info/11 text-info-foreground",
  warn: "bg-warning/11 text-warning-foreground",
  idle: "bg-muted text-muted-foreground",
};

const STEP_NODE_FRAME: Record<ModelPartnerTurnStep["status"], string> = {
  done: "border-border/60 bg-card",
  running: "border-info/28 bg-info/3",
  warn: "border-warning/30 bg-warning/3",
  idle: "border-border/60 bg-card opacity-70",
};

function stepStatusIcon(status: ModelPartnerTurnStep["status"]): ReactNode {
  if (status === "done") return <CheckIcon aria-hidden="true" className="size-3" />;
  if (status === "running") return <Spinner size="xs" aria-hidden="true" />;
  if (status === "warn") {
    return <TriangleAlertIcon aria-hidden="true" className="size-3" />;
  }
  return (
    <span aria-hidden="true" className="inline-block size-2 rounded-full border border-current" />
  );
}

/** The identity mark's nine cells: a fixed grid, so each cell is keyed by its place in it. */
const MATRIX_CELLS = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;

function MatrixGlyph({
  pattern,
  live,
}: {
  readonly pattern: readonly number[];
  readonly live: boolean;
}) {
  return (
    <span aria-hidden="true" className="grid shrink-0 grid-cols-3 gap-px">
      {MATRIX_CELLS.map((cell) => (
        <span
          key={cell}
          className={cn(
            "size-0.75 rounded-xs bg-current",
            pattern[cell] ? "opacity-95" : "opacity-20",
            live && pattern[cell] && "animate-status-pulse motion-reduce:animate-none",
          )}
        />
      ))}
    </span>
  );
}

/** What the strip and the pet both read of the partner in use and its latest turn. */
export function describePartnerDisplay(
  turn: TurnPartnerPresentation | null,
  partner: ComposerModelPartner | undefined,
  m: MessageResolver,
): PartnerDisplayState {
  const input: PartnerDisplayInput = {
    notice: turn?.notice ?? null,
    partnerName: turn?.partnerName ?? null,
    steps: turn?.state.steps ?? NO_TURN_PARTNER_STATE.steps,
    control: turn?.control ?? null,
    savable: turn?.state.savablePartner ?? null,
    acceptance: turn?.state.acceptance,
    openBlockers: turn?.state.acceptance?.findings.filter(isOpenBlocker) ?? NO_FINDINGS,
    reviewerUnavailable: turn?.reviewerUnavailable ?? null,
    catalog: turn?.catalog ?? null,
    inUseSummary: partner?.activeSummary ?? null,
    inUseName: partner?.activePartner?.name ?? null,
    inUseWarning: partner === undefined ? null : modelPartnerUnavailableWarning(partner, m),
  };
  return derivePartnerDisplayState(input, m);
}

interface StripStatus {
  readonly tone: PartnerTone;
  readonly pattern: readonly number[];
  /** The lit dots breathe only while the partner runs and nobody has paused or stopped it. */
  readonly live: boolean;
  readonly text: ReactNode;
  /** A quieter second line when the first needs saying more precisely. */
  readonly detail: ReactNode | null;
}

function describeStrip(display: PartnerDisplayState): StripStatus {
  return {
    tone: display.tone,
    pattern: MATRIX_PATTERNS[display.kind],
    live: display.busy,
    text: display.text,
    detail: display.detail,
  };
}

const CRITERION_STATUS_LABELS: Record<
  ModelPartnerAcceptanceSnapshot["items"][number]["status"],
  string | Msg
> = {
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

const VERDICT_LABELS: Record<NonNullable<ModelPartnerReport["review"]["verdict"]>, string | Msg> = {
  pass: msg("Passed"),
  changes_needed: msg("Changes needed"),
  unavailable: msg("Unavailable"),
};

interface FindingBadgeDescriptor {
  readonly key: string;
  readonly label: string | Msg;
  readonly warning: boolean;
  readonly risk?: "high_cost";
  readonly calibration?: ModelPartnerFindingCalibrationReason;
}

function findingBadgeDescriptors(
  finding: ModelPartnerFindingItem,
): ReadonlyArray<FindingBadgeDescriptor> {
  const { isHighCost, calibrationTag } = modelPartnerFindingCalibrationBadge(finding);
  const badges: Array<FindingBadgeDescriptor> = [];
  if (isHighCost || calibrationTag === "escalated_high_cost") {
    badges.push({
      key: "high_cost",
      label: msg("High cost"),
      warning: true,
      risk: "high_cost",
      ...(finding.calibrationReason === "high_cost_repro"
        ? { calibration: "high_cost_repro" }
        : {}),
    });
  }
  if (calibrationTag === "downgraded_to_advice") {
    badges.push({
      key: "low_cost_advisory",
      label: msg("Downgraded to advice"),
      warning: false,
      calibration: "low_cost_advisory",
    });
  }
  if (calibrationTag === "still_blocking") {
    badges.push({
      key: "prior_blocker",
      label: msg("Still blocking"),
      warning: true,
      calibration: "prior_blocker",
    });
  }
  return badges;
}

function FindingBadges(props: { readonly finding: ModelPartnerFindingItem }) {
  const m = useMessages();
  const badges = findingBadgeDescriptors(props.finding);
  return badges.map((badge) => (
    <span
      key={badge.key}
      data-partner-finding-risk={badge.risk}
      data-partner-finding-calibration={badge.calibration}
      className={cn(
        "shrink-0 rounded px-1 text-3xs",
        badge.warning
          ? "bg-warning/11 font-medium text-warning-foreground"
          : "bg-muted text-muted-foreground",
      )}
    >
      {m(badge.label)}
    </span>
  ));
}

function openFindingPriority(finding: ModelPartnerFindingItem): number {
  if (isModelPartnerOpenBlocker(finding)) return 0;
  if (finding.riskTier === "high_cost") return 1;
  if (modelPartnerFindingCalibrationBadge(finding).calibrationTag !== null) return 2;
  return 3;
}

const stalledRoundsMessage = (count: number) =>
  msg`${plural(
    { count },
    {
      one: part`This blocker persists after ${{ count }} repair wave.`,
      other: part`This blocker persists after ${{ count }} repair waves.`,
    },
  )}`;

function keyFindings(
  findings: ReadonlyArray<ModelPartnerFindingItem>,
): ReadonlyArray<{ readonly key: string; readonly finding: ModelPartnerFindingItem }> {
  const seen = new Map<string, number>();
  return findings.map((finding) => {
    const base = finding.findingId ?? `${finding.dimension}:${finding.summary}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return {
      key: count === 0 ? base : `${base}#${count}`,
      finding,
    };
  });
}

/** What the partner's acceptance list and its latest review evidence say, never masking open work. */
function PartnerAcceptanceSummary(props: { readonly acceptance: ModelPartnerAcceptanceSnapshot }) {
  const m = useMessages();
  const { acceptance } = props;
  const [moreExpanded, setMoreExpanded] = useState(false);
  const unmetItems = acceptance.items.filter((item) => item.status !== "pass");
  const openBlockers = acceptance.findings.filter(isOpenBlocker);
  const openFindings = acceptance.findings
    .filter((finding) => finding.status === "open")
    .toSorted((a, b) => openFindingPriority(a) - openFindingPriority(b));
  const visibleFindings = moreExpanded ? openFindings : openFindings.slice(0, 3);
  const redesignRequired = isModelPartnerRedesignRequired(acceptance);
  const effectiveVerdict = effectiveModelPartnerReviewVerdict(acceptance);
  const calibrated = isModelPartnerVerdictCalibrated(acceptance);
  const passed = isModelPartnerAcceptancePassed(acceptance);
  const unmet =
    !passed &&
    (redesignRequired ||
      unmetItems.length > 0 ||
      openBlockers.length > 0 ||
      effectiveVerdict === "changes_needed");
  const statusKind = passed ? "passed" : unmet ? "unmet" : "in_progress";
  const heading = passed
    ? m(msg("Independent review passed"))
    : unmet
      ? m(msg("Acceptance not yet met"))
      : m(msg("Acceptance pending"));
  const originalVerdict =
    acceptance.reviewVerdict === undefined ? null : m(VERDICT_LABELS[acceptance.reviewVerdict]);

  return (
    <div
      className="grid min-w-0 grid-cols-1 gap-1 rounded-lg border border-border/60 bg-card/40 px-2.5 py-2 text-xs"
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
      {calibrated && effectiveVerdict != null ? (
        <div
          className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs"
          data-partner-verdict-calibrated={effectiveVerdict}
        >
          {effectiveVerdict === "pass" && acceptance.reviewVerdict === "changes_needed" ? (
            <span className="rounded bg-success/11 px-1 font-medium text-success-foreground">
              {m(msg("Passed with advice only"))}
            </span>
          ) : null}
          {originalVerdict === null ? null : (
            <span className="text-muted-foreground">
              {`${m(msg("Original verdict"))}: ${originalVerdict}`}
            </span>
          )}
        </div>
      ) : null}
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
      {openFindings.length > 0 || redesignRequired ? (
        <div
          className="grid min-w-0 grid-cols-1 gap-0.5 text-2xs"
          data-partner-open-blockers="true"
        >
          {redesignRequired ? (
            <div
              className="font-medium text-warning-foreground"
              data-partner-redesign-required="true"
            >
              {m(msg("Design review needed"))}
            </div>
          ) : null}
          {openFindings.length > 0 ? (
            <ul className="grid min-w-0 grid-cols-1 gap-0.5">
              {keyFindings(visibleFindings).map(({ key, finding }) => (
                <li key={key} className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span
                    className="shrink-0 rounded bg-muted px-1 text-3xs text-muted-foreground"
                    data-partner-finding-dimension={finding.dimension}
                  >
                    {m(MODEL_PARTNER_REVIEW_DIMENSION_LABELS[finding.dimension])}
                  </span>
                  <span
                    className={
                      finding.severity === "blocking"
                        ? "min-w-0 flex-1 truncate text-warning-foreground"
                        : "min-w-0 flex-1 truncate text-muted-foreground"
                    }
                  >
                    {finding.summary}
                  </span>
                  <FindingBadges finding={finding} />
                  {(finding.stalledRounds ?? 0) > 0 ? (
                    <span
                      className="shrink-0 text-3xs text-warning-foreground"
                      data-partner-finding-stalled={finding.stalledRounds}
                    >
                      {m(stalledRoundsMessage(finding.stalledRounds ?? 0))}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {openFindings.length > 3 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="micro"
                variant="ghost"
                aria-expanded={moreExpanded}
                data-partner-more-findings={openFindings.length - 3}
                onClick={() => setMoreExpanded(!moreExpanded)}
              >
                {moreExpanded
                  ? m(msg("Show fewer"))
                  : m(msg`And ${{ count: openFindings.length - 3 }} more open findings`)}
              </Button>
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

function InterventionButtons(props: {
  readonly control: ModelPartnerControlState;
  readonly onIntervene: (action: ModelPartnerInterventionAction) => void;
  readonly canIntervene: boolean;
}) {
  const m = useMessages();
  const { control, onIntervene } = props;
  const disabled = !props.canIntervene;
  return (
    <div className="flex flex-wrap items-center gap-1">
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
  );
}

/** `Implement → Review → Fix`, one node per step. A step that ran as its own thread opens it. */
function RelayTrack(props: {
  readonly steps: ReadonlyArray<ModelPartnerTurnStep>;
  readonly catalog: ModelPartnerCatalog;
  /** Opens a step's thread where it ran: in its linked environment when that is not this one. */
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId | undefined) => void;
}) {
  const m = useMessages();
  if (props.steps.length === 0) {
    return <p className="text-xs text-muted-foreground">{m(msg("No steps yet"))}</p>;
  }
  return (
    <div className="flex min-w-0 items-stretch overflow-x-auto [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {props.steps.map((step, index) => {
        const label = m(PARTNER_STEP_LABELS[step.id]);
        const threadId = step.subagentThreadId;
        const visualStatus = isUnstartedModelImplement(step) ? "idle" : step.status;
        const role =
          step.roleTarget === null
            ? null
            : step.roleTarget.kind === "lead"
              ? m(LEAD_LABEL)
              : modelPartnerModelLabel(props.catalog, step.roleTarget.selection, {
                  remote: step.roleTarget.environmentId !== undefined,
                });
        // The tile's mark and its color say the step's state; the line under the name says who ran it.
        const body = (
          <>
            <span
              className={cn(
                "relative flex size-6 shrink-0 items-center justify-center rounded-md",
                STEP_NODE_TONE[visualStatus],
              )}
            >
              {stepStatusIcon(visualStatus)}
              <span className="sr-only">{m(STEP_STATUS_LABELS[visualStatus])}</span>
            </span>
            <span className="grid min-w-0 flex-1 gap-0 text-start">
              <span className="flex min-w-0 items-center gap-1">
                <span
                  className="min-w-0 truncate text-xs font-medium text-foreground"
                  data-model-partner-step={step.id}
                  data-status={visualStatus}
                >
                  {label}
                </span>
                {threadId === undefined ? null : (
                  <ArrowUpRightIcon
                    aria-hidden="true"
                    className="size-3 shrink-0 text-muted-foreground/70"
                  />
                )}
              </span>
              <span className="min-w-0 truncate text-2xs text-muted-foreground" dir="auto">
                {role}
              </span>
            </span>
          </>
        );
        return (
          <div key={step.id} className="contents">
            {index > 0 ? (
              <span
                aria-hidden="true"
                className={cn(
                  "mx-1 w-3 shrink-0 self-center rounded-full",
                  props.steps[index - 1]?.status === "done" ? "bg-success/65" : "bg-foreground/14",
                )}
              />
            ) : null}
            {threadId === undefined ? (
              <div
                className={cn(
                  "flex min-w-30 flex-1 items-center gap-2 rounded-md border px-2 py-1.5",
                  STEP_NODE_FRAME[visualStatus],
                )}
              >
                {body}
              </div>
            ) : (
              <button
                type="button"
                aria-label={label}
                data-model-partner-open-thread="true"
                onClick={() => props.onOpenThread(threadId, step.subagentEnvironmentId)}
                className={cn(
                  "flex min-w-30 flex-1 cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 outline-none transition-colors motion-reduce:transition-none hover:border-foreground/24 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  STEP_NODE_FRAME[step.status],
                )}
              >
                {body}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function RelayPanel(props: {
  readonly baseId: string;
  readonly steps: ReadonlyArray<ModelPartnerTurnStep>;
  readonly catalog: ModelPartnerCatalog;
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId | undefined) => void;
  readonly control: ModelPartnerControlState | null;
  readonly onIntervene: (action: ModelPartnerInterventionAction) => void;
  readonly canIntervene: boolean;
}) {
  const m = useMessages();
  const { control } = props;
  return (
    <div
      role="tabpanel"
      id={`${props.baseId}:panel`}
      aria-labelledby={`${props.baseId}:tab:relay`}
      className="grid gap-2 rounded-lg border border-border/60 bg-muted/30 p-2"
    >
      <RelayTrack steps={props.steps} catalog={props.catalog} onOpenThread={props.onOpenThread} />
      {control === null ? null : (
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-md border border-border/40 bg-card px-2 py-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                control.paused || control.stopped ? "bg-muted-foreground/50" : "bg-info",
              )}
            />
            {control.bonusFixBudget > 0 ? (
              <span>
                {m(msg("Bonus fix budget:"))} <span>+{control.bonusFixBudget}</span>
              </span>
            ) : null}
            {control.skipReviewCount > 0 ? (
              <span>{m(msg("Next review will be skipped"))}</span>
            ) : null}
          </div>
          <InterventionButtons
            control={control}
            onIntervene={props.onIntervene}
            canIntervene={props.canIntervene}
          />
        </div>
      )}
    </div>
  );
}

type BlockerView = "stack" | "list";

/**
 * The review's open blocking findings, one at a time or as a list, in a fixed height so the
 * drawer never grows over the thread. A finding carries only what the reviewer wrote: its
 * summary, dimension and status.
 */
function OpenBlockersPanel(props: {
  readonly baseId: string;
  readonly findings: ReadonlyArray<ModelPartnerFindingItem>;
  readonly redesignRequired: boolean;
  readonly view: BlockerView;
  readonly onViewChange: (view: BlockerView) => void;
}) {
  const m = useMessages();
  const [index, setIndex] = useState(0);
  const [reproIndex, setReproIndex] = useState<number | null>(null);
  const count = props.findings.length;
  // Findings close while a later one is showing, so the index is held to what is left.
  const current = Math.min(index, count - 1);
  const finding = props.findings[current];
  const hasReproduction = finding?.reproduction !== undefined;
  const showRepro = hasReproduction && reproIndex === current;
  const reproductionPanel =
    finding === undefined || !showRepro ? null : (
      <div
        data-partner-finding-reproduction="true"
        dir="auto"
        className={cn(
          "min-h-0 overflow-y-auto text-xs break-words text-foreground",
          props.view === "list"
            ? "h-full rounded-lg border border-border/60 bg-card px-2.5 py-1.5"
            : "flex-1",
        )}
      >
        {props.view === "list" ? (
          <p className="mb-1 text-2xs font-medium text-muted-foreground">{finding.summary}</p>
        ) : null}
        {finding.reproduction}
      </div>
    );
  const reproductionToggle = hasReproduction ? (
    <Button
      size="micro"
      variant="ghost"
      aria-expanded={showRepro}
      data-partner-finding-reproduction-toggle="true"
      onClick={() => setReproIndex(showRepro ? null : current)}
    >
      {m(msg("Reproducible counterexample"))}
    </Button>
  ) : null;

  return (
    <div
      role="tabpanel"
      id={`${props.baseId}:panel`}
      aria-labelledby={`${props.baseId}:tab:blockers`}
      data-partner-blocker-view={props.view}
      className="grid h-30.5 grid-rows-[minmax(0,1fr)_auto] gap-1"
    >
      {finding === undefined ? null : props.view === "list" ? (
        <>
          {reproductionPanel ?? (
            <ul className="grid h-full min-h-0 content-start gap-0.5 overflow-y-auto rounded-lg border border-border/60 bg-muted/30 p-1">
              {keyFindings(props.findings).map(({ key, finding: item }, itemIndex) => (
                <li key={key}>
                  <button
                    type="button"
                    aria-current={itemIndex === current ? "true" : undefined}
                    onClick={() => {
                      setIndex(itemIndex);
                      props.onViewChange("stack");
                    }}
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-md border px-1.5 py-1 text-start text-xs outline-none transition-colors motion-reduce:transition-none hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.09]",
                      itemIndex === current
                        ? "border-border/60 bg-card"
                        : "border-transparent bg-card/60",
                    )}
                  >
                    <span className="w-4 shrink-0 text-2xs text-muted-foreground tabular-nums">
                      {itemIndex + 1}
                    </span>
                    <span className="min-w-0 flex-1 truncate" dir="auto">
                      {item.summary}
                    </span>
                    <FindingBadges finding={item} />
                    {(item.stalledRounds ?? 0) > 0 ? (
                      <span
                        className="shrink-0 text-3xs text-warning-foreground"
                        data-partner-finding-stalled={item.stalledRounds}
                      >
                        {m(stalledRoundsMessage(item.stalledRounds ?? 0))}
                      </span>
                    ) : null}
                    <span className="shrink-0 rounded bg-muted px-1 text-3xs text-muted-foreground">
                      {m(MODEL_PARTNER_REVIEW_DIMENSION_LABELS[item.dimension])}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex min-h-5 items-center justify-between gap-2">
            {props.redesignRequired ? (
              <span
                className="min-w-0 truncate text-2xs font-medium text-warning-foreground"
                data-partner-redesign-required="true"
              >
                {m(msg("Design review needed"))}
              </span>
            ) : (
              <span />
            )}
            {reproductionToggle}
          </div>
        </>
      ) : (
        <>
          <div className="relative min-h-0 pt-3">
            {count > 2 ? (
              <span
                aria-hidden="true"
                className="absolute inset-x-5 top-0 h-17.5 rounded-lg border border-border/40 bg-foreground/[0.04]"
              />
            ) : null}
            {count > 1 ? (
              <span
                aria-hidden="true"
                className="absolute inset-x-2.5 top-1.5 h-17.5 rounded-lg border border-border/60 bg-foreground/[0.06]"
              />
            ) : null}
            <article
              data-partner-blocker-index={current}
              className="relative flex h-18.5 flex-col justify-between gap-1 overflow-hidden rounded-lg border border-border/60 bg-card px-3 py-2"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-2xs font-semibold text-warning-foreground">
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
                <span
                  className="truncate rounded bg-warning/8 px-1 text-3xs"
                  data-partner-finding-dimension={finding.dimension}
                >
                  {m(MODEL_PARTNER_REVIEW_DIMENSION_LABELS[finding.dimension])}
                </span>
                <FindingBadges finding={finding} />
                {(finding.stalledRounds ?? 0) > 0 ? (
                  <span
                    className="min-w-0 truncate font-normal text-warning-foreground"
                    data-partner-finding-stalled={finding.stalledRounds}
                  >
                    {m(stalledRoundsMessage(finding.stalledRounds ?? 0))}
                  </span>
                ) : null}
              </div>
              {reproductionPanel ?? (
                <p className="line-clamp-2 min-h-0 text-xs font-medium text-foreground" dir="auto">
                  {finding.summary}
                </p>
              )}
            </article>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                {current + 1} / {count}
              </span>
              {props.redesignRequired ? (
                <span
                  className="min-w-0 truncate text-2xs font-medium text-warning-foreground"
                  data-partner-redesign-required="true"
                >
                  {m(msg("Design review needed"))}
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-1">
              {reproductionToggle}
              <Button
                size="micro"
                variant="outline"
                aria-label={m(msg("Previous blocker"))}
                disabled={current === 0}
                onClick={() => setIndex(current - 1)}
              >
                <ChevronLeftIcon />
              </Button>
              <Button
                size="micro"
                variant="outline"
                aria-label={m(msg("Next blocker"))}
                disabled={current >= count - 1}
                onClick={() => setIndex(current + 1)}
              >
                <ChevronRightIcon />
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

type DrawerTab = "relay" | "blockers" | "acceptance";

/**
 * The composer's one partner strip: the partner in use and what its latest turn did, most
 * pressing first, with the turn's steps, open blockers and acceptance folded away underneath.
 * The caller keys it by thread and turn so each turn starts folded.
 */
export function TurnModelPartnerStrip(props: {
  /** The thread's latest turn under a partner; null when it has nothing to show. */
  readonly turn: TurnPartnerPresentation | null;
  /** The partner the thread or draft runs with, when the composer picks one. */
  readonly partner?: ComposerModelPartner | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const baseId = useId();
  const { turn, partner } = props;
  const [expanded, setExpanded] = useState(false);
  const [tab, setTab] = useState<DrawerTab>("relay");
  const [blockerView, setBlockerView] = useState<BlockerView>("stack");
  const state = turn?.state ?? NO_TURN_PARTNER_STATE;
  const control = turn?.control ?? null;
  const display = describePartnerDisplay(turn, partner, m);
  const status = describeStrip(display);
  const inUseItem =
    partner === undefined ? null : (composerModelPartnerBannerItems(partner, m)[0] ?? null);
  if (turn === null && inUseItem === null) return null;

  const openBlockers = state.acceptance?.findings.filter(isOpenBlocker) ?? NO_FINDINGS;
  const tabs: ReadonlyArray<{
    readonly id: DrawerTab;
    readonly label: string | Msg;
    /** What the tab holds, shown beside its label. */
    readonly count?: string;
  }> = [
    { id: "relay", label: msg("Relay and controls") },
    ...(openBlockers.length > 0
      ? [
          {
            id: "blockers" as const,
            label: msg("Open blockers"),
            count: String(openBlockers.length),
          },
        ]
      : []),
    ...(state.acceptance != null && state.acceptance.items.length > 0
      ? [
          {
            id: "acceptance" as const,
            label: msg("Acceptance"),
            count: `${state.acceptance.items.filter((item) => item.status === "pass").length}/${state.acceptance.items.length}`,
          },
        ]
      : []),
  ];
  const activeTab = tabs.some((candidate) => candidate.id === tab) ? tab : "relay";
  const canExpand = state.steps.length > 0 || control !== null || tabs.length > 1;
  const identity = partner?.activePartner?.name ?? turn?.partnerName ?? m(msg("Solo"));
  const drawerId = `${baseId}:drawer`;
  const switchToSolo =
    partner === undefined || partner.activePartner === null
      ? null
      : () => partner.selectPartner(null);
  const primaryAction = (): ReactNode => {
    if (turn?.notice === "review") {
      return (
        <Button
          size="xs"
          variant="warning-outline"
          disabled={turn.reviewerUnavailable !== null}
          onClick={turn.onRunReviewer}
        >
          {m(msg("Run reviewer"))}
        </Button>
      );
    }
    if (turn?.notice === "save") {
      return (
        <Button size="xs" onClick={turn.onSavePartner}>
          {m(msg("Save partner"))}
        </Button>
      );
    }
    if (turn?.state.canRequestManualReview === true) {
      return (
        <Button
          size="xs"
          variant="ghost"
          disabled={turn.reviewerUnavailable !== null}
          onClick={turn.onRunReviewer}
        >
          {m(msg("Run reviewer"))}
        </Button>
      );
    }
    if (inUseItem?.id === "model-partner-unavailable" && switchToSolo !== null) {
      return (
        <Button size="xs" variant="warning-outline" onClick={switchToSolo}>
          {m(msg("Switch to solo"))}
        </Button>
      );
    }
    // With nothing to open, leaving the partner is the strip's one action; otherwise it sits in the drawer.
    if (!canExpand && switchToSolo !== null) {
      return (
        <Button size="xs" variant="ghost" onClick={switchToSolo}>
          {m(msg("Switch to solo"))}
        </Button>
      );
    }
    return null;
  };
  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "ArrowRight" &&
      event.key !== "ArrowLeft" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    const index = buttons.findIndex((button) => button === event.target);
    if (index < 0 || buttons.length < 2) return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
    buttons[next]?.click();
  };
  const pillClass = cn(
    "inline-flex h-6 min-w-0 max-w-44 shrink-0 items-center gap-1.5 rounded-full border pe-2 ps-1.5 text-xs font-semibold",
    PARTNER_TONE_PILL[status.tone],
  );
  const pillContent = (
    <>
      <MatrixGlyph pattern={status.pattern} live={status.live} />
      <span className="min-w-0 truncate" dir="auto">
        {identity}
      </span>
    </>
  );

  return (
    <ComposerBanner.Root
      variant={status.tone === "warn" ? "warning" : "default"}
      density="comfortable"
      data-chat-composer-collapsed-controls="true"
      data-model-partner-strip="true"
      data-partner-tone={status.tone}
    >
      <div className="flex min-w-0 items-center justify-between gap-x-2 ps-1 pe-0.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {canExpand ? (
            <button
              type="button"
              aria-label={gt`Partner: ${{ partner: identity }}`}
              aria-expanded={expanded}
              aria-controls={drawerId}
              data-model-partner-pill="true"
              onClick={() => setExpanded(!expanded)}
              className={cn(
                pillClass,
                "cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              )}
            >
              {pillContent}
            </button>
          ) : (
            <span className={pillClass} data-model-partner-pill="true">
              {pillContent}
            </span>
          )}
          <div className="grid min-w-0 flex-1 gap-0 text-xs leading-4">
            {status.text == null ? null : (
              <span
                role="status"
                className={cn("min-w-0 truncate font-medium", PARTNER_TONE_TEXT[status.tone])}
              >
                {status.text}
              </span>
            )}
            {status.detail === null ? null : (
              <span className="min-w-0 truncate text-muted-foreground" dir="auto">
                {status.detail}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {primaryAction()}
          {turn !== null && (turn.notice === "save" || turn.notice === "review") ? (
            <ComposerBanner.Dismiss aria-label={m(msg("Dismiss"))} onClick={turn.onDismiss} />
          ) : null}
          {canExpand ? (
            <Button
              size="xs"
              variant="ghost"
              aria-expanded={expanded}
              aria-controls={drawerId}
              data-model-partner-expand="true"
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? m(msg("Collapse")) : m(msg("Expand"))}
              <ChevronDownIcon
                aria-hidden="true"
                className={cn(
                  "size-3.5 transition-transform duration-150 motion-reduce:transition-none motion-reduce:transform-none",
                  expanded && "rotate-180",
                )}
              />
            </Button>
          ) : null}
        </div>
      </div>
      {expanded && turn !== null ? (
        <div id={drawerId} className="mt-2 grid gap-2 border-t border-border/40 ps-1 pe-0.5 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <div
              role="tablist"
              aria-label={m(msg("Partner details"))}
              onKeyDown={onTabKeyDown}
              className="inline-flex items-center gap-0.5 rounded-lg border border-border/60 bg-muted/40 p-0.5"
            >
              {tabs.map((candidate) => {
                const selected = candidate.id === activeTab;
                return (
                  <button
                    key={candidate.id}
                    type="button"
                    role="tab"
                    id={`${baseId}:tab:${candidate.id}`}
                    aria-selected={selected}
                    aria-controls={`${baseId}:panel`}
                    tabIndex={selected ? 0 : -1}
                    data-partner-tab={candidate.id}
                    onClick={() => setTab(candidate.id)}
                    className={cn(
                      "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium outline-none transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      selected
                        ? "border-border bg-card text-foreground"
                        : "border-transparent text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {m(candidate.label)}
                    {candidate.count === undefined ? null : (
                      <span
                        data-partner-tab-count={candidate.id}
                        className={cn(
                          "inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-3xs font-semibold tabular-nums",
                          candidate.id === "blockers"
                            ? "bg-warning/11 text-warning-foreground"
                            : "bg-foreground/[0.07] text-muted-foreground",
                        )}
                      >
                        {candidate.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="flex items-center gap-1">
              {activeTab === "blockers" ? (
                <ToggleGroup
                  variant="segmented"
                  size="segmented"
                  value={[blockerView]}
                  onValueChange={([next]) => {
                    if (next === "stack" || next === "list") setBlockerView(next);
                  }}
                  aria-label={m(msg("Blocker view"))}
                >
                  <ToggleGroupItem value="stack">
                    {m(msg({ context: "noun: a stack of cards" })`Stack`)}
                  </ToggleGroupItem>
                  <ToggleGroupItem value="list">
                    {m(msg({ context: "noun: a list" })`List`)}
                  </ToggleGroupItem>
                </ToggleGroup>
              ) : null}
              {switchToSolo !== null && inUseItem?.id !== "model-partner-unavailable" ? (
                <Button size="xs" variant="ghost" onClick={switchToSolo}>
                  {m(msg("Switch to solo"))}
                </Button>
              ) : null}
            </div>
          </div>
          {activeTab === "relay" ? (
            <RelayPanel
              baseId={baseId}
              steps={state.steps}
              catalog={turn.catalog}
              onOpenThread={turn.onOpenThread}
              control={control}
              onIntervene={turn.onIntervene}
              canIntervene={turn.canIntervene}
            />
          ) : activeTab === "blockers" ? (
            <OpenBlockersPanel
              baseId={baseId}
              findings={openBlockers}
              redesignRequired={isModelPartnerRedesignRequired(state.acceptance)}
              view={blockerView}
              onViewChange={setBlockerView}
            />
          ) : state.acceptance == null ? null : (
            <div
              role="tabpanel"
              id={`${baseId}:panel`}
              aria-labelledby={`${baseId}:tab:acceptance`}
              className="max-h-[min(14rem,40dvh)] overflow-y-auto"
            >
              <PartnerAcceptanceSummary acceptance={state.acceptance} />
            </div>
          )}
        </div>
      ) : null}
    </ComposerBanner.Root>
  );
}
