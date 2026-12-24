import { checkModelPartnerAvailability } from "@t3tools/client-runtime/state/models";
import type {
  ModelPartnerPreset,
  ModelPartnerReviewTrigger,
  ModelPartnerRoleTarget,
  ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createModelSelection } from "@t3tools/shared/model";
import { T, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useId, useState } from "react";

import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  MODEL_PARTNER_REVIEW_TRIGGER_LABELS,
  type ModelPartnerCatalog,
  type ModelPartnerPresetDraft,
  modelPartnerModelLabel,
  modelPartnerSummary,
} from "./modelPartner.logic";

type FixRounds = ThreadModelPartnerBinding["maxFixRounds"];

const NONE_VALUE = "none";
const LEAD_VALUE = "lead";
const MODEL_PREFIX = "model";
const VALUE_SEPARATOR = "\u0000";
const LEAD_TARGET: ModelPartnerRoleTarget = { kind: "lead" };
const NAME_MAX_LENGTH = 80;
const FOCUS_NOTE_MAX_LENGTH = 240;
const REVIEW_TRIGGERS: ReadonlyArray<ModelPartnerReviewTrigger> = [
  "on-code-change",
  "always",
  "manual",
];
const FIX_ROUNDS: ReadonlyArray<FixRounds> = [0, 1, 2];
const NO_INSTANCES: ReadonlyMap<
  ProviderInstanceId,
  { readonly enabled: boolean; readonly models?: ReadonlyArray<string> | undefined }
> = new Map();

function roleTargetValue(target: ModelPartnerRoleTarget | null): string {
  if (target === null) return NONE_VALUE;
  if (target.kind === "lead") return LEAD_VALUE;
  return [MODEL_PREFIX, target.selection.instanceId, target.selection.model].join(VALUE_SEPARATOR);
}

function decodeRoleTarget(value: string): ModelPartnerRoleTarget | null {
  if (value === NONE_VALUE) return null;
  if (value === LEAD_VALUE) return LEAD_TARGET;
  const [kind, instanceId, model] = value.split(VALUE_SEPARATOR);
  if (kind !== MODEL_PREFIX || instanceId === undefined || model === undefined) return LEAD_TARGET;
  return {
    kind: "model",
    selection: createModelSelection(ProviderInstanceId.make(instanceId), model),
  };
}

/** A pick of the model the role already names keeps that target, with the options it carries. */
function pickRoleTarget(
  value: string,
  previous: ModelPartnerRoleTarget | null,
): ModelPartnerRoleTarget | null {
  const next = decodeRoleTarget(value);
  if (next === null || next.kind === "lead" || previous?.kind !== "model") return next;
  return previous.selection.instanceId === next.selection.instanceId &&
    previous.selection.model === next.selection.model
    ? previous
    : next;
}

