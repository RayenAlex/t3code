import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type ModelPartnerPreset,
  ModelPartnerPresetId,
  type ModelPartnerRoleTarget,
  resolveModelPartnerPlanner,
  toThreadModelPartnerBinding,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  ChevronRightIcon,
  CpuIcon,
  MinusIcon,
  PencilIcon,
  PlusIcon,
  ShieldCheckIcon,
  Trash2Icon,
  UserRoundIcon,
  WrenchIcon,
} from "lucide-react";
import {
  type ComponentType,
  type KeyboardEvent,
  type SVGProps,
  useContext,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { cn } from "~/lib/utils";
import type { MessageResolver } from "~/i18n/messages";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Kbd } from "../ui/kbd";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  type ComposerPartnerPlacement,
  composerPartnerPopupAlignOffset,
  useComposerPartnerPopupAnchor,
} from "../../fork/chat/useComposerPartnerPlacement";
import { ComposerPartnerPet } from "./ComposerPartnerPet";
import type { PartnerDisplayState } from "./turnModelPartner.logic";
import { ModelPartnerPresetEditor } from "./ModelPartnerPresetEditor";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import type { ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import {
  describeModelPartner,
  isModelPartnerPresetActive,
  MODEL_PARTNER_REVIEW_TRIGGER_LABELS,
  type ModelPartnerCatalog,
  type ModelPartnerPresetDraft,
  modelPartnerFixRoundsLabel,
  modelPartnerModelLabel,
  modelPartnerSummary,
  modelPartnerTargetIsLead,
} from "./modelPartner.logic";
import { deleteModelPartnerPreset, saveModelPartnerPreset } from "./modelPartnerActions";
import type { ComposerModelPartner } from "./useComposerModelPartner";

type EditingPresetState = {
  readonly key: number;
  readonly preset: ModelPartnerPreset | null;
} | null;

/** Where focus goes once the control that takes it is drawn again. */
type FocusRequest =
  | { readonly kind: "list" }
  | { readonly kind: "delete"; readonly id: ModelPartnerPresetId };

/** One pickable row: working solo, a saved preset, or the thread's own binding to a preset edited since. */
type PartnerChoice = {
  readonly id: string;
  readonly name: string;
  readonly binding: ThreadModelPartnerBinding | null;
  /** The preset the rows can edit; null for solo and for a binding no preset matches. */
  readonly preset: ModelPartnerPreset | null;
  readonly checked: boolean;
  /** Spoken for the row: its name, badges and summary with the separators the layout draws. */
  readonly ariaLabel: string;
  /** The policy line under the name. */
  readonly description: string;
  readonly isDefault: boolean;
  readonly isUnavailable: boolean;
};

/** What a role's tile shows: the lead's own model, a provider's logo, another environment's model, or nothing set. */
type RoleGlyph =
  | { readonly kind: "lead"; readonly entry: ProviderInstanceEntry | null }
  | { readonly kind: "model"; readonly entry: ProviderInstanceEntry }
  | { readonly kind: "neutral" }
  | { readonly kind: "unset" };

const PICKER_COLUMNS = "grid min-w-0 grid-cols-[minmax(0,1fr)_48px] items-center gap-1.5 px-2";

const ROLE_LABELS = {
  planner: msg("Plan"),
  implementer: msg("Implement"),
  reviewer: msg("Review"),
} as const;

/** The column titles: one word each, short enough to sit over their tile. */
const COLUMN_LABELS = {
  planner: msg("Plan"),
  implementer: msg({ context: "column title of the partner role that implements" })`Code`,
  reviewer: msg("Review"),
} as const;

const LEAD_LABEL = msg({ context: "the thread's own model, which a partner role can name" })`Lead`;

function leadEntry(
  catalog: ModelPartnerCatalog,
  leadSelection: ModelSelection | null,
): ProviderInstanceEntry | null {
  if (leadSelection === null) return null;
  return (
    catalog.instanceEntries.find((entry) => entry.instanceId === leadSelection.instanceId) ?? null
  );
}

function roleGlyph(
  target: ModelPartnerRoleTarget | null,
  catalog: ModelPartnerCatalog,
  leadSelection: ModelSelection | null,
): RoleGlyph {
  if (target === null) return { kind: "unset" };
  // A planner on the lead's own model plans inside the lead's turn: that is the lead, not a model left unset.
  if (target.kind === "lead" || modelPartnerTargetIsLead(target, leadSelection)) {
    return { kind: "lead", entry: leadEntry(catalog, leadSelection) };
  }
  // Another environment's model is known by name only here, never by a local provider's logo.
  if (target.environmentId !== undefined) return { kind: "neutral" };
  const entry = catalog.instanceEntries.find(
    (candidate) => candidate.instanceId === target.selection.instanceId,
  );
  return entry === undefined ? { kind: "neutral" } : { kind: "model", entry };
}

function roleName(
  target: ModelPartnerRoleTarget | null,
  catalog: ModelPartnerCatalog,
  leadSelection: ModelSelection | null,
  resolve: MessageResolver,
): string | null {
  if (target === null) return null;
  if (target.kind === "lead" || modelPartnerTargetIsLead(target, leadSelection)) {
    return resolve(LEAD_LABEL);
  }
  return modelPartnerModelLabel(catalog, target.selection, {
    remote: target.environmentId !== undefined,
  });
}

/** The row's tile: the implementer's model, else the planner's, else the reviewer's; one that runs on the lead alone shows the lead. */
function leadTileGlyph(
  binding: ThreadModelPartnerBinding,
  catalog: ModelPartnerCatalog,
  leadSelection: ModelSelection | null,
): RoleGlyph {
  for (const target of [
    binding.implementer,
    resolveModelPartnerPlanner(binding),
    binding.reviewer,
  ]) {
    const glyph = roleGlyph(target, catalog, leadSelection);
    if (glyph.kind === "model" || glyph.kind === "neutral") return glyph;
  }
  return roleGlyph(binding.implementer, catalog, leadSelection);
}

const LEAD_TARGET: ModelPartnerRoleTarget = { kind: "lead" };

/** The three role tiles of a row. Solo has the lead plan and implement, and reviews nothing. */
function roleColumns(
  binding: ThreadModelPartnerBinding | null,
  catalog: ModelPartnerCatalog,
  leadSelection: ModelSelection | null,
) {
  return (
    <>
      <RoleGlyphTile
        glyph={roleGlyph(
          binding === null ? LEAD_TARGET : resolveModelPartnerPlanner(binding),
          catalog,
          leadSelection,
        )}
        slot="planner"
      />
      <RoleGlyphTile
        glyph={roleGlyph(binding?.implementer ?? LEAD_TARGET, catalog, leadSelection)}
        slot="implementer"
      />
      <RoleGlyphTile
        glyph={roleGlyph(binding?.reviewer ?? null, catalog, leadSelection)}
        slot="reviewer"
      />
    </>
  );
}

/** Asks once more before a preset is removed, in the place of its row. */
function RemovePartnerBar(props: {
  readonly name: string;
  readonly removing: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  return (
    <div
      role="group"
      aria-label={gt`Remove ${{ name: props.name }}?`}
      className="flex min-h-8 min-w-0 items-center gap-1.5 rounded-sm border border-destructive/24 bg-destructive/6 px-2 py-1"
      data-partner-remove="true"
    >
      <span className="min-w-0 flex-1 truncate text-xs" dir="auto">
        {gt`Remove "${{ name: props.name }}"?`}
      </span>
      <Button
        size="xs"
        variant="ghost"
        disabled={props.removing}
        autoFocus
        onClick={props.onCancel}
      >
        <T>Cancel</T>
      </Button>
      <Button size="xs" variant="destructive" disabled={props.removing} onClick={props.onConfirm}>
        <T>Remove</T>
      </Button>
    </div>
  );
}

/** Up and Down move between the partner rows, as in a radio group. */
function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>("[data-partner-row]:not(:disabled)"),
  );
  const index = rows.findIndex((row) => row === event.target);
  const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
  if (index < 0 || next === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus();
}

function RoleGlyphTile({
  glyph,
  slot,
  size = "role",
}: {
  readonly glyph: RoleGlyph;
  readonly slot: "planner" | "implementer" | "reviewer" | "lead";
  readonly size?: "role" | "lead";
}) {
  const iconClassName = size === "lead" ? "size-4" : "size-3.5";
  const entry = glyph.kind === "model" || glyph.kind === "lead" ? glyph.entry : null;
  return (
    <span
      aria-hidden="true"
      data-partner-role-icon={slot}
      data-partner-role-kind={glyph.kind}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-md border",
        size === "lead" ? "size-6" : "size-5.5",
        glyph.kind === "unset"
          ? "border-dashed border-border text-muted-foreground/70"
          : "border-border/60 bg-card",
      )}
    >
      {glyph.kind === "unset" ? (
        <MinusIcon className={cn(iconClassName, "text-muted-foreground/70")} />
      ) : entry !== null ? (
        <ProviderInstanceIcon
          driverKind={entry.driverKind}
          displayName={entry.displayName}
          accentColor={entry.accentColor}
          acpRegistryAgentId={entry.acpRegistryAgentId}
          acpRegistryIconUrl={entry.acpRegistryIconUrl}
          size="compact"
          iconClassName={iconClassName}
          indicatorBackground="var(--card)"
        />
      ) : glyph.kind === "lead" ? (
        <UserRoundIcon className={cn(iconClassName, "text-muted-foreground")} />
      ) : (
        <CpuIcon className={cn(iconClassName, "text-muted-foreground")} />
      )}
    </span>
  );
}

