import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { CheckCircle2, FileText, MessageSquarePlus, Paperclip, X } from "lucide-react";
import { useRef, useState, type ChangeEvent } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../../components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../components/ui/select";
import { Textarea } from "../../../components/ui/textarea";
import { randomUUID } from "../../../lib/utils";
import { useVisibleThreadShells } from "../../../state/entities";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useDockCopy } from "../../host/panelContext";
import { WorkflowInstallerCard } from "../views/WorkflowInstallerCard";
import { CHIEF_STEWARD_BUNDLE } from "../workflow/bundledWorkflow";
import type { StewardThreadOpenTarget } from "./StewardLivePanel";
import { StewardRecoverCard } from "./StewardRecoverCard";
import {
  CHIEF_STEWARD_WORKFLOW_NAME,
  type StewardAlignQuestionData,
  type StewardAlignViewPayload,
  type StewardAttachedFile,
  type StewardAttachedThread,
  type StewardTeamConfig,
} from "./stewardSchemas";
import type { StewardActiveGate } from "./useChiefStewardRun";

export interface StewardProjectOption {
  readonly id: ProjectId;
  readonly name: string;
  readonly workspaceRoot: string;
}

export interface StewardAlignPaneProps {
  readonly environmentId: EnvironmentId | null;
  readonly workflowsEnabled: boolean;
  readonly stewardInstalled: boolean;
  readonly projects: ReadonlyArray<StewardProjectOption>;
  readonly selectedProjectRoot: string;
  readonly onSelectProjectRoot: (root: string) => void;
  readonly teamConfig: StewardTeamConfig;
  readonly onOpenTeamConfig: () => void;
  readonly composingNew: boolean;
  readonly alignView: StewardAlignViewPayload | null;
  readonly activeGate: StewardActiveGate | null;
  readonly onStartedRun: (runId: string) => void;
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

export function StewardAlignPane({
  environmentId,
  workflowsEnabled,
  stewardInstalled,
  projects,
  selectedProjectRoot,
  onSelectProjectRoot,
  teamConfig,
  onOpenTeamConfig,
  composingNew,
  alignView,
  activeGate,
  onStartedRun,
  onOpenThread,
}: StewardAlignPaneProps) {
  const copy = useDockCopy();
  const visibleThreads = useVisibleThreadShells(composingNew && environmentId !== null);
  const canStart = useAtomValue(serverEnvironment.startWorkflowRun.permissionAtom(environmentId));
  const canAnswer = useAtomValue(
    serverEnvironment.answerWorkflowQuestion.permissionAtom(environmentId),
  );
  const startRun = useAtomCommand(serverEnvironment.startWorkflowRun, {
    label: "chief-steward start",
    reportFailure: false,
  });
  const answerQuestion = useAtomCommand(serverEnvironment.answerWorkflowQuestion, {
    label: "chief-steward align answer",
    reportFailure: false,
  });

  const [requirement, setRequirement] = useState("");
  const [attachedThreads, setAttachedThreads] = useState<ReadonlyArray<StewardAttachedThread>>([]);
  const [attachedFiles, setAttachedFiles] = useState<ReadonlyArray<StewardAttachedFile>>([]);
  const [threadPickerOpen, setThreadPickerOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseReason, setReviseReason] = useState("");
  const [gateBusy, setGateBusy] = useState(false);
  const [gateError, setGateError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const selectedProject =
    projects.find((p) => p.workspaceRoot === selectedProjectRoot) ?? projects[0] ?? null;
  const projectThreads = visibleThreads
    .filter(
      (thread) =>
        (environmentId === null || thread.environmentId === environmentId) &&
        (selectedProject === null || thread.projectId === selectedProject.id),
    )
    .slice(0, 12);

  const handleFilesSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    if (files.length === 0) return;

    const added: Array<StewardAttachedFile> = [];
    for (const file of files.slice(0, 10)) {
      const isImage = file.type.startsWith("image/");
      let summary = `${Math.max(1, Math.round(file.size / 1024))} KB`;
      if (!isImage && file.size <= 32_768) {
        const text = await file.text().catch(() => "");
        if (text.trim() !== "") {
          summary = text.trim().slice(0, 600);
        }
      }
      added.push({
        name: file.name,
        kind: isImage ? "image" : "file",
        summary,
      });
    }

    setAttachedFiles((prev) => {
      const existingNames = new Set(prev.map((f) => f.name));
      return [...prev, ...added.filter((f) => !existingNames.has(f.name))];
    });
    event.target.value = "";
  };

  const handleLaunch = async () => {
    if (
      starting ||
      environmentId === null ||
      !workflowsEnabled ||
      !stewardInstalled ||
      !canStart ||
      selectedProject === null ||
      requirement.trim() === ""
    ) {
      return;
    }

    setStarting(true);
    setStartError(null);

    const result = await startRun({
      environmentId,
      input: {
        workflow: CHIEF_STEWARD_WORKFLOW_NAME,
        version: 1,
        idempotencyKey: randomUUID(),
        input: {
          requirement: requirement.trim(),
          project: selectedProject.workspaceRoot,
          ...(attachedThreads.length > 0 ? { attachedThreads: [...attachedThreads] } : {}),
          ...(attachedFiles.length > 0 ? { attachedFiles: [...attachedFiles] } : {}),
          team: {
            ...(teamConfig.steward ? { steward: teamConfig.steward } : {}),
            ...(teamConfig.coder ? { coder: teamConfig.coder } : {}),
            ...(teamConfig.auditor ? { auditor: teamConfig.auditor } : {}),
            reviewers: teamConfig.reviewers.map((r) => ({
              id: r.id,
              ...(r.model ? { model: r.model } : {}),
            })),
          },
        },
      },
    });

    setStarting(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setStartError(extractFailure(result));
      }
      return;
    }

    setRequirement("");
    setAttachedThreads([]);
    setAttachedFiles([]);
    onStartedRun(result.value.runId);
  };