export function ModelPartnerPresetEditor(props: {
  readonly catalog: ModelPartnerCatalog;
  readonly leadSelection: ModelSelection | null;
  /** The preset being changed; null starts a new one. A changed preset remounts this form. */
  readonly initial: ModelPartnerPreset | null;
  readonly onCancel: () => void;
  /** Resolves once the preset is saved; a rejection keeps the form open for another try. */
  readonly onSave: (draft: ModelPartnerPresetDraft) => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const { initial } = props;
  const [implementer, setImplementer] = useState<ModelPartnerRoleTarget>(
    initial?.implementer ?? LEAD_TARGET,
  );
  const [reviewer, setReviewer] = useState<ModelPartnerRoleTarget | null>(
    initial?.reviewer ?? null,
  );
  const [reviewTrigger, setReviewTrigger] = useState<ModelPartnerReviewTrigger>(
    initial?.reviewTrigger ?? "on-code-change",
  );
  const [maxFixRounds, setMaxFixRounds] = useState<FixRounds>(initial?.maxFixRounds ?? 1);
  const [focusNote, setFocusNote] = useState(initial?.focusNote ?? "");
  const [typedName, setTypedName] = useState(initial?.name ?? "");
  const [nameEdited, setNameEdited] = useState(initial !== null);
  const [saving, setSaving] = useState(false);

  const modelGroups = props.catalog.instanceEntries
    .filter((entry) => entry.enabled)
    .map((entry) => ({
      entry,
      options: props.catalog.modelOptionsByInstance.get(entry.instanceId) ?? [],
    }));
  const summary = modelPartnerSummary({ implementer, reviewer }, props.catalog, m);
  const name = (nameEdited ? typedName : summary).trim();
  const nameLength = Array.from(name).length;
  const nameTooLong = nameLength > NAME_MAX_LENGTH;
  const canSave = nameLength > 0 && !nameTooLong && !saving;
  const sameModelWarning = checkModelPartnerAvailability({
    partner: { implementer, reviewer },
    availableInstances: NO_INSTANCES,
    leadSelection: props.leadSelection,
  }).sameModelWarning;

  const roleLabel = (target: ModelPartnerRoleTarget | null) =>
    target === null
      ? gt`None`
      : target.kind === "lead"
        ? gt`Lead`
        : modelPartnerModelLabel(props.catalog, target.selection);

  const roleSelect = (input: {
    readonly label: string;
    readonly field: string;
    readonly value: ModelPartnerRoleTarget | null;
    readonly allowNone: boolean;
    readonly onChange: (target: ModelPartnerRoleTarget | null) => void;
  }) => {
    const labelId = `${id}-${input.field}-label`;
    return (
      <div className="grid min-w-0 gap-1">
        <Label id={labelId} htmlFor={`${id}-${input.field}`}>
          {input.label}
        </Label>
        <Select
          value={roleTargetValue(input.value)}
          onValueChange={(value) => {
            if (value !== null) input.onChange(pickRoleTarget(value, input.value));
          }}
        >
          <SelectTrigger
            id={`${id}-${input.field}`}
            size="sm"
            className="w-full min-w-0"
            aria-labelledby={labelId}
          >
            <SelectValue>{() => roleLabel(input.value)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="start" alignItemWithTrigger={false}>
            {input.allowNone ? <SelectItem value={NONE_VALUE}>{gt`None`}</SelectItem> : null}
            <SelectItem value={LEAD_VALUE}>{gt`Lead`}</SelectItem>
            {modelGroups.map(({ entry, options }) => (
              <SelectGroup key={entry.instanceId}>
                <SelectGroupLabel>{entry.displayName}</SelectGroupLabel>
                {options.map((option) => (
                  <SelectItem
                    key={option.slug}
                    value={[MODEL_PREFIX, entry.instanceId, option.slug].join(VALUE_SEPARATOR)}
                  >
                    {modelPartnerModelLabel(props.catalog, {
                      instanceId: entry.instanceId,
                      model: option.slug,
                    })}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectPopup>
        </Select>
      </div>
    );
  };

  const submit = () => {
    if (!canSave) return;
    const trimmedNote = focusNote.trim();
    setSaving(true);
    props
      .onSave({
        name,
        implementer,
        reviewer,
        reviewTrigger,
        maxFixRounds,
        ...(trimmedNote === "" ? {} : { focusNote: trimmedNote }),
      })
      .then(
        () => props.onCancel(),
        () => setSaving(false),
      );
  };

  return (
    <div className="grid w-full min-w-0 grid-cols-1 gap-2.5" data-model-partner-editor="true">
      {roleSelect({
        label: gt`Implementer`,
        field: "implementer",
        value: implementer,
        allowNone: false,
        onChange: (target) => setImplementer(target ?? LEAD_TARGET),
      })}
      {roleSelect({
        label: gt({ context: "model partner role" })`Reviewer`,
        field: "reviewer",
        value: reviewer,
        allowNone: true,
        onChange: setReviewer,
      })}
      {reviewer !== null ? (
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
          <div className="grid w-28 shrink-0 gap-1">
            <Label id={`${id}-fix-label`}>{gt`Max fix rounds`}</Label>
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
      ) : null}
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
        <Label htmlFor={`${id}-focus`}>{gt`Focus`}</Label>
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
      {sameModelWarning ? (
        <Alert variant="warning" size="compact">
          <TriangleAlertIcon />
          <AlertDescription>
            <T>Implementer and reviewer share a model, so the review is not independent.</T>
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex items-center justify-end gap-2 border-border/60 border-t pt-2.5">
        <Button size="sm" variant="ghost" disabled={saving} onClick={props.onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="sm" disabled={!canSave} onClick={submit}>
          {saving ? <T>Saving…</T> : props.initial === null ? <T>Create partner</T> : <T>Save</T>}
        </Button>
      </div>
    </div>
  );
}
