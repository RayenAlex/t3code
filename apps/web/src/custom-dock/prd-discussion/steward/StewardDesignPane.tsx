import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { CheckCircle2 } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Textarea } from "../../../components/ui/textarea";
import { cn } from "../../../lib/utils";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useDockCopy } from "../../host/panelContext";
import { StewardLivePanel, type StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardRecoverCard } from "./StewardRecoverCard";
import type { StewardDesignViewPayload } from "./stewardSchemas";
import type { StewardActiveGate, StewardRosterMemberState } from "./useChiefStewardRun";

export interface StewardDesignPaneProps {
  readonly environmentId: EnvironmentId | null;
  readonly runId: string | null;
  readonly designView: StewardDesignViewPayload | null;
  readonly activeGate: StewardActiveGate | null;
  readonly activeDesignMember: StewardRosterMemberState | null;
  readonly onOpenThread?: ((target: StewardThreadOpenTarget) => void) | undefined;
}

function extractFailure(result: {
  readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"];
}): string {
  const failure = squashAtomCommandFailure(result);
  if (failure !== null && typeof failure === "object") {
    const { problem, message } = failure as {
      readonly problem?: unknown;
      readonly message?: unknown;
    };
    if (typeof problem === "string" && problem.trim() !== "") return problem;
    if (typeof message === "string" && message.trim() !== "") return message;
  }
  return String(failure);
}

