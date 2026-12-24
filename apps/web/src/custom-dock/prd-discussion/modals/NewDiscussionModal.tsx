import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowRunSubject } from "@t3tools/contracts/workflow";
import { msg, T, useGT, useMessages } from "gt-react";
import { AlertCircle, FileText, Info, Plus, Rocket, Trash2, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../../../components/ui/badge";
import { Button } from "../../../components/ui/button";
import { DIALOG_BACKDROP_CLASS, DIALOG_POPUP_CLASS } from "../../../components/ui/dialog-styles";
import { Input } from "../../../components/ui/input";
import { ScrollArea } from "../../../components/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../../components/ui/select";
import { Switch } from "../../../components/ui/switch";
import { Textarea } from "../../../components/ui/textarea";
import { cn } from "../../../lib/utils";
import type { ProviderInstanceEntry } from "../../../providerInstances";
import { useProjects } from "../../../state/entities";
import { MascotAvatar } from "../avatars/MascotAvatar";
import {
  roleEntryToSeatConfig,
  useRoleLibraryStore,
  type PrdWorkflowStoreClient,
  type StoredPreset,
} from "../roles/roleLibraryStore";
import {
  PRD_DISCUSSION_WORKFLOW_NAME,
  type ModelSpec,
  type PrdDiscussionPayload,
  type SeatConfig,
} from "../schemas";
import { SeatModelPicker } from "./SeatModelPicker";

export interface NewDiscussionProjectOption {
  readonly projectId?: ProjectId | undefined;
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly cwd: string;
}

export interface NewDiscussionStartInput {
  readonly environmentId: EnvironmentId;
  readonly workflow: string;
  readonly input: PrdDiscussionPayload;
  readonly idempotencyKey: string;
  readonly version: number;
  readonly subject?: WorkflowRunSubject | undefined;
}

export interface NewDiscussionModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId | null;
  readonly projects?: ReadonlyArray<NewDiscussionProjectOption> | undefined;
  readonly defaultProject?: string | undefined;
  readonly storeClient?: PrdWorkflowStoreClient | undefined;
  readonly providerInstanceEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly initialSeatRoleIds?: ReadonlyArray<string> | undefined;
  readonly initialModeratorRoleId?: string | undefined;
  readonly previousSessionModels?:
    | {
        readonly moderator?: ModelSpec | undefined;
        readonly seatsByRole?: Readonly<Record<string, ModelSpec>> | undefined;
      }
    | undefined;
  readonly onStartDiscussion?:
    | ((
        request: NewDiscussionStartInput,
      ) => Promise<{ readonly runId: string }> | { readonly runId: string })
    | undefined;
  readonly onStarted?: ((runId: string) => void) | undefined;
}

interface ExampleRequirement {
  readonly id: string;
  readonly chipLabel: string;
  readonly title: string;
  readonly brief: string;
}

const EXAMPLE_REQUIREMENTS: ReadonlyArray<ExampleRequirement> = [
  {
    id: "thread-tags",
    chipLabel: msg("Thread Tags"),
    title: msg("Add thread tagging and filterable labels to T3 Code"),
    brief: msg(
      "Allow users to attach area/priority tags to threads, sync over WebSocket without bloating mobile snapshots, and persist in SQLite.",
    ),
  },
  {
    id: "offline-drafts",
    chipLabel: msg("Offline Drafts"),
    title: msg("Support offline composer drafts with conflict-safe sync"),
    brief: msg(
      "Preserve draft prompts across desktop/mobile reconnects without duplicating queued turns or losing model options.",
    ),
  },
];

interface DraftState {
  readonly title: string;
  readonly brief: string;
  readonly projectCwd: string;
  readonly customProjectMode: boolean;
  readonly presetId: string;
  readonly moderatorRoleId: string;
  readonly moderatorModelOverride: { readonly set: boolean; readonly model: ModelSpec | undefined };
  readonly seatRoleIds: ReadonlyArray<string>;
  readonly seatModelOverrides: Readonly<Record<string, { readonly model: ModelSpec | undefined }>>;
  readonly maxRounds: number;
  readonly maxExtraRounds: number;
  readonly convergeAt: number;
  readonly charBudget: number;
  readonly maxElapsedMinutes: string;
  readonly agentTimeout: string;
  readonly drainSeconds: number;
  readonly crossDomain: boolean;
  readonly rootCause: boolean;
  readonly skipDesign: boolean;
  readonly designGate: boolean;
}

