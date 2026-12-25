import { checkModelPartnerAvailability } from "@t3tools/client-runtime/state/models";
import {
  DEFAULT_MODEL_PARTNER_IMPLEMENTATION_POLICY,
  DEFAULT_MODEL_PARTNER_PLANNER,
  type ModelPartnerImplementationPolicy,
  type ModelPartnerExecutionPreference,
  type ModelPartnerPreset,
  type ModelPartnerPlanningPolicy,
  type ModelPartnerReviewTrigger,
  type ModelPartnerRoleTarget,
  type ModelPartnerUnavailablePolicy,
  resolveModelPartnerImplementationPolicy,
  resolveModelPartnerPlanner,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, TriangleAlertIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { DialogFooter, DialogPanel } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { cn } from "~/lib/utils";
import {
  buildModelPartnerPolicy,
  LEGACY_MODEL_PARTNER_POLICY_FORM,
  MODEL_PARTNER_EXECUTION_PREFERENCE_LABELS,
  MODEL_PARTNER_IMPLEMENTATION_POLICY_DESCRIPTIONS,
  MODEL_PARTNER_IMPLEMENTATION_POLICY_LABELS,
  MODEL_PARTNER_LEAD_FIX_ROUND_CHOICES,
  MODEL_PARTNER_PLANNING_POLICY_LABELS,
  MODEL_PARTNER_REVIEW_DIMENSION_CHOICES,
  MODEL_PARTNER_REVIEW_DIMENSION_LABELS,
  MODEL_PARTNER_REVIEW_ROUND_CHOICES,
  MODEL_PARTNER_REVIEW_TRIGGER_LABELS,
  MODEL_PARTNER_STALLED_ROUND_CHOICES,
  MODEL_PARTNER_UNAVAILABLE_POLICY_LABELS,
  type ModelPartnerCatalog,
  type ModelPartnerPolicyForm,
  type ModelPartnerPolicyLimit,
  type ModelPartnerPresetDraft,
  modelPartnerModelLabel,
  modelPartnerSummary,
  modelPartnerTargetIsLead,
  parseModelPartnerPolicyForm,
  resolveModelPartnerReasoningSelect,
  toggleModelPartnerReviewDimension,
  withModelPartnerPolicyLimit,
  withModelPartnerReasoningOption,
  withRecommendedModelPartnerPolicyBudget,
} from "./modelPartner.logic";
import {
  type ModelPartnerRemoteTarget,
  modelPartnerRemoteTarget,
  ModelPartnerModelPicker,
} from "./ModelPartnerModelPicker";

type FixRounds = ThreadModelPartnerBinding["maxFixRounds"];

const LEAD_TARGET: ModelPartnerRoleTarget = { kind: "lead" };
const NAME_MAX_LENGTH = 80;
const FOCUS_NOTE_MAX_LENGTH = 240;
const IMPLEMENTATION_POLICIES: ReadonlyArray<ModelPartnerImplementationPolicy> = [
  "smart",
  "always",
  "manual",
];
const PLANNING_POLICIES: ReadonlyArray<ModelPartnerPlanningPolicy> = ["smart", "always", "manual"];
const EXECUTION_PREFERENCES: ReadonlyArray<ModelPartnerExecutionPreference> = [
  "speed",
  "balanced",
  "quota",
];
const UNAVAILABLE_POLICIES: ReadonlyArray<ModelPartnerUnavailablePolicy> = [
  "pause",
  "wait",
  "lead",
  "fallback",
];
const REVIEW_TRIGGERS: ReadonlyArray<ModelPartnerReviewTrigger> = [
  "on-code-change",
  "always",
  "manual",
];
const FIX_ROUNDS: ReadonlyArray<FixRounds> = [0, 1, 2];
const POLICY_UNSET_VALUE = "unset";
const NO_INSTANCES: ReadonlyMap<
  ProviderInstanceId,
  { readonly enabled: boolean; readonly models?: ReadonlyArray<string> | undefined }
> = new Map();

export function ModelPartnerPresetEditor(props: {
  readonly catalog: ModelPartnerCatalog;
  readonly leadSelection: ModelSelection | null;
  /** The preset being changed; null starts a new one. A changed preset remounts this form. */
  readonly initial: ModelPartnerPreset | null;
  readonly onCancel: () => void;
  /** Resolves once the preset is saved; a rejection keeps the form open for another try. */
  readonly onSave: (draft: ModelPartnerPresetDraft) => Promise<void>;
  /** Whose favorites the model picker stars. Without one nothing is starred. */
  readonly environmentId?: EnvironmentId | null | undefined;
  /** Removes the preset being edited; a rejection keeps the form open for another try. */
  readonly onDelete?: (() => Promise<void>) | undefined;
  /** In dialog mode, the body scrolls inside DialogPanel while actions stay pinned in DialogFooter. */
  readonly layout?: "inline" | "dialog";
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const { initial } = props;
  const [planner, setPlanner] = useState<ModelPartnerRoleTarget>(
    initial ? resolveModelPartnerPlanner(initial) : DEFAULT_MODEL_PARTNER_PLANNER,
  );
  const [implementer, setImplementer] = useState<ModelPartnerRoleTarget>(
    initial?.implementer ?? LEAD_TARGET,
  );
  const [implementationPolicy, setImplementationPolicy] =
    useState<ModelPartnerImplementationPolicy>(
      initial
        ? resolveModelPartnerImplementationPolicy(initial)
        : DEFAULT_MODEL_PARTNER_IMPLEMENTATION_POLICY,
    );
  const [reviewer, setReviewer] = useState<ModelPartnerRoleTarget | null>(
    initial?.reviewer ?? null,
  );
  const [reviewTrigger, setReviewTrigger] = useState<ModelPartnerReviewTrigger>(
    initial?.reviewTrigger ?? "on-code-change",
  );
  const [maxFixRounds, setMaxFixRounds] = useState<FixRounds>(initial?.maxFixRounds ?? 1);
  const [policyForm, setPolicyForm] = useState<ModelPartnerPolicyForm>(() =>
    parseModelPartnerPolicyForm(initial),
  );
  // A preset that already sets a policy opens on it; the rest keep the form short.
  const [advancedOpen, setAdvancedOpen] = useState(initial?.policy !== undefined);
  const [focusNote, setFocusNote] = useState(initial?.focusNote ?? "");
  const [typedName, setTypedName] = useState(initial?.name ?? "");
  const [nameEdited, setNameEdited] = useState(initial !== null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const summary = modelPartnerSummary({ planner, implementer, reviewer }, props.catalog, m);
  const name = (nameEdited ? typedName : summary).trim();
  const nameLength = Array.from(name).length;
  const nameTooLong = nameLength > NAME_MAX_LENGTH;
  const fallbackTargetMissing =
    policyForm.unavailablePolicy === "fallback" && policyForm.fallbackTarget?.kind !== "model";
  const canSave =
    nameLength > 0 &&
    !nameTooLong &&
    !saving &&
    !deleting &&
    !confirmDelete &&
    !fallbackTargetMissing;
  const sameModelWarning = checkModelPartnerAvailability({
    partner: { planner, implementer, reviewer },
    availableInstances: NO_INSTANCES,
    leadSelection: props.leadSelection,
  }).sameModelWarning;
  const plannerIsLead = modelPartnerTargetIsLead(planner, props.leadSelection);

  const roleLabel = (target: ModelPartnerRoleTarget | null, hideOptions: boolean) =>
    target === null
      ? gt`None`
      : target.kind === "lead"
        ? gt`Lead`
        : modelPartnerModelLabel(props.catalog, target.selection, {
            includeOptions: !hideOptions,
            remote: target.environmentId !== undefined,
          });

  const initialPlannerRemote = modelPartnerRemoteTarget(initial?.planner);
  const initialImplementerRemote = modelPartnerRemoteTarget(initial?.implementer);
  const initialReviewerRemote = modelPartnerRemoteTarget(initial?.reviewer);

  const roleSection = (input: {
    readonly label: string;
    readonly hint?: ReactNode;
    readonly field: string;
    readonly value: ModelPartnerRoleTarget | null;
    readonly initialRemote: ModelPartnerRemoteTarget | null;
    readonly allowNone: boolean;
    readonly onChange: (target: ModelPartnerRoleTarget | null) => void;
    readonly children?: ReactNode;
  }) => {
    const labelId = `${id}-${input.field}-label`;
    const activeRemote = modelPartnerRemoteTarget(input.value);
    const remoteOption = activeRemote ?? input.initialRemote;
    // Remote models cannot use local catalog capabilities to edit reasoning options.
    const reasoning =
      input.value?.kind === "model" && input.value.environmentId === undefined
        ? resolveModelPartnerReasoningSelect(props.catalog, input.value.selection)
        : null;
    const currentReasoningLabel =
      reasoning?.choices.find((choice) => choice.id === reasoning.currentValue)?.label ??
      reasoning?.currentValue ??
      "";
    return (
      <div
        className="grid min-w-0 gap-2 rounded-md border border-border/60 bg-card/30 p-2.5"
        data-model-partner-role={input.field}
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <Label id={labelId} htmlFor={`${id}-${input.field}`}>
            {input.label}
          </Label>
          {input.hint ? (
            <span className="truncate text-2xs text-muted-foreground">{input.hint}</span>
          ) : null}
        </div>
        <div
          className={
            reasoning === null
              ? "grid min-w-0 grid-cols-1"
              : "grid min-w-0 grid-cols-[minmax(0,1fr)_6.25rem] gap-1.5"
          }
        >
          <ModelPartnerModelPicker
            id={`${id}-${input.field}`}
            ariaLabelledBy={labelId}
            catalog={props.catalog}
            environmentId={props.environmentId}
            value={input.value}
            preservedRemote={remoteOption}
            allowNone={input.allowNone}
            triggerLabel={roleLabel(input.value, reasoning !== null)}
            onChange={input.onChange}
          />
          {reasoning !== null && input.value?.kind === "model" ? (
            <Select
              value={reasoning.currentValue}
              onValueChange={(value) => {
                if (value !== null && input.value?.kind === "model") {
                  input.onChange(
                    withModelPartnerReasoningOption(input.value, reasoning.descriptor.id, value),
                  );
                }
              }}
            >
              <SelectTrigger
                id={`${id}-${input.field}-effort`}
                size="sm"
                className="w-full min-w-0"
                aria-label={gt`${{ role: input.label }}: ${{ option: reasoning.descriptor.label }}`}
              >
                <SelectValue>{() => currentReasoningLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {reasoning.choices.map((choice) => (
                  <SelectItem key={choice.id} value={choice.id}>
                    {choice.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
        </div>
        {input.children}
      </div>
    );
  };

  const roundLimitSection = (input: {
    readonly limit: ModelPartnerPolicyLimit;
    readonly label: string;
    readonly note: ReactNode;
    readonly choices: ReadonlyArray<number>;
  }) => {
    const value = policyForm[input.limit];
    const field = `${id}-${input.limit}`;
    const unlimited = gt`Unlimited (legacy)`;
    return (
      <div className="grid min-w-0 gap-1" data-model-partner-policy-limit={input.limit}>
        <Label id={`${field}-label`} htmlFor={field}>
          {input.label}
        </Label>
        <Select
          value={value === null ? POLICY_UNSET_VALUE : String(value)}
          onValueChange={(next) => {
            const picked =
              next === POLICY_UNSET_VALUE
                ? null
                : input.choices.find((choice) => String(choice) === next);
            if (picked !== undefined) {
              setPolicyForm(withModelPartnerPolicyLimit(policyForm, input.limit, picked));
            }
          }}
        >
          <SelectTrigger
            id={field}
            size="sm"
            className="w-full min-w-0"
            aria-labelledby={`${field}-label`}
          >
            <SelectValue>{() => (value === null ? unlimited : String(value))}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            <SelectItem value={POLICY_UNSET_VALUE}>{unlimited}</SelectItem>
            {input.choices.map((choice) => (
              <SelectItem key={choice} value={String(choice)}>
                {choice}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <p className="text-2xs leading-snug text-muted-foreground">{input.note}</p>
      </div>
    );
  };

  const submit = () => {
    if (!canSave) return;
    setConfirmDelete(false);
    const trimmedNote = focusNote.trim();
    const policy = buildModelPartnerPolicy(policyForm);
    setSaving(true);
    props
      .onSave({
        name,
        ...(planner.kind === "model" ? { planner } : {}),
        implementer,
        reviewer,
        ...(implementer.kind === "model" ||
        implementationPolicy !== DEFAULT_MODEL_PARTNER_IMPLEMENTATION_POLICY
          ? { implementationPolicy }
          : {}),
        reviewTrigger,
        maxFixRounds,
        ...(trimmedNote === "" ? {} : { focusNote: trimmedNote }),
        ...(policy === undefined ? {} : { policy }),
      })
      .then(
        () => props.onCancel(),
        () => setSaving(false),
      );
  };
  const remove = () => {
    setDeleting(true);
    props.onDelete?.().then(
      // The host leaves the form once the preset is gone; this also covers one that keeps it.
      () => {
        setDeleting(false);
        setConfirmDelete(false);
      },
      () => setDeleting(false),
    );
  };

  const isDialog = props.layout === "dialog";
  const formBody = (
    <div className="grid w-full min-w-0 grid-cols-1 gap-2.5" data-model-partner-editor="true">
      <div
        className="grid min-w-0 gap-0.5 rounded-md border border-border/60 bg-muted/40 px-2.5 py-2"
        data-model-partner-lead-anchor="true"
      >
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground text-xs">
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-primary/80" />
          <span className="min-w-0 flex-1 truncate">
            <T>Lead: Current session model</T>
          </span>
          <span className="shrink-0 font-normal text-2xs text-muted-foreground">
            <T>Always on</T>
          </span>
        </div>
        <p className="text-2xs leading-snug text-muted-foreground">
          <T>Handles requirements, prototypes, acceptance, and small fixes</T>
        </p>
      </div>
      {roleSection({
        label: gt({ context: "model partner role" })`Planner`,
        hint: <T>Read-only · as needed</T>,
        field: "planner",
        value: planner,
        initialRemote: initialPlannerRemote,
        allowNone: false,
        onChange: (target) => setPlanner(target ?? DEFAULT_MODEL_PARTNER_PLANNER),
        children: (
          <p className="text-2xs leading-snug text-muted-foreground">
            {planner.kind === "model" ? (
              <T>Called read-only when architecture, research, or a plan is needed.</T>
            ) : (
              <T>Lead handles research and planning directly.</T>
            )}
          </p>
        ),
      })}
      {roleSection({
        label: gt`Implementer`,
        field: "implementer",
        hint: <T>Code edits</T>,
        value: implementer,
        initialRemote: initialImplementerRemote,
        allowNone: false,
        onChange: (target) => setImplementer(target ?? LEAD_TARGET),
        children:
          implementer.kind === "model" ? (
            <div className="grid min-w-0 gap-1.5">
              <Label id={`${id}-policy-label`}>{gt`Execution policy`}</Label>
              <ToggleGroup
                variant="segmented"
                aria-labelledby={`${id}-policy-label`}
                className="w-full"
                value={[implementationPolicy]}
                onValueChange={(next) => {
                  const picked = IMPLEMENTATION_POLICIES.find((policy) => policy === next[0]);
                  if (picked !== undefined) setImplementationPolicy(picked);
                }}
              >
                {IMPLEMENTATION_POLICIES.map((policy) => (
                  <ToggleGroupItem key={policy} value={policy} className="flex-1">
                    {m(MODEL_PARTNER_IMPLEMENTATION_POLICY_LABELS[policy])}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
              <p className="text-2xs leading-snug text-muted-foreground">
                {m(MODEL_PARTNER_IMPLEMENTATION_POLICY_DESCRIPTIONS[implementationPolicy])}
              </p>
            </div>
          ) : (
            <p className="text-2xs leading-snug text-muted-foreground">
              <T>Lead writes code changes directly.</T>
            </p>
          ),
      })}
      {roleSection({
        label: gt({ context: "model partner role" })`Reviewer`,
        field: "reviewer",
        hint: <T>Independent check</T>,
        value: reviewer,
        initialRemote: initialReviewerRemote,
        allowNone: true,
        onChange: setReviewer,
        children:
          reviewer !== null ? (
            <>
              <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
                <div className="grid min-w-0 gap-1">
                  <Label id={`${id}-trigger-label`} htmlFor={`${id}-trigger`}>
                    {gt({ context: "model partner review timing" })`Review trigger`}
                  </Label>
                  <Select
                    value={reviewTrigger}
                    onValueChange={(value) => {
                      const picked = REVIEW_TRIGGERS.find((trigger) => trigger === value);
                      if (picked !== undefined) setReviewTrigger(picked);
                    }}
                  >
                    <SelectTrigger
                      id={`${id}-trigger`}
                      size="sm"
                      className="w-full min-w-0"
                      aria-labelledby={`${id}-trigger-label`}
                    >
                      <SelectValue>
                        {() => m(MODEL_PARTNER_REVIEW_TRIGGER_LABELS[reviewTrigger])}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="start" alignItemWithTrigger={false}>
                      {REVIEW_TRIGGERS.map((trigger) => (
                        <SelectItem key={trigger} value={trigger}>
                          {m(MODEL_PARTNER_REVIEW_TRIGGER_LABELS[trigger])}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="grid w-32 shrink-0 gap-1">
                  <Label id={`${id}-fix-label`}>{gt`Implementer max fix rounds`}</Label>
                  <ToggleGroup
                    variant="segmented"
                    aria-labelledby={`${id}-fix-label`}
                    className="w-full"
                    value={[String(maxFixRounds)]}
                    onValueChange={(next) => {
                      const picked = FIX_ROUNDS.find((rounds) => String(rounds) === next[0]);
                      if (picked !== undefined) setMaxFixRounds(picked);
                    }}
                  >
                    {FIX_ROUNDS.map((rounds) => (
                      <ToggleGroupItem key={rounds} value={String(rounds)} className="flex-1">
                        {rounds}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                </div>
              </div>
              <p className="text-2xs leading-snug text-muted-foreground">
                <T>
                  How many times the implementer is sent back to fix review findings. The lead's own
                  fixes are not counted.
                </T>
              </p>
              {sameModelWarning ? (
                <Alert variant="warning" size="compact">
                  <TriangleAlertIcon />
                  <AlertDescription>
                    <T>Implementer and reviewer share a model, so the review is not independent.</T>
                  </AlertDescription>
                </Alert>
              ) : null}
            </>
          ) : null,
      })}
      <div
        className="rounded-md border border-border/60 bg-card/30 p-2.5"
        data-model-partner-policy="true"
      >
        <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
          <CollapsibleTrigger render={<Button variant="ghost-muted" size="xs" />}>
            {gt({ context: "model partner round limits and planning" })`Advanced policy`}
            <ChevronDownIcon
              aria-hidden
              className={cn("transition-transform", advancedOpen && "rotate-180")}
            />
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="grid min-w-0 gap-2 pt-2">
              {planner.kind === "model" ? (
                <div
                  className="grid min-w-0 gap-1"
                  data-model-partner-policy-choice="planningPolicy"
                >
                  <Label id={`${id}-planning-policy-label`}>{gt`Planning policy`}</Label>
                  <ToggleGroup
                    variant="segmented"
                    aria-labelledby={`${id}-planning-policy-label`}
                    className="w-full"
                    value={[policyForm.planningPolicy]}
                    onValueChange={(next) => {
                      const picked = PLANNING_POLICIES.find((policy) => policy === next[0]);
                      if (picked !== undefined) {
                        setPolicyForm({ ...policyForm, planningPolicy: picked });
                      }
                    }}
                  >
                    {PLANNING_POLICIES.map((policy) => (
                      <ToggleGroupItem key={policy} value={policy} className="flex-1">
                        {m(MODEL_PARTNER_PLANNING_POLICY_LABELS[policy])}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                  {plannerIsLead ? (
                    <p className="text-2xs leading-snug text-muted-foreground">
                      <T>
                        The planner is the lead's own model, so the lead plans directly by default.
                      </T>
                    </p>
                  ) : null}
                </div>
              ) : null}
              {implementationPolicy === "smart" && implementer.kind === "model" ? (
                <div
                  className="grid min-w-0 gap-1"
                  data-model-partner-policy-choice="executionPreference"
                >
                  <Label id={`${id}-execution-preference-label`}>{gt`Execution preference`}</Label>
                  <ToggleGroup
                    variant="segmented"
                    aria-labelledby={`${id}-execution-preference-label`}
                    className="w-full"
                    value={[policyForm.executionPreference]}
                    onValueChange={(next) => {
                      const picked = EXECUTION_PREFERENCES.find(
                        (preference) => preference === next[0],
                      );
                      if (picked !== undefined) {
                        setPolicyForm({ ...policyForm, executionPreference: picked });
                      }
                    }}
                  >
                    {EXECUTION_PREFERENCES.map((preference) => (
                      <ToggleGroupItem key={preference} value={preference} className="flex-1">
                        {m(MODEL_PARTNER_EXECUTION_PREFERENCE_LABELS[preference])}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                </div>
              ) : null}
              {reviewer !== null ? (
                <div
                  className="grid min-w-0 gap-1"
                  data-model-partner-policy-choice="reviewDimensions"
                >
                  <Label>{gt`Review dimensions`}</Label>
                  <div className="flex flex-wrap gap-1.5">
                    {MODEL_PARTNER_REVIEW_DIMENSION_CHOICES.map((dimension) => {
                      const selected = policyForm.reviewDimensions.includes(dimension);
                      return (
                        <Button
                          key={dimension}
                          type="button"
                          size="xs"
                          variant={selected ? "secondary" : "outline"}
                          aria-pressed={selected}
                          onClick={() =>
                            setPolicyForm(toggleModelPartnerReviewDimension(policyForm, dimension))
                          }
                        >
                          {m(MODEL_PARTNER_REVIEW_DIMENSION_LABELS[dimension])}
                        </Button>
                      );
                    })}
                  </div>
                  <p className="text-2xs text-muted-foreground">
                    <T>
                      Visual and interaction checks use real UI evidence from t3_partner_task; at
                      least one dimension stays on.
                    </T>
                  </p>
                </div>
              ) : null}
              {roundLimitSection({
                limit: "maxLeadFixRounds",
                label: gt`Lead fix round limit`,
                choices: MODEL_PARTNER_LEAD_FIX_ROUND_CHOICES,
                note: (
                  <T>
                    An advisory limit on rounds the lead fixes itself. Implementer fixes and the
                    review limit are enforced by the server.
                  </T>
                ),
              })}
              {roundLimitSection({
                limit: "maxReviewRounds",
                label: gt`Review round limit`,
                choices: MODEL_PARTNER_REVIEW_ROUND_CHOICES,
                note: <T>How many reviews a turn may run. Enforced by the server.</T>,
              })}
              {roundLimitSection({
                limit: "maxStalledRounds",
                label: gt`No-progress stop`,
                choices: MODEL_PARTNER_STALLED_ROUND_CHOICES,
                note: (
                  <T>
                    Stops the turn after this many rounds without progress. Set by prompt guidance,
                    not enforced.
                  </T>
                ),
              })}
              <div
                className="grid min-w-0 gap-1"
                data-model-partner-policy-choice="unavailablePolicy"
              >
                <Label id={`${id}-unavailable-policy-label`}>{gt`Model unavailable policy`}</Label>
                <Select
                  value={policyForm.unavailablePolicy}
                  onValueChange={(value) => {
                    const picked = UNAVAILABLE_POLICIES.find((policy) => policy === value);
                    if (picked !== undefined) {
                      setPolicyForm({ ...policyForm, unavailablePolicy: picked });
                    }
                  }}
                >
                  <SelectTrigger
                    id={`${id}-unavailable-policy`}
                    size="sm"
                    className="w-full min-w-0"
                    aria-labelledby={`${id}-unavailable-policy-label`}
                  >
                    <SelectValue>
                      {() =>
                        m(MODEL_PARTNER_UNAVAILABLE_POLICY_LABELS[policyForm.unavailablePolicy])
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start" alignItemWithTrigger={false}>
                    {UNAVAILABLE_POLICIES.map((policy) => (
                      <SelectItem key={policy} value={policy}>
                        {m(MODEL_PARTNER_UNAVAILABLE_POLICY_LABELS[policy])}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <p className="text-2xs leading-snug text-muted-foreground">
                  {m(msg("Policy when a role's model hits a limit or is unavailable."))}
                </p>
              </div>
              {policyForm.unavailablePolicy === "fallback"
                ? roleSection({
                    label: gt`Fallback target`,
                    field: "fallbackTarget",
                    value: policyForm.fallbackTarget,
                    initialRemote: modelPartnerRemoteTarget(policyForm.fallbackTarget),
                    allowNone: true,
                    onChange: (target) =>
                      setPolicyForm({
                        ...policyForm,
                        fallbackTarget: target?.kind === "model" ? target : null,
                      }),
                    children: fallbackTargetMissing ? (
                      <p className="text-2xs leading-snug text-muted-foreground">
                        {m(msg("Pick a fallback model to enable fallback."))}
                      </p>
                    ) : undefined,
                  })
                : null}
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => setPolicyForm(withRecommendedModelPartnerPolicyBudget(policyForm))}
                >
                  <T>Fill recommended budgets</T>
                </Button>
                <Button
                  size="xs"
                  variant="ghost-muted"
                  onClick={() => setPolicyForm(LEGACY_MODEL_PARTNER_POLICY_FORM)}
                >
                  <T>Reset advanced policy</T>
                </Button>
              </div>
            </div>
          </CollapsiblePanel>
        </Collapsible>
      </div>
      <div className={cn("grid min-w-0 grid-cols-1 gap-2.5", isDialog && "sm:grid-cols-2")}>
        <div className="grid min-w-0 gap-1">
          <Label htmlFor={`${id}-name`}>{gt`Name`}</Label>
          <Input
            id={`${id}-name`}
            size="sm"
            value={nameEdited ? typedName : summary}
            aria-invalid={nameTooLong || nameLength === 0}
            placeholder={summary}
            onChange={(event) => {
              setTypedName(event.target.value);
              setNameEdited(true);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              }
            }}
          />
        </div>
        <div className="grid min-w-0 gap-1">
          <Label htmlFor={`${id}-focus`}>{gt`Focus (optional)`}</Label>
          <Input
            id={`${id}-focus`}
            size="sm"
            value={focusNote}
            maxLength={FOCUS_NOTE_MAX_LENGTH}
            placeholder={gt`What the partner should watch for`}
            onChange={(event) => setFocusNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              }
            }}
          />
        </div>
      </div>
    </div>
  );

  const footerActions = confirmDelete ? (
    // The footer asks only this until answered, so its own Cancel cannot be mistaken for it.
    <>
      <Button size="sm" variant="destructive" disabled={saving || deleting} onClick={remove}>
        <T>Confirm delete</T>
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={saving || deleting}
        onClick={() => setConfirmDelete(false)}
      >
        <T>Cancel</T>
      </Button>
    </>
  ) : (
    <>
      {props.initial !== null && props.onDelete !== undefined ? (
        <Button
          size="sm"
          variant="ghost-destructive"
          disabled={saving}
          onClick={() => setConfirmDelete(true)}
        >
          <Trash2Icon />
          <T>Delete</T>
        </Button>
      ) : null}
      <span className={isDialog ? "hidden flex-1 sm:block" : "flex-1"} />
      <Button size="sm" variant="ghost" disabled={saving || deleting} onClick={props.onCancel}>
        <T>Cancel</T>
      </Button>
      <Button size="sm" disabled={!canSave} onClick={submit}>
        {saving ? <T>Saving…</T> : props.initial === null ? <T>Create partner</T> : <T>Save</T>}
      </Button>
    </>
  );

  if (isDialog) {
    return (
      <>
        <DialogPanel>{formBody}</DialogPanel>
        <DialogFooter className="shrink-0 sm:items-center">{footerActions}</DialogFooter>
      </>
    );
  }

  return (
    <div className="grid w-full min-w-0 grid-cols-1 gap-2.5">
      {formBody}
      <div className="flex items-center gap-2 border-border/60 border-t pt-2.5">
        {footerActions}
      </div>
    </div>
  );
}