export function StewardDesignPane({
  environmentId,
  runId,
  designView,
  activeGate,
  activeDesignMember,
  onOpenThread,
}: StewardDesignPaneProps) {
  const copy = useDockCopy();
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "chief-steward decision answer",
    reportFailure: false,
  });

  const decisionOptions =
    activeGate?.kind === "decision" && activeGate.data !== null
      ? activeGate.data.options
      : (designView?.decisionQuestion.options ?? []);

  const defaultSelected =
    designView?.selectedOptionId ??
    decisionOptions.find((opt) => opt.recommended)?.id ??
    decisionOptions[0]?.id ??
    "";

  const gateKey =
    activeGate?.kind === "decision"
      ? `${activeGate.question.runId}:${activeGate.question.name}`
      : "none";
  const [trackedGateKey, setTrackedGateKey] = useState(gateKey);
  const [selectedOptionId, setSelectedOptionId] = useState(defaultSelected);
  const [note, setNote] = useState("");
  const [reviseOpen, setReviseOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [liveExpanded, setLiveExpanded] = useState(false);

  if (trackedGateKey !== gateKey) {
    setTrackedGateKey(gateKey);
    setSelectedOptionId(defaultSelected);
    setNote("");
    setReviseOpen(false);
    setBusy(false);
    setError(null);
  }

  const handleDecision = async (choice: "approve" | "revise_design" | "cancel") => {
    if (busy || environmentId === null || activeGate?.kind !== "decision" || !canAnswer) return;
    if (choice === "revise_design" && note.trim() === "") {
      setError(copy.stewardDesignRevisePlaceholder);
      return;
    }

    setBusy(true);
    setError(null);
    const reasonPayload =
      choice === "approve"
        ? note.trim() !== ""
          ? `${selectedOptionId}: ${note.trim()}`
          : selectedOptionId
        : note.trim();

    const result = await answerQuestion({
      environmentId,
      input: {
        runId: activeGate.question.runId,
        name: activeGate.question.name,
        choice,
        ...(reasonPayload !== "" ? { reason: reasonPayload } : {}),
      },
    });

    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(extractFailure(result));
    }
  };

  const canRevise =
    activeGate?.kind === "decision" &&
    activeGate.data !== null &&
    activeGate.data.revision < activeGate.data.maxRevisions;

  return (
    <section data-steward-design-pane="" className="flex flex-col gap-3">
      {environmentId !== null && activeGate?.kind === "recover" && (
        <StewardRecoverCard
          environmentId={environmentId}
          question={activeGate.question}
          data={activeGate.data}
          onOpenThread={onOpenThread}
        />
      )}

      {designView === null ? (
        <div className="overflow-hidden rounded-xl border border-info/45 bg-card">
          <button
            type="button"
            onClick={() => setLiveExpanded((prev) => !prev)}
            className="flex w-full items-center justify-between gap-3 p-4 text-left hover:bg-muted/40"
          >
            <div>
              <div className="text-xs font-semibold text-foreground">
                {copy.stewardDesignInProgressKicker}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {copy.stewardDesignInProgressDesc}
              </p>
            </div>
            <Badge size="sm" variant="info">
              {liveExpanded
                ? copy.stewardBuildStateRunningCollapse
                : copy.stewardBuildStateRunningExpand}
            </Badge>
          </button>

          {liveExpanded && environmentId !== null && activeDesignMember !== null && (
            <StewardLivePanel
              environmentId={environmentId}
              threadId={activeDesignMember.threadId}
              runId={runId ?? undefined}
              startedAtMs={activeDesignMember.startedAtMs}
              modelLabel={activeDesignMember.modelLabel}
              fallbackDescription={activeDesignMember.doing}
              onOpenThread={onOpenThread}
            />
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3 rounded-xl border border-border bg-background p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">
              {copy.stewardDesignKicker}
            </span>
            <Badge size="sm" variant="success">
              {copy.stewardDesignInterceptedPill.replace(
                "{count}",
                String(designView.interceptedRisksCount),
              )}
            </Badge>
          </div>

          <div className="flex flex-col gap-2">
            {designView.highlights.map((item) => (
              <div
                key={`${item.title}:${item.detail}`}
                className="flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
              >
                <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-success-foreground" />
                <div className="flex flex-wrap gap-1">
                  <strong className="text-foreground">{item.title}</strong>
                  <span className="text-muted-foreground">{item.detail}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {(activeGate?.kind === "decision" || designView !== null) && (
        <div
          data-steward-decision-card=""
          className="flex flex-col gap-3 rounded-xl border border-warning/45 bg-warning/8 p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              {(activeGate?.kind === "decision" ? activeGate.data?.prompt : undefined) ??
                designView?.decisionQuestion.prompt ??
                copy.stewardDesignDecisionHeading}
            </h3>
            {designView?.approved && (
              <Badge size="sm" variant="success">
                {copy.stewardDesignApprovedBadge}
              </Badge>
            )}
          </div>

          {(activeGate?.kind === "decision"
            ? activeGate.data?.rationale
            : designView?.decisionQuestion.rationale) && (
            <p className="text-xs text-muted-foreground">
              {activeGate?.kind === "decision"
                ? activeGate.data?.rationale
                : designView?.decisionQuestion.rationale}
            </p>
          )}

          {decisionOptions.length > 0 && (
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              {decisionOptions.map((option) => {
                const isSelected =
                  (designView?.approved ? designView.selectedOptionId : selectedOptionId) ===
                  option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    data-steward-decision-option={option.id}
                    disabled={activeGate?.kind !== "decision" || busy}
                    onClick={() => setSelectedOptionId(option.id)}
                    className={cn(
                      "flex flex-col gap-1 rounded-lg border bg-card p-3 text-left transition-colors",
                      isSelected
                        ? "border-primary ring-1 ring-primary/30"
                        : "border-border hover:bg-muted/40",
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground">{option.title}</span>
                      {(option.badge || option.recommended) && (
                        <Badge size="sm" variant={option.recommended ? "success" : "secondary"}>
                          {option.badge || copy.stewardDecisionRecommended}
                        </Badge>
                      )}
                    </div>
                    <p className="text-2xs text-muted-foreground">{option.description}</p>
                  </button>
                );
              })}
            </div>
          )}

          {activeGate?.kind === "decision" && (
            <div className="flex flex-col gap-2">
              <Textarea
                rows={2}
                value={note}
                disabled={busy}
                placeholder={
                  reviseOpen
                    ? copy.stewardDesignRevisePlaceholder
                    : copy.stewardDesignNotePlaceholder
                }
                onChange={(event) => {
                  setNote(event.target.value);
                  setError(null);
                }}
              />

              {!canAnswer && (
                <div className="text-xs text-warning-foreground">
                  {copy.stewardPermissionDenied}
                </div>
              )}

              {error !== null && <div className="text-xs text-destructive">{error}</div>}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">
                  {copy.stewardDesignDecisionFallback}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={!canAnswer || busy}
                    onClick={() => void handleDecision("cancel")}
                  >
                    {copy.stewardDesignCancelBtn}
                  </Button>
                  {canRevise && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={!canAnswer || busy}
                      onClick={() => {
                        if (!reviseOpen) setReviseOpen(true);
                        else void handleDecision("revise_design");
                      }}
                    >
                      {copy.stewardDesignReviseBtn}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    data-steward-design-approve=""
                    disabled={!canAnswer || busy}
                    onClick={() => void handleDecision("approve")}
                  >
                    {busy ? copy.stewardSubmittingGate : copy.stewardDesignApproveBtn}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