function modelIdentityKey(model: ModelSpec | undefined): string | null {
  if (!model) return null;
  return `${model.instanceId}::${model.model}`;
}

function buildInitialDraft(input: {
  readonly preset: StoredPreset | undefined;
  readonly defaultProjectCwd: string;
  readonly hasProjects: boolean;
  readonly initialSeatRoleIds?: ReadonlyArray<string> | undefined;
  readonly initialModeratorRoleId?: string | undefined;
  readonly previousSessionModels?: NewDiscussionModalProps["previousSessionModels"];
}): DraftState {
  const seatRoleIds =
    input.initialSeatRoleIds && input.initialSeatRoleIds.length >= 2
      ? input.initialSeatRoleIds.slice(0, 5)
      : (input.preset?.seatRoles ?? ["reviewer", "ideator", "auditor"]);
  const moderatorRoleId = input.initialModeratorRoleId ?? input.preset?.moderatorRole ?? "editor";

  const seatModelOverrides: Record<string, { readonly model: ModelSpec | undefined }> = {};
  for (const roleId of seatRoleIds) {
    const prevModel = input.previousSessionModels?.seatsByRole?.[roleId];
    if (prevModel !== undefined) {
      seatModelOverrides[roleId] = { model: prevModel };
    }
  }

  return {
    title: "",
    brief: "",
    projectCwd: input.defaultProjectCwd,
    customProjectMode: !input.hasProjects,
    presetId: input.initialSeatRoleIds ? "custom" : (input.preset?.id ?? "standard"),
    moderatorRoleId,
    moderatorModelOverride:
      input.previousSessionModels?.moderator !== undefined
        ? { set: true, model: input.previousSessionModels.moderator }
        : { set: false, model: undefined },
    seatRoleIds,
    seatModelOverrides,
    maxRounds: input.preset?.maxRounds ?? 3,
    maxExtraRounds: input.preset?.maxExtraRounds ?? 2,
    convergeAt: input.preset?.convergeAt ?? 1,
    charBudget: input.preset?.charBudget ?? 240_000,
    maxElapsedMinutes: "",
    agentTimeout: "30 minutes",
    drainSeconds: 2,
    crossDomain: input.preset?.crossDomain ?? true,
    rootCause: input.preset?.rootCause ?? true,
    skipDesign: input.preset?.skipDesign ?? false,
    designGate: false,
  };
}

function createIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `prd-${hex}`;
  }
  return `prd-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function submitStartDiscussion(
  handler: NonNullable<NewDiscussionModalProps["onStartDiscussion"]>,
  request: NewDiscussionStartInput,
): Promise<
  { readonly ok: true; readonly runId: string } | { readonly ok: false; readonly message: string }
> {
  try {
    const result = await handler(request);
    return { ok: true, runId: result.runId };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export function NewDiscussionModal(props: NewDiscussionModalProps) {
  const gt = useGT();
  const resolve = useMessages();
  const storeProjects = useProjects();
  const store = useRoleLibraryStore(props.environmentId, props.storeClient);

  const projectOptions: ReadonlyArray<NewDiscussionProjectOption> =
    props.projects ??
    storeProjects
      .filter(
        (project) => props.environmentId === null || project.environmentId === props.environmentId,
      )
      .map((project) => ({
        projectId: project.id,
        environmentId: project.environmentId,
        name: project.title,
        cwd: project.workspaceRoot,
      }));

  const defaultProjectCwd = props.defaultProject ?? projectOptions[0]?.cwd ?? "";
  const defaultPreset =
    store.presets.find((entry) => entry.preset.id === "standard")?.preset ??
    store.presets[0]?.preset;

  const [draft, setDraft] = useState<DraftState>(() =>
    buildInitialDraft({
      preset: defaultPreset,
      defaultProjectCwd,
      hasProjects: projectOptions.length > 0,
      initialSeatRoleIds: props.initialSeatRoleIds,
      initialModeratorRoleId: props.initialModeratorRoleId,
      previousSessionModels: props.previousSessionModels,
    }),
  );
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const roleById = new Map(store.roles.map((entry) => [entry.role.id, entry]));
  const activePreset = store.presets.find((entry) => entry.preset.id === draft.presetId)?.preset;

  const resolveSeatModel = (roleId: string): ModelSpec | undefined => {
    const override = draft.seatModelOverrides[roleId];
    if (override !== undefined) return override.model;
    return activePreset?.seatModels?.[roleId] ?? roleById.get(roleId)?.role.defaultModel;
  };

  const resolveModeratorModel = (): ModelSpec | undefined => {
    if (draft.moderatorModelOverride.set) return draft.moderatorModelOverride.model;
    return activePreset?.moderatorModel ?? roleById.get(draft.moderatorRoleId)?.role.defaultModel;
  };

  const applyPreset = (preset: StoredPreset) => {
    const nextOverrides: Record<string, { readonly model: ModelSpec | undefined }> = {};
    for (const roleId of preset.seatRoles) {
      if (preset.seatModels?.[roleId] !== undefined) {
        nextOverrides[roleId] = { model: preset.seatModels[roleId] };
      }
    }

    setDraft({
      ...draft,
      presetId: preset.id,
      seatRoleIds: [...preset.seatRoles],
      moderatorRoleId: preset.moderatorRole,
      seatModelOverrides: nextOverrides,
      moderatorModelOverride:
        preset.moderatorModel !== undefined
          ? { set: true, model: preset.moderatorModel }
          : { set: false, model: undefined },
      maxRounds: preset.maxRounds,
      maxExtraRounds: preset.maxExtraRounds,
      convergeAt: preset.convergeAt,
      charBudget: preset.charBudget,
      crossDomain: preset.crossDomain,
      rootCause: preset.rootCause,
      skipDesign: preset.skipDesign,
    });
    setErrorMessage(null);
  };

  const toggleSeatRole = (roleId: string) => {
    const exists = draft.seatRoleIds.includes(roleId);
    if (exists) {
      if (draft.seatRoleIds.length <= 2) return;
      setDraft({
        ...draft,
        presetId: "custom",
        seatRoleIds: draft.seatRoleIds.filter((id) => id !== roleId),
      });
      return;
    }
    if (draft.seatRoleIds.length >= 5) return;
    setDraft({
      ...draft,
      presetId: "custom",
      seatRoleIds: [...draft.seatRoleIds, roleId],
    });
  };

  const switchedSeats: Array<{
    readonly roleId: string;
    readonly label: string;
    readonly fromModel: string;
    readonly toModel: string;
  }> = [];

  for (const roleId of draft.seatRoleIds) {
    const baseline =
      props.previousSessionModels?.seatsByRole?.[roleId] ?? roleById.get(roleId)?.role.defaultModel;
    const current = resolveSeatModel(roleId);
    if (baseline && current && modelIdentityKey(baseline) !== modelIdentityKey(current)) {
      switchedSeats.push({
        roleId,
        label: roleById.get(roleId)?.role.label ?? roleId,
        fromModel: baseline.model,
        toModel: current.model,
      });
    }
  }
  const modBaseline =
    props.previousSessionModels?.moderator ??
    roleById.get(draft.moderatorRoleId)?.role.defaultModel;
  const resolvedModeratorModel = resolveModeratorModel();
  if (
    modBaseline &&
    resolvedModeratorModel &&
    modelIdentityKey(modBaseline) !== modelIdentityKey(resolvedModeratorModel)
  ) {
    switchedSeats.push({
      roleId: draft.moderatorRoleId,
      label: roleById.get(draft.moderatorRoleId)?.role.label ?? draft.moderatorRoleId,
      fromModel: modBaseline.model,
      toModel: resolvedModeratorModel.model,
    });
  }

  const selectedProjectOption = projectOptions.find((item) => item.cwd === draft.projectCwd);
  const effectiveProjectCwd = draft.projectCwd.trim() || defaultProjectCwd.trim();

  const handleSubmit = async () => {
    if (submitting) return;
    const title = draft.title.trim();
    const brief = draft.brief.trim();
    const requirement = title && brief ? `${title}\n\n${brief}` : title || brief;

    if (!requirement) {
      setErrorMessage(gt`Please enter a requirement title or description.`);
      return;
    }
    if (!effectiveProjectCwd) {
      setErrorMessage(gt`Please select or enter a target project path.`);
      return;
    }
    if (draft.seatRoleIds.length < 2 || draft.seatRoleIds.length > 5) {
      setErrorMessage(gt`Please configure between 2 and 5 debate seats.`);
      return;
    }
    if (!Number.isInteger(draft.maxRounds) || draft.maxRounds < 1 || draft.maxRounds > 8) {
      setErrorMessage(gt`Max rounds must be an integer between 1 and 8.`);
      return;
    }
    if (
      !Number.isInteger(draft.maxExtraRounds) ||
      draft.maxExtraRounds < 0 ||
      draft.maxExtraRounds > 5
    ) {
      setErrorMessage(gt`Max extra rounds must be an integer between 0 and 5.`);
      return;
    }
    if (!Number.isInteger(draft.convergeAt) || draft.convergeAt < 0) {
      setErrorMessage(gt`Convergence threshold must be an integer >= 0.`);
      return;
    }
    if (
      !Number.isInteger(draft.charBudget) ||
      draft.charBudget < 20_000 ||
      draft.charBudget > 2_000_000
    ) {
      setErrorMessage(gt`Character budget must be an integer between 20,000 and 2,000,000.`);
      return;
    }
    const parsedMaxMinutes =
      draft.maxElapsedMinutes.trim() === "" ? undefined : Number(draft.maxElapsedMinutes);
    if (
      parsedMaxMinutes !== undefined &&
      (!Number.isFinite(parsedMaxMinutes) || parsedMaxMinutes <= 0)
    ) {
      setErrorMessage(gt`Max elapsed minutes must be a positive number.`);
      return;
    }
    if (props.environmentId === null) {
      setErrorMessage(gt`No active environment selected.`);
      return;
    }
    if (!props.onStartDiscussion) {
      setErrorMessage(gt`Workflow start handler is not wired on this surface yet.`);
      return;
    }

    const moderatorEntry = roleById.get(draft.moderatorRoleId);
    const moderator: SeatConfig = moderatorEntry
      ? roleEntryToSeatConfig(moderatorEntry, resolvedModeratorModel)
      : {
          role: draft.moderatorRoleId,
          readOnly: true,
          ...(resolvedModeratorModel ? { model: resolvedModeratorModel } : {}),
        };

    const seats: ReadonlyArray<SeatConfig> = draft.seatRoleIds.map((roleId) => {
      const entry = roleById.get(roleId);
      const overrideModel = resolveSeatModel(roleId);
      return entry
        ? roleEntryToSeatConfig(entry, overrideModel)
        : {
            role: roleId,
            ...(overrideModel ? { model: overrideModel } : {}),
          };
    });

    const payload: PrdDiscussionPayload = {
      requirement,
      project: effectiveProjectCwd,
      seats,
      moderator,
      maxRounds: draft.maxRounds,
      maxExtraRounds: draft.maxExtraRounds,
      convergeAt: draft.convergeAt,
      agentTimeout: draft.agentTimeout.trim() || "30 minutes",
      charBudget: draft.charBudget,
      ...(parsedMaxMinutes !== undefined ? { maxElapsedMinutes: parsedMaxMinutes } : {}),
      drainSeconds: Math.max(1, Math.floor(draft.drainSeconds || 2)),
      crossDomain: draft.crossDomain,
      rootCause: draft.rootCause,
      skipDesign: draft.skipDesign,
      designGate: draft.designGate,
    };

    const subjectKey = `${effectiveProjectCwd}::${title || requirement.slice(0, 64)}`;
    const subject: WorkflowRunSubject = {
      kind: PRD_DISCUSSION_WORKFLOW_NAME,
      key: subjectKey,
      address: { project: effectiveProjectCwd, title: title || requirement.slice(0, 64) },
      title: title || requirement.slice(0, 80),
      url: null,
    };

    setErrorMessage(null);
    setSubmitting(true);
    const result = await submitStartDiscussion(props.onStartDiscussion, {
      environmentId: props.environmentId,
      workflow: PRD_DISCUSSION_WORKFLOW_NAME,
      input: payload,
      idempotencyKey: createIdempotencyKey(),
      version: 2,
      subject,
    });
    setSubmitting(false);

    if (!result.ok) {
      setErrorMessage(result.message);
      return;
    }

    props.onStarted?.(result.runId);
    props.onOpenChange(false);
  };

  const moderatorRoleEntry = roleById.get(draft.moderatorRoleId);

  return (
    <DialogPrimitive.Root open={props.open} onOpenChange={props.onOpenChange}>
      {props.open && (
        <DialogPrimitive.Portal>
          <DialogPrimitive.Backdrop className={cn(DIALOG_BACKDROP_CLASS, "z-[110]")} />
          <DialogPrimitive.Viewport className="fixed inset-0 z-[110] grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 [-webkit-app-region:no-drag]">
            <DialogPrimitive.Popup
              className={cn(
                DIALOG_POPUP_CLASS,
                "row-start-2 max-h-[92dvh] w-full max-w-3xl text-popover-foreground",
              )}
              data-prd-new-discussion-modal=""
            >
              <div className="flex items-start justify-between gap-3 border-b border-border px-6 py-4">
                <div>
                  <DialogPrimitive.Title className="flex items-center gap-2 text-base font-semibold">
                    <Rocket className="size-4 text-primary" />
                    <T>New PRD Discussion</T>
                  </DialogPrimitive.Title>
                  <DialogPrimitive.Description className="mt-0.5 text-xs text-muted-foreground">
                    <T>
                      Neutral discovery brief, parallel blind proposals, numbered issue extraction,
                      and multi-round debate.
                    </T>
                  </DialogPrimitive.Description>
                </div>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Close`}
                  onClick={() => props.onOpenChange(false)}
                >
                  <XIcon />
                </Button>
              </div>

              <ScrollArea scrollFade className="min-h-0 flex-1">
                <div className="flex flex-col gap-5 p-6">
                  <section className="flex flex-col gap-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="text-xs font-semibold">
                        <T>Requirement Title &amp; Summary</T>
                      </label>
                      <div className="flex flex-wrap items-center gap-1">
                        {EXAMPLE_REQUIREMENTS.map((example) => (
                          <Button
                            key={example.id}
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() =>
                              setDraft({
                                ...draft,
                                title: resolve(example.title),
                                brief: resolve(example.brief),
                              })
                            }
                          >
                            <FileText className="size-3" />
                            {resolve(example.chipLabel)}
                          </Button>
                        ))}
                      </div>
                    </div>
                    <Input
                      data-prd-nd-title=""
                      value={draft.title}
                      placeholder={gt`e.g. Add thread tagging and filterable labels`}
                      onChange={(event) => {
                        setDraft({ ...draft, title: event.target.value });
                        setErrorMessage(null);
                      }}
                    />
                    <Textarea
                      data-prd-nd-brief=""
                      rows={2}
                      value={draft.brief}
                      placeholder={gt`Optional background, hard constraints, or codebase directories for the discovery brief...`}
                      onChange={(event) => {
                        setDraft({ ...draft, brief: event.target.value });
                        setErrorMessage(null);
                      }}
                    />
                  </section>

                  <section className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-xs font-semibold">
                        <T>Target Project</T>
                      </label>
                      {projectOptions.length > 0 && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() =>
                            setDraft({
                              ...draft,
                              customProjectMode: !draft.customProjectMode,
                              projectCwd: draft.customProjectMode
                                ? (projectOptions[0]?.cwd ?? draft.projectCwd)
                                : draft.projectCwd,
                            })
                          }
                        >
                          {draft.customProjectMode ? (
                            <T>Choose Registered Project</T>
                          ) : (
                            <T>Enter Path Manually</T>
                          )}
                        </Button>
                      )}
                    </div>
                    {!draft.customProjectMode && projectOptions.length > 0 ? (
                      <Select
                        value={selectedProjectOption?.cwd ?? projectOptions[0]?.cwd ?? ""}
                        onValueChange={(value) => {
                          if (value) {
                            setDraft({ ...draft, projectCwd: value });
                            setErrorMessage(null);
                          }
                        }}
                      >
                        <SelectTrigger size="sm" data-prd-nd-project-select="">
                          <SelectValue>
                            {selectedProjectOption
                              ? `${selectedProjectOption.name} (${selectedProjectOption.cwd})`
                              : (projectOptions[0]?.cwd ?? "")}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {projectOptions.map((project) => (
                            <SelectItem key={project.cwd} value={project.cwd}>
                              {`${project.name} (${project.cwd})`}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    ) : (
                      <Input
                        data-prd-nd-project-input=""
                        font="mono"
                        value={draft.projectCwd}
                        placeholder={gt`/path/to/repository`}
                        onChange={(event) => {
                          setDraft({ ...draft, projectCwd: event.target.value });
                          setErrorMessage(null);
                        }}
                      />
                    )}
                  </section>

                  <section className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">
                        <T>1. Quick Preset Templates</T>
                      </span>
                      <Badge size="sm" variant="outline">
                        {draft.presetId === "custom" ? <T>Custom</T> : draft.presetId}
                      </Badge>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      {store.presets.map((entry) => {
                        const selected = draft.presetId === entry.preset.id;
                        return (
                          <button
                            key={entry.key}
                            type="button"
                            data-prd-nd-preset={entry.preset.id}
                            aria-pressed={selected}
                            onClick={() => applyPreset(entry.preset)}
                            className={cn(
                              "flex flex-col items-start gap-1 rounded-xl border p-3 text-left transition-colors",
                              selected
                                ? "border-primary bg-primary/10"
                                : "border-border bg-card hover:bg-accent/50",
                            )}
                          >
                            <div className="flex w-full items-center justify-between gap-2">
                              <span className="truncate text-xs font-semibold">
                                {entry.preset.name}
                              </span>
                              <Badge size="sm" variant="secondary">
                                {gt`${{ count: entry.preset.seatRoles.length }} seats`}
                              </Badge>
                            </div>
                            <span className="line-clamp-2 text-2xs text-muted-foreground">
                              {entry.preset.description}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </section>

                  <section className="flex flex-col gap-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold">
                        <T>2. Moderator &amp; Debate Seats (2 to 5)</T>
                      </span>
                      <span className="text-2xs text-muted-foreground">
                        {gt`${{ count: draft.seatRoleIds.length }} seats selected`}
                      </span>
                    </div>

                    <div className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <MascotAvatar
                            avatarId={moderatorRoleEntry?.role.avatarId ?? "editor"}
                            color={moderatorRoleEntry?.role.color ?? "#8b5cf6"}
                            size={30}
                          />
                          <div>
                            <div className="flex items-center gap-1.5 text-xs font-semibold">
                              <T>Moderator (Read-only, No Verdict Vote)</T>
                            </div>
                            <div className="text-2xs text-muted-foreground">
                              <T>Extracts issues verbatim and merges positions.</T>
                            </div>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Select
                            value={draft.moderatorRoleId}
                            onValueChange={(value) => {
                              if (!value) return;
                              setDraft({
                                ...draft,
                                presetId: "custom",
                                moderatorRoleId: value,
                                moderatorModelOverride: { set: false, model: undefined },
                              });
                            }}
                          >
                            <SelectTrigger size="xs" data-prd-nd-moderator-select="">
                              <SelectValue>
                                {moderatorRoleEntry?.role.label ?? draft.moderatorRoleId}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectPopup>
                              {store.roles.map((entry) => (
                                <SelectItem key={entry.role.id} value={entry.role.id}>
                                  {entry.role.label}
                                </SelectItem>
                              ))}
                            </SelectPopup>
                          </Select>
                          <SeatModelPicker
                            environmentId={props.environmentId}
                            projectId={selectedProjectOption?.projectId ?? null}
                            workspaceCwd={effectiveProjectCwd || null}
                            providerInstanceEntries={props.providerInstanceEntries}
                            value={resolvedModeratorModel}
                            allowClear
                            size="xs"
                            ariaLabel={gt`Moderator model`}
                            onChange={(nextModel) =>
                              setDraft({
                                ...draft,
                                moderatorModelOverride: { set: true, model: nextModel },
                              })
                            }
                          />
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-col gap-2">
                      {draft.seatRoleIds.map((roleId) => {
                        const entry = roleById.get(roleId);
                        const label = entry?.role.label ?? roleId;
                        const readOnly = entry?.role.readOnly ?? true;
                        const avatarId = entry?.role.avatarId ?? roleId;
                        const color = entry?.role.color ?? "#78716c";
                        return (
                          <div
                            key={roleId}
                            data-prd-nd-seat-row={roleId}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2.5"
                          >
                            <div className="flex min-w-0 items-center gap-2.5">
                              <MascotAvatar avatarId={avatarId} color={color} size={30} />
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate text-xs font-semibold">{label}</span>
                                  <Badge size="sm" variant={readOnly ? "secondary" : "info"}>
                                    {readOnly ? <T>Read-only</T> : <T>Writable</T>}
                                  </Badge>
                                </div>
                                {entry && (
                                  <p className="truncate text-2xs text-muted-foreground">
                                    {entry.role.duty}
                                  </p>
                                )}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <SeatModelPicker
                                environmentId={props.environmentId}
                                projectId={selectedProjectOption?.projectId ?? null}
                                workspaceCwd={effectiveProjectCwd || null}
                                providerInstanceEntries={props.providerInstanceEntries}
                                value={resolveSeatModel(roleId)}
                                allowClear
                                size="xs"
                                ariaLabel={gt`Model for ${{ label }}`}
                                onChange={(nextModel) =>
                                  setDraft({
                                    ...draft,
                                    seatModelOverrides: {
                                      ...draft.seatModelOverrides,
                                      [roleId]: { model: nextModel },
                                    },
                                  })
                                }
                              />
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                disabled={draft.seatRoleIds.length <= 2}
                                aria-label={gt`Remove seat ${{ label }}`}
                                onClick={() => toggleSeatRole(roleId)}
                              >
                                <Trash2 className="size-3.5" />
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-2xs text-muted-foreground">
                        <T>Add role:</T>
                      </span>
                      {store.roles
                        .filter((entry) => !draft.seatRoleIds.includes(entry.role.id))
                        .map((entry) => (
                          <Button
                            key={entry.role.id}
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={draft.seatRoleIds.length >= 5}
                            data-prd-nd-add-role={entry.role.id}
                            onClick={() => toggleSeatRole(entry.role.id)}
                          >
                            <Plus className="size-3" />
                            {entry.role.label}
                          </Button>
                        ))}
                    </div>

                    <div
                      data-prd-model-switch-banner={switchedSeats.length > 0 ? "changed" : "info"}
                      className={cn(
                        "flex items-start gap-2.5 rounded-xl border p-3 text-xs",
                        switchedSeats.length > 0
                          ? "border-warning/50 bg-warning/10 text-foreground"
                          : "border-border bg-muted/40 text-muted-foreground",
                      )}
                    >
                      <Info className="mt-0.5 size-4 shrink-0" />
                      <div className="flex flex-col gap-1">
                        <div className="font-medium text-foreground">
                          {switchedSeats.length > 0 ? (
                            <T>
                              Model change detected: switching a seat model starts a new Thread and
                              injects prior remarks in ascending round order.
                            </T>
                          ) : (
                            <T>
                              Session continuation rule: keeping the same model resumes the existing
                              Thread; switching models mid-run starts a new Thread and injects prior
                              verbatim remarks in ascending round order.
                            </T>
                          )}
                        </div>
                        {switchedSeats.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {switchedSeats.map((item) => (
                              <Badge
                                key={item.roleId}
                                size="sm"
                                variant="warning"
                                data-prd-model-switch-changed={item.roleId}
                              >
                                {`${item.label}: ${item.fromModel} -> ${item.toModel}`}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </section>

                  <section className="flex flex-col gap-3 rounded-xl border border-border bg-muted/30 p-4">
                    <span className="text-xs font-semibold">
                      <T>3. Rounds, Budget &amp; Convergence Parameters</T>
                    </span>

                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Max Rounds (1-8)</T>
                        </span>
                        <Input
                          type="number"
                          min={1}
                          max={8}
                          data-prd-nd-max-rounds=""
                          value={draft.maxRounds}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              presetId: "custom",
                              maxRounds: Number(event.target.value),
                            })
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Extra Rounds (0-5)</T>
                        </span>
                        <Input
                          type="number"
                          min={0}
                          max={5}
                          data-prd-nd-max-extra-rounds=""
                          value={draft.maxExtraRounds}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              presetId: "custom",
                              maxExtraRounds: Number(event.target.value),
                            })
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Converge At (&lt;= open issues)</T>
                        </span>
                        <Input
                          type="number"
                          min={0}
                          data-prd-nd-converge-at=""
                          value={draft.convergeAt}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              presetId: "custom",
                              convergeAt: Number(event.target.value),
                            })
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Char Budget</T>
                        </span>
                        <Input
                          type="number"
                          min={20000}
                          max={2000000}
                          step={10000}
                          data-prd-nd-char-budget=""
                          value={draft.charBudget}
                          onChange={(event) =>
                            setDraft({
                              ...draft,
                              presetId: "custom",
                              charBudget: Number(event.target.value),
                            })
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Max Elapsed Minutes (optional)</T>
                        </span>
                        <Input
                          type="number"
                          min={1}
                          placeholder={gt`No limit`}
                          data-prd-nd-max-minutes=""
                          value={draft.maxElapsedMinutes}
                          onChange={(event) =>
                            setDraft({ ...draft, maxElapsedMinutes: event.target.value })
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Agent Timeout</T>
                        </span>
                        <Input
                          data-prd-nd-agent-timeout=""
                          value={draft.agentTimeout}
                          onChange={(event) =>
                            setDraft({ ...draft, agentTimeout: event.target.value })
                          }
                        />
                      </label>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2 text-xs">
                        <span>
                          <T>Cross-domain analogies</T>
                        </span>
                        <Switch
                          checked={draft.crossDomain}
                          onCheckedChange={(checked) =>
                            setDraft({ ...draft, presetId: "custom", crossDomain: checked })
                          }
                        />
                      </div>
                      <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2 text-xs">
                        <span>
                          <T>Underlying root-cause alignment</T>
                        </span>
                        <Switch
                          checked={draft.rootCause}
                          onCheckedChange={(checked) =>
                            setDraft({ ...draft, presetId: "custom", rootCause: checked })
                          }
                        />
                      </div>
                      <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2 text-xs">
                        <span>
                          <T>Skip design prototype stage</T>
                        </span>
                        <Switch
                          checked={draft.skipDesign}
                          onCheckedChange={(checked) =>
                            setDraft({ ...draft, presetId: "custom", skipDesign: checked })
                          }
                        />
                      </div>
                      <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2 text-xs">
                        <span>
                          <T>Require design approval gate</T>
                        </span>
                        <Switch
                          checked={draft.designGate}
                          onCheckedChange={(checked) => setDraft({ ...draft, designGate: checked })}
                        />
                      </div>
                    </div>
                  </section>

                  {errorMessage && (
                    <div
                      role="alert"
                      data-prd-nd-error=""
                      className="flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    >
                      <AlertCircle className="size-4 shrink-0" />
                      <span>{errorMessage}</span>
                    </div>
                  )}
                </div>
              </ScrollArea>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/40 px-6 py-3.5">
                <span className="font-mono text-2xs text-muted-foreground">
                  {PRD_DISCUSSION_WORKFLOW_NAME}@2
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => props.onOpenChange(false)}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    data-prd-nd-submit=""
                    disabled={submitting}
                    onClick={() => void handleSubmit()}
                  >
                    <Rocket className="size-3.5" />
                    {submitting ? <T>Starting...</T> : <T>Start Blind Proposals &amp; Debate</T>}
                  </Button>
                </div>
              </div>
            </DialogPrimitive.Popup>
          </DialogPrimitive.Viewport>
        </DialogPrimitive.Portal>
      )}
    </DialogPrimitive.Root>
  );
}