/** The lineup of a partner on one line, each role with the model that runs it. */
function lineupLabel(
  binding: ThreadModelPartnerBinding,
  catalog: ModelPartnerCatalog,
  leadSelection: ModelSelection | null,
  resolve: MessageResolver,
): string {
  const planner = roleName(resolveModelPartnerPlanner(binding), catalog, leadSelection, resolve);
  const implementer = roleName(binding.implementer, catalog, leadSelection, resolve);
  const reviewer =
    binding.reviewer === null
      ? resolve(msg("No review step"))
      : roleName(binding.reviewer, catalog, leadSelection, resolve);
  return [
    [ROLE_LABELS.planner, planner],
    [ROLE_LABELS.implementer, implementer],
    [ROLE_LABELS.reviewer, reviewer],
  ]
    .map(([role, name]) => `${resolve(role)} ${name ?? resolve(msg("Not set"))}`)
    .join(" · ");
}

/** A read-only line of the partner's policy; a click opens the editor that changes it. */
function PolicyRow(props: {
  readonly icon: ComponentType<SVGProps<SVGSVGElement>>;
  readonly label: string;
  readonly value: string;
  /** Null where this connection cannot edit presets. */
  readonly onEdit: (() => void) | null;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const Icon = props.icon;
  const body = (
    <>
      <span className="flex min-w-0 items-center gap-2 text-foreground">
        <Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />
        <span className="shrink-0">{props.label}</span>
      </span>
      <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
        <span className="truncate" dir="auto">
          {props.value}
        </span>
        {props.onEdit === null ? null : (
          <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0 opacity-60" />
        )}
      </span>
    </>
  );
  return props.onEdit === null ? (
    <div className="flex h-6.5 w-full min-w-0 items-center justify-between gap-3 px-1.5 text-xs">
      {body}
    </div>
  ) : (
    <button
      type="button"
      aria-label={gt`${{ label: props.label }}: ${{ value: props.value }}`}
      disabled={props.disabled}
      onClick={props.onEdit}
      className="flex h-6.5 w-full min-w-0 cursor-pointer items-center justify-between gap-3 rounded-md px-1.5 text-xs outline-none transition-colors motion-reduce:transition-none hover:bg-foreground/[0.05] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
    >
      {body}
    </button>
  );
}

function ModelPartnerPickerBody(props: {
  readonly environmentId: EnvironmentId;
  readonly partner: ComposerModelPartner;
  readonly catalog: ModelPartnerCatalog;
  readonly leadSelection: ModelSelection | null;
  readonly canEditPresets: boolean;
  readonly onOpenEditor: (preset: ModelPartnerPreset | null) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { partner } = props;
  const [confirmDeleteId, setConfirmDeleteId] = useState<ModelPartnerPresetId | null>(null);
  // True while a removal is on its way to the server so list actions wait for it to settle.
  const [writing, setWriting] = useState(false);
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);
  // The row under the pointer or the focus, whose lineup the footer shows.
  const [previewId, setPreviewId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const onOpenEditor = (preset: ModelPartnerPreset | null) => {
    if (rootRef.current === null) return;
    setConfirmDeleteId(null);
    props.onOpenEditor(preset);
  };
  const onClose = () => {
    if (rootRef.current === null) return;
    setConfirmDeleteId(null);
    props.onClose();
  };
  // Focus asked for is given as the control that takes it is drawn: the Delete button that a
  // cancelled question put back, or the first row after a removal.
  const focusListWhenDrawn = (node: HTMLElement | null) => {
    if (node === null || focusRequest?.kind !== "list") return;
    setFocusRequest(null);
    node.querySelector<HTMLElement>("[data-partner-row]")?.focus();
  };
  const focusDeleteWhenDrawn = (id: ModelPartnerPresetId) => (node: HTMLElement | null) => {
    if (node === null || focusRequest?.kind !== "delete" || focusRequest.id !== id) return;
    setFocusRequest(null);
    node.querySelector<HTMLElement>("[data-partner-delete-id]")?.focus();
  };
  // The row that held focus is gone, so the list takes it back.
  const focusList = () =>
    listRef.current?.querySelector<HTMLElement>("[data-partner-row]")?.focus();
  const defaultPreset = partner.presets.find((preset) => preset.id === partner.defaultPresetId);
  const activePartner = partner.activePartner;
  // A thread keeps the preset as it was bound, so one edited since is shown as it runs, apart from
  // its preset; a checkmark on the preset would name models the thread does not run.
  const detachedPartner =
    activePartner !== null &&
    !partner.presets.some((preset) => isModelPartnerPresetActive(preset, activePartner))
      ? activePartner
      : null;
  const detached =
    detachedPartner === null ? null : describeModelPartner(detachedPartner, props.catalog, m);
  const solo: PartnerChoice = {
    id: "solo",
    name: gt`Solo`,
    binding: null,
    preset: null,
    checked: activePartner === null,
    ariaLabel: gt`Solo. One model handles the whole turn`,
    description: gt`One model handles the whole turn`,
    isDefault: false,
    isUnavailable: false,
  };
  const detachedChoice: PartnerChoice | null =
    detachedPartner === null || detached === null
      ? null
      : {
          id: "detached",
          name: detachedPartner.name,
          binding: detachedPartner,
          preset: null,
          checked: true,
          ariaLabel: [detachedPartner.name, `${detached.summary} · ${detached.detail}`].join(" · "),
          description: detached.detail,
          isDefault: false,
          isUnavailable: false,
        };
  const choices: ReadonlyArray<PartnerChoice> = [
    solo,
    ...(detachedChoice === null ? [] : [detachedChoice]),
    ...partner.presets.map((preset) => {
      const description = describeModelPartner(preset, props.catalog, m);
      const isDefault = preset.id === partner.defaultPresetId;
      const isUnavailable = partner.availabilityOf(preset).status === "unavailable";
      return {
        id: preset.id,
        name: preset.name,
        binding: toThreadModelPartnerBinding(preset),
        preset,
        checked: isModelPartnerPresetActive(preset, activePartner),
        ariaLabel: [
          preset.name,
          ...(isDefault ? [gt`Default`] : []),
          ...(isUnavailable ? [gt`Unavailable`] : []),
          `${description.summary} · ${description.detail}`,
        ].join(" · "),
        description: description.detail,
        isDefault,
        isUnavailable,
      } satisfies PartnerChoice;
    }),
  ];
  const activeChoice = choices.find((choice) => choice.checked) ?? null;
  const preview = choices.find((choice) => choice.id === previewId) ?? activeChoice ?? null;

  /** Removes `preset`, then tells the view that asked, unless another has taken its place. */
  const remove = (preset: ModelPartnerPreset, onRemoved: () => void): Promise<void> => {
    const view = rootRef.current;
    // The control that asked is about to wait disabled. Left focused, the browser drops focus to
    // the page as it is disabled, and the popover then takes focus back on the next frame, over
    // the row the list is given once the change settles.
    view?.closest<HTMLElement>("[data-slot='popover-popup']")?.focus();
    setWriting(true);
    return deleteModelPartnerPreset({
      registry,
      environmentId: props.environmentId,
      preset,
      resolve: m,
    }).then(
      () => {
        if (rootRef.current !== view) return;
        setConfirmDeleteId(null);
        setWriting(false);
        onRemoved();
      },
      // The toast said why; the question stays where it was so it can be answered again.
      (error: unknown) => {
        if (rootRef.current === view) setWriting(false);
        return Promise.reject(error);
      },
    );
  };

  const openPreviewEditor = () => {
    if (preview?.preset != null) onOpenEditor(preview.preset);
  };
  const previewLineup =
    preview !== null && preview.binding !== null
      ? lineupLabel(preview.binding, props.catalog, props.leadSelection, m)
      : null;

  return (
    <div
      ref={rootRef}
      className="grid w-full min-w-0 grid-cols-1 gap-1 p-1.5"
      data-model-partner-picker="true"
    >
      <div className={`${PICKER_COLUMNS} pt-1 pb-0.5`} data-model-partner-columns="header">
        <span className="grid grid-cols-[minmax(0,1fr)_124px] items-center gap-x-2">
          <span className="min-w-0 truncate font-semibold text-foreground text-xs">
            <T>Model partner</T>
          </span>
          <span className="grid grid-cols-3 text-center text-3xs font-semibold text-muted-foreground">
            <span>{m(COLUMN_LABELS.planner)}</span>
            <span>{m(COLUMN_LABELS.implementer)}</span>
            <span>{m(COLUMN_LABELS.reviewer)}</span>
          </span>
        </span>
        <span className="flex justify-end">
          {props.canEditPresets ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`New model partner`}
              disabled={writing}
              onClick={() => onOpenEditor(null)}
            >
              <PlusIcon />
            </Button>
          ) : null}
        </span>
      </div>
      <div
        ref={(node) => {
          listRef.current = node;
          focusListWhenDrawn(node);
        }}
        role="radiogroup"
        aria-label={gt`Model partner`}
        onKeyDown={moveBetweenRows}
        onMouseLeave={() => setPreviewId(null)}
        onBlurCapture={() => setPreviewId(null)}
        className="grid max-h-47 min-h-0 gap-0.5 overflow-y-auto"
      >
        {choices.map((choice) => {
          const preset = choice.preset;
          if (preset !== null && confirmDeleteId === preset.id) {
            return (
              <RemovePartnerBar
                key={choice.id}
                name={preset.name}
                removing={writing}
                onCancel={() => {
                  // The question took the row's Delete button away, so that is where focus returns.
                  setFocusRequest({ kind: "delete", id: preset.id });
                  setConfirmDeleteId(null);
                }}
                onConfirm={() => {
                  // The toast reports a failure; the question stays for another answer.
                  remove(preset, focusList).catch(() => {});
                }}
              />
            );
          }
          return (
            <div
              key={choice.id}
              ref={preset === null ? undefined : focusDeleteWhenDrawn(preset.id)}
              data-partner-choice={choice.id}
              data-preview={choice.id === preview?.id ? "true" : undefined}
              onMouseEnter={() => setPreviewId(choice.id)}
              onFocusCapture={() => setPreviewId(choice.id)}
              data-model-partner-columns="row"
              className={cn(
                PICKER_COLUMNS,
                "min-w-0 rounded-lg py-0.5 transition-colors motion-reduce:transition-none hover:bg-foreground/[0.05] data-[preview]:bg-foreground/[0.05]",
              )}
            >
              <button
                type="button"
                role="radio"
                aria-checked={choice.checked}
                aria-label={choice.ariaLabel}
                data-partner-row
                onClick={() => {
                  // A thread keeps the preset as it was bound, so a preset is picked by its id.
                  if (preset !== null) partner.selectPreset(preset);
                  else partner.selectPartner(choice.binding);
                  onClose();
                }}
                className="grid min-w-0 cursor-pointer grid-cols-[auto_minmax(0,1fr)_124px] items-center gap-x-2 gap-y-0 rounded-md py-1 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span className="col-start-1 row-span-2 self-center">
                  <RoleGlyphTile
                    glyph={
                      choice.binding === null
                        ? roleGlyph(LEAD_TARGET, props.catalog, props.leadSelection)
                        : leadTileGlyph(choice.binding, props.catalog, props.leadSelection)
                    }
                    slot="lead"
                    size="lead"
                  />
                </span>
                <span className="col-start-2 row-start-1 flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 truncate font-medium text-foreground" dir="auto">
                    {choice.name}
                  </span>
                  {choice.isDefault ? (
                    <Badge variant="secondary" size="sm">
                      <T context="marks the partner new threads start with">Default</T>
                    </Badge>
                  ) : null}
                  {choice.isUnavailable ? (
                    <Badge variant="warning" size="sm">
                      <T>Unavailable</T>
                    </Badge>
                  ) : null}
                  {choice.checked ? (
                    <CheckIcon
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-info-foreground"
                    />
                  ) : null}
                </span>
                <span
                  aria-hidden="true"
                  className="col-start-3 row-start-1 grid shrink-0 grid-cols-3 items-center justify-items-center"
                >
                  {roleColumns(choice.binding, props.catalog, props.leadSelection)}
                </span>
                {/* Under the role tiles too, so the policy reads whole beside the edit buttons. */}
                <span
                  className="col-start-2 col-span-2 row-start-2 min-w-0 truncate text-muted-foreground text-xs"
                  dir="auto"
                >
                  {choice.description}
                </span>
              </button>
              {preset !== null && props.canEditPresets ? (
                <div className="flex items-center justify-end gap-0.5">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Edit ${{ name: preset.name }}`}
                    disabled={writing}
                    onClick={() => onOpenEditor(preset)}
                  >
                    <PencilIcon />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-destructive"
                    aria-label={gt`Delete ${{ name: preset.name }}`}
                    data-partner-delete-id={preset.id}
                    disabled={writing}
                    onClick={() => setConfirmDeleteId(preset.id)}
                  >
                    <Trash2Icon />
                  </Button>
                </div>
              ) : (
                <span aria-hidden="true" />
              )}
            </div>
          );
        })}
      </div>
      {!partner.draftFollowsDefault && defaultPreset !== undefined ? (
        <Button
          size="xs"
          variant="ghost"
          className="justify-start"
          onClick={() => {
            partner.followDefault();
            onClose();
          }}
        >
          <T>
            Use the default (<Var>{defaultPreset.name}</Var>)
          </T>
        </Button>
      ) : null}
      {/* Both blocks keep their height whichever row is previewed: the popup opens upward, so one
          that grew under the pointer would carry the next row into its place. */}
      <div
        className="grid h-13 content-start gap-0.5 border-t border-border/60 px-0.5 pt-1.5"
        data-model-partner-policy={preview?.id ?? ""}
      >
        {preview === null ? null : preview.binding === null ? (
          <div className="flex h-6.5 w-full min-w-0 items-center gap-2 px-1.5 text-xs text-muted-foreground">
            <UserRoundIcon aria-hidden="true" className="size-3.5" />
            <span className="min-w-0 truncate">{gt`Working solo has no review policy`}</span>
          </div>
        ) : (
          <>
            <PolicyRow
              icon={ShieldCheckIcon}
              label={m(ROLE_LABELS.reviewer)}
              value={
                preview.binding.reviewer === null
                  ? m(msg("No review step"))
                  : m(MODEL_PARTNER_REVIEW_TRIGGER_LABELS[preview.binding.reviewTrigger])
              }
              onEdit={props.canEditPresets && preview.preset !== null ? openPreviewEditor : null}
              disabled={writing}
            />
            {preview.binding.reviewer === null ? null : (
              <PolicyRow
                icon={WrenchIcon}
                label={m(msg("Fix rounds"))}
                value={modelPartnerFixRoundsLabel(preview.binding.maxFixRounds, m)}
                onEdit={props.canEditPresets && preview.preset !== null ? openPreviewEditor : null}
                disabled={writing}
              />
            )}
          </>
        )}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-border/60 px-2 pt-1.5 text-2xs text-muted-foreground">
        {preview === null ? null : preview.binding === null || previewLineup === null ? (
          <span className="min-w-0 truncate" data-model-partner-preview={preview.id}>
            {preview.description}
          </span>
        ) : (
          <span className="min-w-0 truncate" data-model-partner-preview={preview.id} dir="auto">
            {previewLineup}
          </span>
        )}
        <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd>
          <Kbd>↵</Kbd>
        </span>
      </div>
    </div>
  );
}

/** The composer's model partner trigger, its picker popup, and its centered preset editor dialog. */
export function ComposerModelPartnerControl(props: {
  readonly environmentId: EnvironmentId;
  readonly size: ComposerControlSize;
  readonly disabled: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly partner: ComposerModelPartner;
  readonly catalog: ModelPartnerCatalog;
  readonly leadSelection: ModelSelection | null;
  /** Whether this connection may save presets from here. */
  readonly canEditPresets: boolean;
  /** What the pet shows of the partner and its turn. */
  readonly display: PartnerDisplayState;
  /** Where the trigger is drawn; the slot that placement names holds `triggerHost`. */
  readonly placement: ComposerPartnerPlacement;
  /** The one element the trigger renders into. Slots adopt it in turn, so the trigger never remounts. */
  readonly triggerHost: HTMLElement;
  /** The whole composer stack, the cards above the card included, that the popup opens over. */
  readonly stackAnchor: HTMLElement | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const floating = useComposerMenuProps();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const refocusTriggerRef = useRef(false);
  const editorSessionRef = useRef(0);
  const activeEditorKeyRef = useRef<number | null>(null);
  const [editing, setEditing] = useState<EditingPresetState>(null);
  const { partner, display } = props;
  const activePartner = partner.activePartner;
  const triggerLabel =
    activePartner === null ? gt`Partner` : modelPartnerSummary(activePartner, props.catalog, m);
  // The gutter pet and the inline avatar are different buttons: one that held focus hands it to its successor.
  const bindTrigger = (node: HTMLButtonElement | null) => {
    const previous = triggerRef.current;
    if (node === null) {
      refocusTriggerRef.current =
        previous !== null && previous === previous.ownerDocument.activeElement;
      return;
    }
    triggerRef.current = node;
    if (!refocusTriggerRef.current) return;
    refocusTriggerRef.current = false;
    node.focus({ preventScroll: true });
  };

  const openEditor = (preset: ModelPartnerPreset | null) => {
    const key = editorSessionRef.current + 1;
    editorSessionRef.current = key;
    activeEditorKeyRef.current = key;
    setEditing({ key, preset });
    props.onOpenChange(false);
  };

  const closeEditor = (expectedKey?: number) => {
    if (expectedKey !== undefined && activeEditorKeyRef.current !== expectedKey) return;
    activeEditorKeyRef.current = null;
    setEditing(null);
  };

  const saveFromDialog = (
    session: NonNullable<EditingPresetState>,
    draft: ModelPartnerPresetDraft,
  ) =>
    saveModelPartnerPreset({
      registry,
      environmentId: props.environmentId,
      previous: session.preset,
      draft,
      resolve: m,
    }).then((saved) => {
      if (session.preset === null) partner.selectPreset(saved);
      closeEditor(session.key);
    });

  const removeFromDialog = (sessionKey: number, preset: ModelPartnerPreset): Promise<void> =>
    deleteModelPartnerPreset({
      registry,
      environmentId: props.environmentId,
      preset,
      resolve: m,
    }).then(() => {
      closeEditor(sessionKey);
    });

  const popupAnchor = useComposerPartnerPopupAnchor(props.stackAnchor, props.placement, props.open);
  const pet = (
    <ComposerPartnerPet
      ref={bindTrigger}
      variant={props.placement === "gutter" ? "gutter" : "inline"}
      size={props.size}
      pose={display.pose}
      open={props.open}
      tone={display.tone}
      busy={display.busy}
      bubble={display.bubble}
      plate={display.plate}
      data-composer-shortcut="composer.partner"
      data-chat-composer-model-partner="true"
      disabled={props.disabled}
      aria-pressed={activePartner !== null}
      aria-label={gt`Model partner: ${{ partner: triggerLabel }}`}
      label={
        props.placement === "collapsed" ? null : (
          <span data-composer-control-label className="@max-[27rem]/context-footer:hidden">
            {activePartner === null ? <T>+ Partner</T> : <T>Partner</T>}
          </span>
        )
      }
    />
  );

  return (
    <>
      <Popover
        modal
        open={props.open}
        onOpenChange={(next) => {
          if (next && props.disabled) return;
          props.onOpenChange(next);
        }}
      >
        {createPortal(<PopoverTrigger render={pet} />, props.triggerHost)}
        <PopoverPopup
          {...floating}
          // When closing to open the centered editor dialog, do not steal focus back to the composer.
          finalFocus={editing !== null ? false : floating.finalFocus}
          anchor={popupAnchor ?? undefined}
          side="top"
          align="start"
          // Over the pet's own left edge in the gutter, over the stack's left edge elsewhere.
          alignOffset={
            popupAnchor === null ? 0 : composerPartnerPopupAlignOffset(popupAnchor, props.placement)
          }
          sideOffset={8}
          collisionAvoidance={{ side: "none", align: "shift" }}
          touchBackdrop
          padding="none"
          width="lg"
          className="before:hidden"
          data-model-partner-popup="true"
        >
          <ModelPartnerPickerBody
            environmentId={props.environmentId}
            partner={partner}
            catalog={props.catalog}
            leadSelection={props.leadSelection}
            canEditPresets={props.canEditPresets}
            onOpenEditor={openEditor}
            onClose={() => props.onOpenChange(false)}
          />
        </PopoverPopup>
      </Popover>
      <Dialog
        open={editing !== null}
        onOpenChange={(next) => {
          if (!next) closeEditor();
        }}
      >
        <DialogPopup
          {...floating}
          finalFocus={floating.finalFocus ?? triggerRef}
          className="max-h-[min(82dvh,42rem)] overflow-hidden sm:max-w-lg"
          data-model-partner-editor-dialog="true"
        >
          {editing !== null ? (
            <>
              <DialogHeader className="shrink-0">
                <DialogTitle>
                  {editing.preset === null ? gt`New model partner` : gt`Edit model partner`}
                </DialogTitle>
              </DialogHeader>
              <ModelPartnerPresetEditor
                key={editing.key}
                layout="dialog"
                catalog={props.catalog}
                leadSelection={props.leadSelection}
                initial={editing.preset}
                environmentId={props.environmentId}
                onCancel={() => closeEditor(editing.key)}
                onSave={(draft) => saveFromDialog(editing, draft)}
                {...(props.canEditPresets && editing.preset !== null
                  ? {
                      onDelete: () => removeFromDialog(editing.key, editing.preset!),
                    }
                  : {})}
              />
            </>
          ) : null}
        </DialogPopup>
      </Dialog>
    </>
  );
}