  const handleAlignDecision = async (choice: "confirm" | "revise" | "cancel") => {
    if (gateBusy || environmentId === null || activeGate?.kind !== "align" || !canAnswer) {
      return;
    }
    if (choice === "revise" && reviseReason.trim() === "") {
      setGateError(copy.stewardAlignRevisePlaceholder);
      return;
    }

    setGateBusy(true);
    setGateError(null);
    const result = await answerQuestion({
      environmentId,
      input: {
        runId: activeGate.question.runId,
        name: activeGate.question.name,
        choice,
        ...(reviseReason.trim() !== "" ? { reason: reviseReason.trim() } : {}),
      },
    });

    setGateBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setGateError(extractFailure(result));
      }
      return;
    }
    setReviseOpen(false);
    setReviseReason("");
  };

  if (composingNew) {
    const totalSeats = 3 + teamConfig.reviewers.length;
    return (
      <section data-steward-align-composer="" className="flex flex-col gap-3">
        {environmentId !== null && workflowsEnabled && !stewardInstalled && (
          <div className="flex flex-col gap-2 rounded-xl border border-warning/40 bg-warning/8 p-3.5 text-xs">
            <p className="text-foreground">
              {copy.stewardAlignInstallHint.replace("{file}", CHIEF_STEWARD_BUNDLE.filename)}
            </p>
            <WorkflowInstallerCard
              environmentId={environmentId}
              workflowsEnabled={workflowsEnabled}
              installed={stewardInstalled}
              target={CHIEF_STEWARD_BUNDLE}
              compact
            />
          </div>
        )}

        <div className="flex flex-col gap-3 rounded-xl border border-primary/40 bg-background p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">{copy.stewardAlignHeading}</h2>
            <div className="flex flex-wrap items-center gap-2">
              {projects.length > 0 ? (
                <Select
                  value={selectedProject?.workspaceRoot ?? ""}
                  onValueChange={(value) => {
                    if (value) onSelectProjectRoot(value);
                  }}
                >
                  <SelectTrigger size="xs" data-steward-project-select="">
                    <SelectValue>
                      {selectedProject
                        ? `${copy.stewardAlignProjectLabel}: ${selectedProject.name}`
                        : copy.stewardAlignProjectFallback}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {projects.map((proj) => (
                      <SelectItem key={proj.id} value={proj.workspaceRoot}>
                        {proj.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : (
                <Badge size="sm" variant="warning">
                  {copy.stewardAlignNoProject}
                </Badge>
              )}

              <Button
                type="button"
                size="xs"
                variant="outline"
                data-steward-align-team-chip=""
                onClick={onOpenTeamConfig}
              >
                {copy.stewardAlignTeamChip.replace("{count}", String(totalSeats))}
              </Button>
            </div>
          </div>

          <Textarea
            data-steward-align-input=""
            rows={3}
            value={requirement}
            disabled={starting}
            placeholder={copy.stewardAlignPlaceholder}
            onChange={(event) => {
              setRequirement(event.target.value);
              if (startError !== null) setStartError(null);
            }}
          />

          {(attachedThreads.length > 0 || attachedFiles.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {attachedThreads.map((thread) => (
                <Badge key={thread.threadId} size="sm" variant="secondary">
                  <span className="max-w-44 truncate">{thread.title}</span>
                  <button
                    type="button"
                    aria-label={copy.cancel}
                    onClick={() =>
                      setAttachedThreads((prev) =>
                        prev.filter((item) => item.threadId !== thread.threadId),
                      )
                    }
                    className="ml-1 inline-flex items-center text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                </Badge>
              ))}
              {attachedFiles.map((file) => (
                <Badge key={file.name} size="sm" variant="outline">
                  <FileText className="size-3" />
                  <span className="max-w-44 truncate">{file.name}</span>
                  <button
                    type="button"
                    aria-label={copy.cancel}
                    onClick={() =>
                      setAttachedFiles((prev) => prev.filter((item) => item.name !== file.name))
                    }
                    className="ml-1 inline-flex items-center text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                </Badge>
              ))}
            </div>
          )}

          {startError !== null && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/35 bg-destructive/8 px-3 py-2 text-xs text-destructive"
            >
              {startError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Popover open={threadPickerOpen} onOpenChange={setThreadPickerOpen}>
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      data-steward-attach-thread=""
                    />
                  }
                >
                  <MessageSquarePlus className="size-3.5" />
                  {copy.stewardAlignAddThread}
                </PopoverTrigger>
                <PopoverPopup align="start" side="top">
                  <div className="flex w-72 flex-col gap-1.5 p-2">
                    <span className="px-1 text-2xs font-semibold text-muted-foreground">
                      {copy.stewardAlignAddThreadPickerTitle}
                    </span>
                    {projectThreads.length === 0 ? (
                      <p className="px-1 py-2 text-xs text-muted-foreground">
                        {copy.stewardAlignAddThreadEmpty}
                      </p>
                    ) : (
                      projectThreads.map((thread) => {
                        const already = attachedThreads.some((t) => t.threadId === thread.id);
                        return (
                          <button
                            key={thread.id}
                            type="button"
                            onClick={() => {
                              setAttachedThreads((prev) =>
                                already
                                  ? prev.filter((t) => t.threadId !== thread.id)
                                  : [
                                      ...prev,
                                      {
                                        threadId: thread.id,
                                        environmentId: thread.environmentId,
                                        title: thread.title,
                                      },
                                    ],
                              );
                            }}
                            className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted"
                          >
                            <span className="min-w-0 flex-1 truncate">{thread.title}</span>
                            {already && (
                              <CheckCircle2 className="size-3.5 shrink-0 text-success-foreground" />
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                </PopoverPopup>
              </Popover>

              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/*,.md,.txt,.json,.ts,.tsx"
                className="hidden"
                onChange={(event) => void handleFilesSelected(event)}
              />
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-steward-attach-file=""
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip className="size-3.5" />
                {copy.stewardAlignAddFile}
              </Button>
            </div>

            <Button
              type="button"
              size="sm"
              variant="default"
              data-steward-align-submit=""
              disabled={
                starting ||
                environmentId === null ||
                !workflowsEnabled ||
                !stewardInstalled ||
                !canStart ||
                selectedProject === null ||
                requirement.trim() === ""
              }
              onClick={() => void handleLaunch()}
            >
              {starting ? copy.stewardAlignStarting : copy.stewardAlignSubmit}
            </Button>
          </div>
        </div>
      </section>
    );
  }

  const gateData: StewardAlignQuestionData | null =
    activeGate?.kind === "align" ? activeGate.data : null;
  const displaySummary = alignView?.summary ?? gateData?.summary ?? null;
  const displayGoals = alignView?.goalPoints ?? gateData?.goalPoints ?? [];
  const displayAssumptions = alignView?.assumptions ?? gateData?.assumptions ?? [];
  const displayOutOfScope = alignView?.outOfScope ?? gateData?.outOfScope ?? [];
  const displayPlan = alignView?.plan.rationale ?? gateData?.planRationale ?? "";
  const round = alignView?.round ?? gateData?.round ?? 1;
  const canRevise = gateData !== null && gateData.round < gateData.maxRounds;

  return (
    <section data-steward-align-pane="" className="flex flex-col gap-3">
      {environmentId !== null && activeGate?.kind === "recover" && (
        <StewardRecoverCard
          environmentId={environmentId}
          question={activeGate.question}
          data={activeGate.data}
          onOpenThread={onOpenThread}
        />
      )}

      {displaySummary === null ? (
        <div className="rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground">
          {copy.stewardAlignInProgress}
        </div>
      ) : (
        <div className="flex flex-col gap-3 rounded-xl border border-border bg-background p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-muted-foreground">
              {copy.stewardAlignRestateKicker.replace("{round}", String(round))}
            </span>
            {alignView?.confirmed && (
              <Badge size="sm" variant="success">
                {copy.stewardBuildStateDone}
              </Badge>
            )}
          </div>

          <p className="text-sm font-medium text-foreground">{displaySummary}</p>

          {displayGoals.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <span className="text-2xs font-semibold text-muted-foreground">
                {copy.stewardAlignGoalPointsLabel}
              </span>
              {displayGoals.map((goal) => (
                <div
                  key={goal}
                  className="flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground"
                >
                  <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-primary" />
                  <span>{goal}</span>
                </div>
              ))}
            </div>
          )}

          {displayAssumptions.length > 0 && (
            <div className="text-xs text-muted-foreground">
              <strong className="text-foreground">{copy.stewardAlignAssumptionsLabel}: </strong>
              {displayAssumptions.join("；")}
            </div>
          )}

          {displayOutOfScope.length > 0 && (
            <div className="text-xs text-muted-foreground">
              <strong className="text-foreground">{copy.stewardAlignOutOfScopeLabel}: </strong>
              {displayOutOfScope.join("；")}
            </div>
          )}

          {displayPlan !== "" && (
            <div className="rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
              <strong className="text-foreground">{copy.stewardAlignStrategyLabel}: </strong>
              {displayPlan}
            </div>
          )}

          {activeGate?.kind === "align" && (
            <div className="flex flex-col gap-2.5 border-t border-border pt-3">
              {!canAnswer && (
                <div className="text-xs text-warning-foreground">
                  {copy.stewardPermissionDenied}
                </div>
              )}

              {reviseOpen && canRevise && (
                <Textarea
                  rows={2}
                  value={reviseReason}
                  disabled={gateBusy}
                  placeholder={copy.stewardAlignRevisePlaceholder}
                  onChange={(event) => {
                    setReviseReason(event.target.value);
                    setGateError(null);
                  }}
                />
              )}

              {gateError !== null && <div className="text-xs text-destructive">{gateError}</div>}

              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={!canAnswer || gateBusy}
                  onClick={() => void handleAlignDecision("cancel")}
                >
                  {copy.stewardAlignCancelBtn}
                </Button>

                {canRevise && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={!canAnswer || gateBusy}
                    onClick={() => {
                      if (!reviseOpen) {
                        setReviseOpen(true);
                      } else {
                        void handleAlignDecision("revise");
                      }
                    }}
                  >
                    {copy.stewardAlignReviseBtn}
                  </Button>
                )}

                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  data-steward-align-confirm=""
                  disabled={!canAnswer || gateBusy}
                  onClick={() => void handleAlignDecision("confirm")}
                >
                  {gateBusy ? copy.stewardSubmittingGate : copy.stewardAlignConfirmBtn}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
