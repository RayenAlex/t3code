import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { CheckCircle2, FileCode2, GitBranch } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useDockCopy } from "../../host/panelContext";
import type { StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardRecoverCard } from "./StewardRecoverCard";
import type { StewardReportViewPayload } from "./stewardSchemas";
import type { StewardActiveGate } from "./useChiefStewardRun";

export interface StewardReportPaneProps {
  readonly environmentId: EnvironmentId | null;
  readonly reportView: StewardReportViewPayload | null;
  readonly activeGate: StewardActiveGate | null;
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

export function StewardReportPane({
  environmentId,
  reportView,
  activeGate,
  onOpenThread,
}: StewardReportPaneProps) {
  const copy = useDockCopy();
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "chief-steward signoff answer",
    reportFailure: false,
  });

  const [showFiles, setShowFiles] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSignoff = async (
    choice: "accept_pr" | "accept_local" | "cancel" | "confirm_deliver" | "abort",
  ) => {
    if (busy || environmentId === null || activeGate?.kind !== "signoff" || !canAnswer) return;
    setBusy(true);
    setError(null);
    const result = await answerQuestion({
      environmentId,
      input: {
        runId: activeGate.question.runId,
        name: activeGate.question.name,
        choice,
      },
    });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setError(extractFailure(result));
    }
  };

  const lateInterjections =
    activeGate?.kind === "signoff" ? (activeGate.data?.lateInterjections ?? []) : [];
  const keyedLateInterjections = (() => {
    const seen = new Map<string, number>();
    return lateInterjections.map((msgText) => {
      const count = (seen.get(msgText) ?? 0) + 1;
      seen.set(msgText, count);
      return { key: `${msgText}#${count}`, text: msgText };
    });
  })();

  return (
    <section data-steward-report-pane="" className="flex flex-col gap-3">
      {environmentId !== null && activeGate?.kind === "recover" && (
        <StewardRecoverCard
          environmentId={environmentId}
          question={activeGate.question}
          data={activeGate.data}
          onOpenThread={onOpenThread}
        />
      )}

      {reportView === null ? (
        <div className="rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground">
          {copy.stewardReportWaitingAssemble}
        </div>
      ) : (
        <div className="flex flex-col gap-3 rounded-xl border border-border bg-background p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">
              {reportView.delivered ? copy.stewardReportDeliveredKicker : copy.stewardReportKicker}
            </span>
            <Badge size="sm" variant="success">
              {reportView.delivered ? copy.stewardReportDeliveredPill : copy.stewardReportGreenPill}
            </Badge>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {reportView.trustCards.map((card) => (
              <div
                key={card.key}
                data-steward-trust-card={card.key}
                className="flex flex-col gap-1 rounded-lg border border-border bg-card p-2.5"
              >
                <span className="text-2xs text-muted-foreground">{card.label}</span>
                <span className="text-xs font-bold text-success-foreground">
                  {card.statusLabel}
                </span>
                <span className="text-2xs text-muted-foreground">{card.detail}</span>
              </div>
            ))}
          </div>

          {reportView.highlights.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <span className="text-2xs font-semibold text-muted-foreground">
                {copy.stewardReportHighlightsLabel}
              </span>
              {reportView.highlights.map((text) => (
                <div
                  key={text}
                  className="flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground"
                >
                  <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-success-foreground" />
                  <span>{text}</span>
                </div>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <div className="flex items-center gap-1.5">
              <GitBranch className="size-3.5" />
              <span>{copy.stewardReportBranchLabel}:</span>
              <span className="font-mono text-foreground">{reportView.branch}</span>
            </div>

            {reportView.changedFiles.length > 0 && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setShowFiles((prev) => !prev)}
              >
                <FileCode2 className="size-3.5" />
                {showFiles
                  ? copy.stewardReportHideFilesBtn
                  : copy.stewardReportChangedFilesBtn.replace(
                      "{count}",
                      String(reportView.changedFiles.length),
                    )}
              </Button>
            )}
          </div>

          {showFiles && reportView.changedFiles.length > 0 && (
            <ul className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border bg-card p-2.5 font-mono text-2xs text-muted-foreground">
              {reportView.changedFiles.map((file) => (
                <li key={file} className="truncate">
                  {file}
                </li>
              ))}
            </ul>
          )}

          {lateInterjections.length > 0 && (
            <div className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs">
              <p className="font-medium text-warning-foreground">
                {copy.stewardReportLateNotice.replace("{count}", String(lateInterjections.length))}
              </p>
              <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-muted-foreground">
                {keyedLateInterjections.map((item) => (
                  <li key={item.key}>{item.text}</li>
                ))}
              </ul>
            </div>
          )}

          {error !== null && <div className="text-xs text-destructive">{error}</div>}

          {activeGate?.kind === "signoff" && (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
              {!canAnswer && (
                <span className="mr-auto text-xs text-warning-foreground">
                  {copy.stewardPermissionDenied}
                </span>
              )}

              {lateInterjections.length > 0 ? (
                <>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={!canAnswer || busy}
                    onClick={() => void handleSignoff("abort")}
                  >
                    {copy.stewardReportCancelBtn}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    disabled={!canAnswer || busy}
                    onClick={() => void handleSignoff("confirm_deliver")}
                  >
                    {busy ? copy.stewardSubmittingGate : copy.stewardReportConfirmLateBtn}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={!canAnswer || busy}
                    onClick={() => void handleSignoff("cancel")}
                  >
                    {copy.stewardReportCancelBtn}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-steward-signoff-local=""
                    disabled={!canAnswer || busy}
                    onClick={() => void handleSignoff("accept_local")}
                  >
                    {copy.stewardReportAcceptLocalBtn}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    data-steward-signoff-accept=""
                    disabled={!canAnswer || busy}
                    onClick={() => void handleSignoff("accept_pr")}
                  >
                    {busy ? copy.stewardSubmittingGate : copy.stewardReportAcceptPrBtn}
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
