import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  XIcon,
} from "lucide-react";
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
import { MASCOT_AVATAR_POOL, MascotAvatar } from "../avatars/MascotAvatar";
import { SeatModelPicker } from "../modals/SeatModelPicker";
import type { ModelSpec, SeatConfig } from "../schemas";
import {
  deletePresetWithCas,
  deleteRoleWithCas,
  exportRoleLibraryBundleJson,
  forceResolveCasConflict,
  formatConflictValuePreview,
  importRoleLibraryBundleWithCas,
  parseRoleLibraryImportJson,
  restoreBuiltInDefaultsWithCas,
  roleEntryToSeatConfig,
  savePresetWithCas,
  saveRoleWithCas,
  slugifyRoleOrPresetId,
  useRoleLibraryStore,
  type ImportValidationErrorCode,
  type PresetLibraryEntry,
  type PrdWorkflowStoreClient,
  type RoleLibraryEntry,
  type StoreCasConflict,
  type StoredPreset,
  type StoredRole,
} from "./roleLibraryStore";

export interface RoleLibraryViewProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId?: ProjectId | null | undefined;
  readonly storeClient?: PrdWorkflowStoreClient | undefined;
  readonly providerInstanceEntries?: ReadonlyArray<ProviderInstanceEntry> | undefined;
  readonly activeSeatRoleIds?: ReadonlyArray<string> | undefined;
  readonly moderatorRoleId?: string | undefined;
  readonly onStartDiscussionWithTeam?:
    | ((team: {
        readonly seats: ReadonlyArray<SeatConfig>;
        readonly moderator: SeatConfig;
      }) => void)
    | undefined;
}

const ROLE_COLOR_SWATCHES = [
  "#78716c",
  "#8b5cf6",
  "#ec4899",
  "#3b82f6",
  "#10b981",
  "#eab308",
  "#a855f7",
  "#06b6d4",
  "#64748b",
  "#f97316",
] as const;

const IMPORT_ERROR_COPY: Readonly<Record<ImportValidationErrorCode, string>> = {
  invalid_json: msg("Invalid JSON syntax. Please check the payload and try again."),
  schema_mismatch: msg("JSON does not match the Role Library bundle schema (schemaVersion: 1)."),
  invalid_role_id: msg(
    "Role ID must start with a letter or digit and use only letters, digits, '-' or '_'.",
  ),
  empty_role_label: msg("Every imported role must have a non-empty label."),
  invalid_preset_id: msg(
    "Preset ID must start with a letter or digit and use only letters, digits, '-' or '_'.",
  ),
  empty_preset_name: msg("Every imported preset must have a non-empty name."),
  invalid_preset_seats: msg("Every imported preset must configure between 2 and 5 seat roles."),
  invalid_preset_bounds: msg(
    "Preset round, convergence, or character budget bounds are out of range.",
  ),
};

interface RoleDraft {
  readonly mode: "create" | "edit";
  readonly id: string;
  readonly label: string;
  readonly duty: string;
  readonly avatarId: string;
  readonly color: string;
  readonly readOnly: boolean;
  readonly isModerator: boolean;
  readonly defaultModel: ModelSpec | undefined;
  readonly builtIn: boolean;
  readonly expectedEtag: string | null;
}

interface PresetDraft {
  readonly mode: "create" | "edit";
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly seatRoles: ReadonlyArray<string>;
  readonly moderatorRole: string;
  readonly maxRounds: number;
  readonly maxExtraRounds: number;
  readonly convergeAt: number;
  readonly charBudget: number;
  readonly crossDomain: boolean;
  readonly rootCause: boolean;
  readonly skipDesign: boolean;
  readonly builtIn: boolean;
  readonly expectedEtag: string | null;
}

function createEmptyRoleDraft(): RoleDraft {
  return {
    mode: "create",
    id: "",
    label: "",
    duty: "",
    avatarId: "cat-coffee",
    color: "#f97316",
    readOnly: true,
    isModerator: false,
    defaultModel: undefined,
    builtIn: false,
    expectedEtag: null,
  };
}

function roleEntryToDraft(entry: RoleLibraryEntry): RoleDraft {
  return {
    mode: "edit",
    id: entry.role.id,
    label: entry.role.label,
    duty: entry.role.duty,
    avatarId: entry.role.avatarId,
    color: entry.role.color,
    readOnly: entry.role.readOnly,
    isModerator: Boolean(entry.role.isModerator),
    defaultModel: entry.role.defaultModel,
    builtIn: Boolean(entry.role.builtIn),
    expectedEtag: entry.etag,
  };
}

function createEmptyPresetDraft(roles: ReadonlyArray<RoleLibraryEntry>): PresetDraft {
  const defaultSeats = roles
    .filter((entry) => !entry.role.isModerator)
    .slice(0, 3)
    .map((entry) => entry.role.id);
  return {
    mode: "create",
    id: "",
    name: "",
    description: "",
    seatRoles: defaultSeats.length >= 2 ? defaultSeats : ["reviewer", "auditor"],
    moderatorRole: roles.find((entry) => entry.role.isModerator)?.role.id ?? "editor",
    maxRounds: 3,
    maxExtraRounds: 2,
    convergeAt: 1,
    charBudget: 240_000,
    crossDomain: true,
    rootCause: true,
    skipDesign: false,
    builtIn: false,
    expectedEtag: null,
  };
}

function presetEntryToDraft(entry: PresetLibraryEntry): PresetDraft {
  return {
    mode: "edit",
    id: entry.preset.id,
    name: entry.preset.name,
    description: entry.preset.description,
    seatRoles: entry.preset.seatRoles,
    moderatorRole: entry.preset.moderatorRole,
    maxRounds: entry.preset.maxRounds,
    maxExtraRounds: entry.preset.maxExtraRounds,
    convergeAt: entry.preset.convergeAt,
    charBudget: entry.preset.charBudget,
    crossDomain: entry.preset.crossDomain,
    rootCause: entry.preset.rootCause,
    skipDesign: entry.preset.skipDesign,
    builtIn: Boolean(entry.preset.builtIn),
    expectedEtag: entry.etag,
  };
}

export function RoleLibraryView(props: RoleLibraryViewProps) {
  const gt = useGT();
  const resolve = useMessages();
  const store = useRoleLibraryStore(props.environmentId, props.storeClient);

  const [roleDraft, setRoleDraft] = useState<RoleDraft | null>(null);
  const [presetDraft, setPresetDraft] = useState<PresetDraft | null>(null);
  const [exportJson, setExportJson] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<StoreCasConflict | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{
    readonly kind: "ok" | "error";
    readonly text: string;
  } | null>(null);

  const activeSeatSet = new Set(props.activeSeatRoleIds ?? ["reviewer", "ideator", "auditor"]);
  const moderatorRoleId = props.moderatorRoleId ?? "editor";

  const handleSaveRole = async () => {
    if (!roleDraft || busy) return;
    const label = roleDraft.label.trim();
    if (!label) {
      setNotice({ kind: "error", text: gt`Role label is required.` });
      return;
    }
    const id =
      roleDraft.mode === "create"
        ? roleDraft.id.trim() || slugifyRoleOrPresetId(label)
        : roleDraft.id;
    const payload: StoredRole = {
      id,
      label,
      duty: roleDraft.duty.trim(),
      avatarId: roleDraft.avatarId,
      color: roleDraft.color,
      readOnly: roleDraft.readOnly,
      ...(roleDraft.isModerator ? { isModerator: true } : {}),
      ...(roleDraft.defaultModel ? { defaultModel: roleDraft.defaultModel } : {}),
      ...(roleDraft.builtIn ? { builtIn: true } : {}),
    };
    setBusy(true);
    const outcome = await saveRoleWithCas(store.adapter, payload, roleDraft.expectedEtag);
    setBusy(false);
    if (!outcome.ok) {
      if (outcome.kind === "conflict") {
        setConflict(outcome.conflict);
      } else {
        setNotice({ kind: "error", text: outcome.message });
      }
      return;
    }
    setRoleDraft(null);
    setNotice({ kind: "ok", text: gt`Saved role "${{ label }}" to workflow store.` });
    store.refresh();
  };

  const handleInlineRoleModelChange = async (
    entry: RoleLibraryEntry,
    nextModel: ModelSpec | undefined,
  ) => {
    if (busy) return;
    const nextRole: StoredRole = {
      ...entry.role,
      ...(nextModel ? { defaultModel: nextModel } : {}),
    };
    if (!nextModel) {
      delete (nextRole as { defaultModel?: ModelSpec }).defaultModel;
    }
    setBusy(true);
    const outcome = await saveRoleWithCas(store.adapter, nextRole, entry.etag);
    setBusy(false);
    if (!outcome.ok) {
      if (outcome.kind === "conflict") {
        setConflict(outcome.conflict);
      } else {
        setNotice({ kind: "error", text: outcome.message });
      }
      return;
    }
    setNotice({
      kind: "ok",
      text: gt`Updated default model for ${{ label: entry.role.label }}.`,
    });
    store.refresh();
  };

  const handleDeleteRole = async (entry: RoleLibraryEntry) => {
    if (busy || entry.etag === null) return;
    setBusy(true);
    const outcome = await deleteRoleWithCas(store.adapter, entry);
    setBusy(false);
    if (!outcome.ok) {
      if (outcome.kind === "conflict") {
        setConflict(outcome.conflict);
      } else {
        setNotice({ kind: "error", text: outcome.message });
      }
      return;
    }
    setNotice({ kind: "ok", text: gt`Deleted role "${{ label: entry.role.label }}".` });
    store.refresh();
  };

  const handleSavePreset = async () => {
    if (!presetDraft || busy) return;
    const name = presetDraft.name.trim();
    if (!name) {
      setNotice({ kind: "error", text: gt`Preset name is required.` });
      return;
    }
    if (presetDraft.seatRoles.length < 2 || presetDraft.seatRoles.length > 5) {
      setNotice({ kind: "error", text: gt`Select between 2 and 5 seats for a preset.` });
      return;
    }
    const id =
      presetDraft.mode === "create"
        ? presetDraft.id.trim() || slugifyRoleOrPresetId(name)
        : presetDraft.id;
    const payload: StoredPreset = {
      id,
      name,
      description: presetDraft.description.trim(),
      seatRoles: presetDraft.seatRoles,
      moderatorRole: presetDraft.moderatorRole,
      maxRounds: presetDraft.maxRounds,
      maxExtraRounds: presetDraft.maxExtraRounds,
      convergeAt: presetDraft.convergeAt,
      charBudget: presetDraft.charBudget,
      crossDomain: presetDraft.crossDomain,
      rootCause: presetDraft.rootCause,
      skipDesign: presetDraft.skipDesign,
      ...(presetDraft.builtIn ? { builtIn: true } : {}),
    };
    setBusy(true);
    const outcome = await savePresetWithCas(store.adapter, payload, presetDraft.expectedEtag);
    setBusy(false);
    if (!outcome.ok) {
      if (outcome.kind === "conflict") {
        setConflict(outcome.conflict);
      } else {
        setNotice({ kind: "error", text: outcome.message });
      }
      return;
    }
    setPresetDraft(null);
    setNotice({ kind: "ok", text: gt`Saved preset "${{ name }}".` });
    store.refresh();
  };

  const handleDeletePreset = async (entry: PresetLibraryEntry) => {
    if (busy || entry.etag === null) return;
    setBusy(true);
    const outcome = await deletePresetWithCas(store.adapter, entry);
    setBusy(false);
    if (!outcome.ok) {
      if (outcome.kind === "conflict") {
        setConflict(outcome.conflict);
      } else {
        setNotice({ kind: "error", text: outcome.message });
      }
      return;
    }
    setNotice({ kind: "ok", text: gt`Deleted preset "${{ name: entry.preset.name }}".` });
    store.refresh();
  };

  const handleRestoreDefaults = async () => {
    if (busy) return;
    setBusy(true);
    const outcome = await restoreBuiltInDefaultsWithCas(
      store.adapter,
      store.roles,
      store.presets,
      resolve,
    );
    setBusy(false);
    if (!outcome.ok) {
      if (outcome.kind === "conflict") {
        setConflict(outcome.conflict);
      } else {
        setNotice({ kind: "error", text: outcome.message });
      }
      return;
    }
    setNotice({
      kind: "ok",
      text: gt`Restored ${{ count: outcome.data.restoredCount }} built-in defaults.`,
    });
    store.refresh();
  };

  const handleImportSubmit = async () => {
    if (busy) return;
    const parsed = parseRoleLibraryImportJson(importText);
    if (!parsed.ok) {
      setImportError(resolve(IMPORT_ERROR_COPY[parsed.errorCode]));
      return;
    }
    setImportError(null);
    setBusy(true);
    const outcome = await importRoleLibraryBundleWithCas(
      store.adapter,
      parsed.bundle,
      store.roles,
      store.presets,
    );
    setBusy(false);
    if (!outcome.ok) {
      if (outcome.kind === "conflict") {
        setConflict(outcome.conflict);
      } else {
        setImportError(outcome.message);
      }
      return;
    }
    setImportOpen(false);
    setImportText("");
    setNotice({
      kind: "ok",
      text: gt`Imported ${{ count: outcome.data.importedCount }} role/preset entries.`,
    });
    store.refresh();
  };

  const handleConflictRefresh = () => {
    setConflict(null);
    setRoleDraft(null);
    setPresetDraft(null);
    store.refresh();
    setNotice({ kind: "ok", text: gt`Refreshed latest roles and presets from store.` });
  };

  const handleConflictForceOverwrite = async () => {
    if (!conflict || busy) return;
    setBusy(true);
    const outcome = await forceResolveCasConflict(store.adapter, conflict);
    setBusy(false);
    if (!outcome.ok) {
      if (outcome.kind === "conflict") {
        setConflict(outcome.conflict);
      } else {
        setNotice({ kind: "error", text: outcome.message });
        setConflict(null);
      }
      return;
    }
    setConflict(null);
    setRoleDraft(null);
    setPresetDraft(null);
    setImportOpen(false);
    setNotice({ kind: "ok", text: gt`Force overwrite succeeded using latest ETag.` });
    store.refresh();
  };

  const handleDownloadExport = () => {
    if (exportJson === null) return;
    const blob = new Blob([exportJson], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "prd-discussion-roles-presets.json";
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const handleStartWithCurrentTeam = () => {
    if (!props.onStartDiscussionWithTeam) return;
    const moderatorEntry =
      store.roles.find((entry) => entry.role.id === moderatorRoleId) ?? store.roles[0];
    const seatEntries = store.roles.filter(
      (entry) => activeSeatSet.has(entry.role.id) && entry.role.id !== moderatorEntry?.role.id,
    );
    if (!moderatorEntry || seatEntries.length < 2) return;
    props.onStartDiscussionWithTeam({
      moderator: roleEntryToSeatConfig(moderatorEntry),
      seats: seatEntries.slice(0, 5).map((entry) => roleEntryToSeatConfig(entry)),
    });
  };

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6" data-prd-role-library="">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">
              <T>Role Library &amp; Presets</T>
            </h2>
            <Badge size="sm" variant={store.isUsingLocalFallback ? "outline" : "info"}>
              {store.isUsingLocalFallback ? (
                <T>Local store fallback</T>
              ) : (
                <T>Workflow store (CAS)</T>
              )}
            </Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            <T>
              Roles define persona and stage boundaries, decoupled from hot-swappable models and
              shared via expectedEtag CAS.
            </T>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            data-prd-roles-refresh=""
            disabled={busy}
            onClick={() => store.refresh()}
          >
            <RefreshCw className="size-3.5" />
            <T>Refresh</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            data-prd-roles-import=""
            disabled={busy}
            onClick={() => {
              setImportError(null);
              setImportOpen(true);
            }}
          >
            <Upload className="size-3.5" />
            <T>Import JSON</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            data-prd-roles-export=""
            disabled={busy}
            onClick={() => setExportJson(exportRoleLibraryBundleJson(store.roles, store.presets))}
          >
            <Download className="size-3.5" />
            <T>Export JSON</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            data-prd-roles-restore=""
            disabled={busy}
            onClick={() => void handleRestoreDefaults()}
          >
            <RotateCcw className="size-3.5" />
            <T>Restore Defaults</T>
          </Button>
          <Button
            size="sm"
            variant="default"
            data-prd-roles-new=""
            disabled={busy}
            onClick={() => setRoleDraft(createEmptyRoleDraft())}
          >
            <Plus className="size-3.5" />
            <T>New Role</T>
          </Button>
          {props.onStartDiscussionWithTeam && (
            <Button size="sm" variant="secondary" onClick={handleStartWithCurrentTeam}>
              <T>Start Discussion</T>
            </Button>
          )}
        </div>
      </div>

      {notice && (
        <div
          role="status"
          data-prd-roles-notice={notice.kind}
          className={cn(
            "flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs",
            notice.kind === "error"
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : "border-border bg-card text-foreground",
          )}
        >
          <span>{notice.text}</span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Dismiss notice`}
            onClick={() => setNotice(null)}
          >
            <XIcon className="size-3" />
          </Button>
        </div>
      )}

      {store.loadError && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {store.loadError}
        </div>
      )}

      <section>
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">
            <T>Role Badges</T>
          </h3>
          <span className="text-xs text-muted-foreground">
            {gt`${{ count: store.roles.length }} roles`}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {store.roles.map((entry) => {
            const { role } = entry;
            return (
              <article
                key={entry.key}
                data-prd-role-card={role.id}
                className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 shadow-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge size="sm" variant={role.readOnly ? "secondary" : "info"}>
                      {role.readOnly ? <T>Read-only</T> : <T>Writable</T>}
                    </Badge>
                    {role.isModerator && (
                      <Badge size="sm" variant="outline">
                        <CheckCircle2 className="size-3" />
                        <T>Moderator</T>
                      </Badge>
                    )}
                    <Badge size="sm" variant="outline">
                      {entry.source === "store" ? <T>Stored</T> : <T>Built-in</T>}
                    </Badge>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Edit role ${{ label: role.label }}`}
                      data-prd-edit-role={role.id}
                      onClick={() => setRoleDraft(roleEntryToDraft(entry))}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    {entry.etag !== null && (
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Delete role ${{ label: role.label }}`}
                        data-prd-delete-role={role.id}
                        disabled={busy}
                        onClick={() => void handleDeleteRole(entry)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-3">
                  <MascotAvatar avatarId={role.avatarId} color={role.color} size={46} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="inline-block size-2 shrink-0 rounded-full"
                        style={{ backgroundColor: role.color }}
                      />
                      <h4 className="truncate text-sm font-semibold">{role.label}</h4>
                    </div>
                    <p className="truncate font-mono text-2xs text-muted-foreground">{role.id}</p>
                  </div>
                </div>

                <p className="line-clamp-3 text-xs leading-relaxed text-muted-foreground">
                  {role.duty}
                </p>

                <div className="mt-auto flex flex-col gap-1 border-t border-border/60 pt-2.5">
                  <span className="text-2xs font-medium text-muted-foreground">
                    <T>Default Model (hot-swappable)</T>
                  </span>
                  <SeatModelPicker
                    environmentId={props.environmentId}
                    projectId={props.projectId ?? null}
                    providerInstanceEntries={props.providerInstanceEntries}
                    value={role.defaultModel}
                    allowClear
                    size="xs"
                    ariaLabel={gt`Default model for ${{ label: role.label }}`}
                    onChange={(nextModel) => void handleInlineRoleModelChange(entry, nextModel)}
                  />
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section>
        <div className="mb-3 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">
              <T>Discussion Presets</T>
            </h3>
            <p className="text-xs text-muted-foreground">
              <T>Reusable seat lineups, round limits, and challenge toggles.</T>
            </p>
          </div>
          <Button
            size="xs"
            variant="outline"
            data-prd-presets-new=""
            onClick={() => setPresetDraft(createEmptyPresetDraft(store.roles))}
          >
            <Plus className="size-3.5" />
            <T>New Preset</T>
          </Button>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {store.presets.map((entry) => (
            <article
              key={entry.key}
              data-prd-preset-card={entry.preset.id}
              className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4 shadow-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h4 className="truncate text-sm font-semibold">{entry.preset.name}</h4>
                  <p className="truncate font-mono text-2xs text-muted-foreground">
                    {entry.preset.id}
                  </p>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Edit preset ${{ name: entry.preset.name }}`}
                    data-prd-edit-preset={entry.preset.id}
                    onClick={() => setPresetDraft(presetEntryToDraft(entry))}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  {entry.etag !== null && (
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={gt`Delete preset ${{ name: entry.preset.name }}`}
                      data-prd-delete-preset={entry.preset.id}
                      disabled={busy}
                      onClick={() => void handleDeletePreset(entry)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  )}
                </div>
              </div>
              <p className="text-xs text-muted-foreground">{entry.preset.description}</p>
              <div className="flex flex-wrap gap-1 pt-1">
                <Badge size="sm" variant="secondary">
                  {gt`${{ count: entry.preset.seatRoles.length }} seats`}
                </Badge>
                <Badge size="sm" variant="outline">
                  {gt`${{ count: entry.preset.maxRounds }} rounds`}
                </Badge>
                {entry.preset.crossDomain && (
                  <Badge size="sm" variant="outline">
                    <T>Cross-Domain</T>
                  </Badge>
                )}
                {entry.preset.rootCause && (
                  <Badge size="sm" variant="outline">
                    <T>Root Cause</T>
                  </Badge>
                )}
              </div>
            </article>
          ))}
        </div>
      </section>

      <DialogPrimitive.Root
        open={roleDraft !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setRoleDraft(null);
        }}
      >
        {roleDraft && (
          <DialogPrimitive.Portal>
            <DialogPrimitive.Backdrop className={cn(DIALOG_BACKDROP_CLASS, "z-[110]")} />
            <DialogPrimitive.Viewport className="fixed inset-0 z-[110] grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 [-webkit-app-region:no-drag]">
              <DialogPrimitive.Popup
                className={cn(
                  DIALOG_POPUP_CLASS,
                  "row-start-2 max-h-[90dvh] w-full max-w-xl text-popover-foreground",
                )}
                data-prd-role-modal=""
              >
                <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
                  <div className="flex items-center gap-3">
                    <MascotAvatar avatarId={roleDraft.avatarId} color={roleDraft.color} size={40} />
                    <div>
                      <DialogPrimitive.Title className="text-base font-semibold">
                        {roleDraft.mode === "edit" ? (
                          <T>Edit Role Badge</T>
                        ) : (
                          <T>Create Role Badge</T>
                        )}
                      </DialogPrimitive.Title>
                      <DialogPrimitive.Description className="text-xs text-muted-foreground">
                        <T>Saved to workflow store with expectedEtag CAS.</T>
                      </DialogPrimitive.Description>
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Close`}
                    onClick={() => setRoleDraft(null)}
                  >
                    <XIcon />
                  </Button>
                </div>

                <ScrollArea scrollFade className="min-h-0 flex-1">
                  <div className="flex flex-col gap-4 p-5">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Role Label</T>
                        </span>
                        <Input
                          value={roleDraft.label}
                          placeholder={gt`e.g. Security Auditor`}
                          onChange={(event) =>
                            setRoleDraft({ ...roleDraft, label: event.target.value })
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Role ID</T>
                        </span>
                        <Input
                          value={roleDraft.id}
                          disabled={roleDraft.mode === "edit"}
                          placeholder={gt`auto-generated`}
                          font="mono"
                          onChange={(event) =>
                            setRoleDraft({ ...roleDraft, id: event.target.value })
                          }
                        />
                      </label>
                    </div>

                    <label className="flex flex-col gap-1 text-xs font-medium">
                      <span>
                        <T>Duty &amp; Perspective</T>
                      </span>
                      <Textarea
                        rows={2}
                        value={roleDraft.duty}
                        placeholder={gt`Describe what this role watches for in discussions.`}
                        onChange={(event) =>
                          setRoleDraft({ ...roleDraft, duty: event.target.value })
                        }
                      />
                    </label>

                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium">
                        <T>Mascot Avatar (14 plush badges)</T>
                      </span>
                      <div className="grid grid-cols-4 gap-2 sm:grid-cols-7">
                        {MASCOT_AVATAR_POOL.map((avatar) => {
                          const selected = roleDraft.avatarId === avatar.id;
                          return (
                            <button
                              key={avatar.id}
                              type="button"
                              aria-pressed={selected}
                              data-prd-pick-avatar={avatar.id}
                              onClick={() => setRoleDraft({ ...roleDraft, avatarId: avatar.id })}
                              className={cn(
                                "flex flex-col items-center gap-1 rounded-lg border p-2 text-2xs transition-colors",
                                selected
                                  ? "border-primary bg-primary/10"
                                  : "border-border bg-card hover:bg-accent/50",
                              )}
                            >
                              <MascotAvatar
                                avatarId={avatar.id}
                                color={roleDraft.color}
                                size={32}
                              />
                              <span className="w-full truncate text-center font-mono text-muted-foreground">
                                {avatar.id.split("-")[0]}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium">
                        <T>Lanyard Accent Color</T>
                      </span>
                      <div className="flex flex-wrap gap-2">
                        {ROLE_COLOR_SWATCHES.map((swatch) => (
                          <button
                            key={swatch}
                            type="button"
                            aria-label={swatch}
                            aria-pressed={roleDraft.color === swatch}
                            onClick={() => setRoleDraft({ ...roleDraft, color: swatch })}
                            style={{ backgroundColor: swatch }}
                            className={cn(
                              "size-6 rounded-full border-2 transition-transform",
                              roleDraft.color === swatch
                                ? "scale-110 border-foreground"
                                : "border-transparent",
                            )}
                          />
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium">
                        <T>Default Model</T>
                      </span>
                      <SeatModelPicker
                        environmentId={props.environmentId}
                        projectId={props.projectId ?? null}
                        providerInstanceEntries={props.providerInstanceEntries}
                        value={roleDraft.defaultModel}
                        allowClear
                        onChange={(nextModel) =>
                          setRoleDraft({ ...roleDraft, defaultModel: nextModel })
                        }
                      />
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-xs">
                        <span>
                          <T>Read-only (soft constraint)</T>
                        </span>
                        <Switch
                          checked={roleDraft.readOnly}
                          onCheckedChange={(checked) =>
                            setRoleDraft({ ...roleDraft, readOnly: checked })
                          }
                        />
                      </div>
                      <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-xs">
                        <span>
                          <T>Moderator candidate</T>
                        </span>
                        <Switch
                          checked={roleDraft.isModerator}
                          onCheckedChange={(checked) =>
                            setRoleDraft({ ...roleDraft, isModerator: checked })
                          }
                        />
                      </div>
                    </div>
                  </div>
                </ScrollArea>

                <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/40 px-5 py-3">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setRoleDraft(null)}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    data-prd-save-role=""
                    disabled={busy}
                    onClick={() => void handleSaveRole()}
                  >
                    <T>Save Role</T>
                  </Button>
                </div>
              </DialogPrimitive.Popup>
            </DialogPrimitive.Viewport>
          </DialogPrimitive.Portal>
        )}
      </DialogPrimitive.Root>

      <DialogPrimitive.Root
        open={presetDraft !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPresetDraft(null);
        }}
      >
        {presetDraft && (
          <DialogPrimitive.Portal>
            <DialogPrimitive.Backdrop className={cn(DIALOG_BACKDROP_CLASS, "z-[110]")} />
            <DialogPrimitive.Viewport className="fixed inset-0 z-[110] grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 [-webkit-app-region:no-drag]">
              <DialogPrimitive.Popup
                className={cn(
                  DIALOG_POPUP_CLASS,
                  "row-start-2 max-h-[90dvh] w-full max-w-xl text-popover-foreground",
                )}
                data-prd-preset-modal=""
              >
                <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
                  <DialogPrimitive.Title className="text-base font-semibold">
                    {presetDraft.mode === "edit" ? <T>Edit Preset</T> : <T>New Preset</T>}
                  </DialogPrimitive.Title>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Close`}
                    onClick={() => setPresetDraft(null)}
                  >
                    <XIcon />
                  </Button>
                </div>

                <ScrollArea scrollFade className="min-h-0 flex-1">
                  <div className="flex flex-col gap-4 p-5">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Preset Name</T>
                        </span>
                        <Input
                          value={presetDraft.name}
                          onChange={(event) =>
                            setPresetDraft({ ...presetDraft, name: event.target.value })
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Preset ID</T>
                        </span>
                        <Input
                          value={presetDraft.id}
                          disabled={presetDraft.mode === "edit"}
                          placeholder={gt`auto-generated`}
                          font="mono"
                          onChange={(event) =>
                            setPresetDraft({ ...presetDraft, id: event.target.value })
                          }
                        />
                      </label>
                    </div>

                    <label className="flex flex-col gap-1 text-xs font-medium">
                      <span>
                        <T>Description</T>
                      </span>
                      <Input
                        value={presetDraft.description}
                        onChange={(event) =>
                          setPresetDraft({ ...presetDraft, description: event.target.value })
                        }
                      />
                    </label>

                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium">
                        <T>Moderator Role</T>
                      </span>
                      <Select
                        value={presetDraft.moderatorRole}
                        onValueChange={(value) => {
                          if (value) setPresetDraft({ ...presetDraft, moderatorRole: value });
                        }}
                      >
                        <SelectTrigger size="sm">
                          <SelectValue>
                            {store.roles.find(
                              (entry) => entry.role.id === presetDraft.moderatorRole,
                            )?.role.label ?? presetDraft.moderatorRole}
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
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium">
                        <T>Debate Seats (2 to 5)</T>
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {store.roles.map((entry) => {
                          const active = presetDraft.seatRoles.includes(entry.role.id);
                          return (
                            <Button
                              key={entry.role.id}
                              type="button"
                              size="xs"
                              variant={active ? "default" : "outline"}
                              onClick={() => {
                                const nextSeats = active
                                  ? presetDraft.seatRoles.filter((id) => id !== entry.role.id)
                                  : [...presetDraft.seatRoles, entry.role.id].slice(0, 5);
                                setPresetDraft({ ...presetDraft, seatRoles: nextSeats });
                              }}
                            >
                              {entry.role.label}
                            </Button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Max Rounds</T>
                        </span>
                        <Input
                          type="number"
                          min={1}
                          max={8}
                          value={presetDraft.maxRounds}
                          onChange={(event) =>
                            setPresetDraft({
                              ...presetDraft,
                              maxRounds: Math.min(8, Math.max(1, Number(event.target.value) || 3)),
                            })
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Extra Rounds</T>
                        </span>
                        <Input
                          type="number"
                          min={0}
                          max={5}
                          value={presetDraft.maxExtraRounds}
                          onChange={(event) =>
                            setPresetDraft({
                              ...presetDraft,
                              maxExtraRounds: Math.min(
                                5,
                                Math.max(0, Number(event.target.value) || 0),
                              ),
                            })
                          }
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-xs font-medium">
                        <span>
                          <T>Converge At</T>
                        </span>
                        <Input
                          type="number"
                          min={0}
                          value={presetDraft.convergeAt}
                          onChange={(event) =>
                            setPresetDraft({
                              ...presetDraft,
                              convergeAt: Math.max(0, Number(event.target.value) || 0),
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
                          value={presetDraft.charBudget}
                          onChange={(event) =>
                            setPresetDraft({
                              ...presetDraft,
                              charBudget: Math.min(
                                2_000_000,
                                Math.max(20_000, Number(event.target.value) || 240_000),
                              ),
                            })
                          }
                        />
                      </label>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-xs">
                        <span>
                          <T>Cross-Domain</T>
                        </span>
                        <Switch
                          checked={presetDraft.crossDomain}
                          onCheckedChange={(checked) =>
                            setPresetDraft({ ...presetDraft, crossDomain: checked })
                          }
                        />
                      </div>
                      <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-xs">
                        <span>
                          <T>Root Cause</T>
                        </span>
                        <Switch
                          checked={presetDraft.rootCause}
                          onCheckedChange={(checked) =>
                            setPresetDraft({ ...presetDraft, rootCause: checked })
                          }
                        />
                      </div>
                      <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-xs">
                        <span>
                          <T>Skip Design</T>
                        </span>
                        <Switch
                          checked={presetDraft.skipDesign}
                          onCheckedChange={(checked) =>
                            setPresetDraft({ ...presetDraft, skipDesign: checked })
                          }
                        />
                      </div>
                    </div>
                  </div>
                </ScrollArea>

                <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/40 px-5 py-3">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setPresetDraft(null)}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    data-prd-save-preset=""
                    disabled={busy}
                    onClick={() => void handleSavePreset()}
                  >
                    <T>Save Preset</T>
                  </Button>
                </div>
              </DialogPrimitive.Popup>
            </DialogPrimitive.Viewport>
          </DialogPrimitive.Portal>
        )}
      </DialogPrimitive.Root>

      <DialogPrimitive.Root
        open={exportJson !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setExportJson(null);
        }}
      >
        {exportJson !== null && (
          <DialogPrimitive.Portal>
            <DialogPrimitive.Backdrop className={cn(DIALOG_BACKDROP_CLASS, "z-[110]")} />
            <DialogPrimitive.Viewport className="fixed inset-0 z-[110] grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 [-webkit-app-region:no-drag]">
              <DialogPrimitive.Popup
                className={cn(
                  DIALOG_POPUP_CLASS,
                  "row-start-2 max-h-[85dvh] w-full max-w-xl text-popover-foreground",
                )}
                data-prd-export-modal=""
              >
                <div className="flex items-center justify-between border-b border-border px-5 py-4">
                  <DialogPrimitive.Title className="text-base font-semibold">
                    <T>Export Roles &amp; Presets JSON</T>
                  </DialogPrimitive.Title>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Close`}
                    onClick={() => setExportJson(null)}
                  >
                    <XIcon />
                  </Button>
                </div>
                <div className="p-5">
                  <Textarea
                    readOnly
                    size="sm"
                    rows={12}
                    value={exportJson}
                    data-prd-export-textarea=""
                  />
                </div>
                <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/40 px-5 py-3">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void navigator.clipboard?.writeText(exportJson)}
                  >
                    <Copy className="size-3.5" />
                    <T>Copy JSON</T>
                  </Button>
                  <Button type="button" size="sm" variant="default" onClick={handleDownloadExport}>
                    <Download className="size-3.5" />
                    <T>Download File</T>
                  </Button>
                </div>
              </DialogPrimitive.Popup>
            </DialogPrimitive.Viewport>
          </DialogPrimitive.Portal>
        )}
      </DialogPrimitive.Root>

      <DialogPrimitive.Root
        open={importOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setImportOpen(false);
        }}
      >
        {importOpen && (
          <DialogPrimitive.Portal>
            <DialogPrimitive.Backdrop className={cn(DIALOG_BACKDROP_CLASS, "z-[110]")} />
            <DialogPrimitive.Viewport className="fixed inset-0 z-[110] grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 [-webkit-app-region:no-drag]">
              <DialogPrimitive.Popup
                className={cn(
                  DIALOG_POPUP_CLASS,
                  "row-start-2 max-h-[85dvh] w-full max-w-xl text-popover-foreground",
                )}
                data-prd-import-modal=""
              >
                <div className="flex items-center justify-between border-b border-border px-5 py-4">
                  <DialogPrimitive.Title className="text-base font-semibold">
                    <T>Import Roles &amp; Presets JSON</T>
                  </DialogPrimitive.Title>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={gt`Close`}
                    onClick={() => setImportOpen(false)}
                  >
                    <XIcon />
                  </Button>
                </div>
                <div className="flex flex-col gap-3 p-5">
                  <Input
                    type="file"
                    accept="application/json,.json"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (!file) return;
                      void file.text().then((text) => {
                        setImportText(text);
                        setImportError(null);
                      });
                    }}
                  />
                  <Textarea
                    rows={10}
                    value={importText}
                    placeholder={gt`Paste exported Role Library JSON bundle here...`}
                    data-prd-import-textarea=""
                    onChange={(event) => {
                      setImportText(event.target.value);
                      setImportError(null);
                    }}
                  />
                  {importError && (
                    <div
                      role="alert"
                      data-prd-import-error=""
                      className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    >
                      {importError}
                    </div>
                  )}
                </div>
                <div className="flex items-center justify-end gap-2 border-t border-border bg-muted/40 px-5 py-3">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setImportOpen(false)}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    data-prd-import-submit=""
                    disabled={busy || importText.trim().length === 0}
                    onClick={() => void handleImportSubmit()}
                  >
                    <T>Validate &amp; Import</T>
                  </Button>
                </div>
              </DialogPrimitive.Popup>
            </DialogPrimitive.Viewport>
          </DialogPrimitive.Portal>
        )}
      </DialogPrimitive.Root>

      <AlertDialogPrimitive.Root
        open={conflict !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConflict(null);
        }}
      >
        {conflict && (
          <AlertDialogPrimitive.Portal>
            <AlertDialogPrimitive.Backdrop className={cn(DIALOG_BACKDROP_CLASS, "z-[120]")} />
            <AlertDialogPrimitive.Viewport className="fixed inset-0 z-[120] grid grid-rows-[1fr_auto_1fr] justify-items-center p-4 [-webkit-app-region:no-drag]">
              <AlertDialogPrimitive.Popup
                className={cn(
                  DIALOG_POPUP_CLASS,
                  "row-start-2 max-h-[85dvh] w-full max-w-lg p-6 text-popover-foreground",
                )}
                data-prd-cas-conflict-dialog=""
              >
                <div className="flex items-start gap-3">
                  <AlertTriangle className="mt-0.5 size-5 shrink-0 text-warning" />
                  <div className="min-w-0 flex-1">
                    <AlertDialogPrimitive.Title className="text-base font-semibold">
                      <T>Concurrent Update Conflict (expectedEtag)</T>
                    </AlertDialogPrimitive.Title>
                    <AlertDialogPrimitive.Description className="mt-1 text-xs text-muted-foreground">
                      {gt`Another session modified "${{ label: conflict.itemLabel }}" (${{ key: conflict.key }}). Refresh to inspect the latest remote version, or force overwrite using currentEtag.`}
                    </AlertDialogPrimitive.Description>
                  </div>
                </div>

                <div className="mt-4 flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-3 text-xs">
                  <div className="flex flex-wrap gap-2 font-mono text-2xs text-muted-foreground">
                    <span>{gt`Expected ETag: ${{ etag: conflict.expectedEtag ?? "null" }}`}</span>
                    <span>{gt`Current ETag: ${{ etag: conflict.currentEtag ?? "null" }}`}</span>
                  </div>
                  <div className="font-medium text-foreground">
                    <T>Latest remote value:</T>
                  </div>
                  <pre className="max-h-36 overflow-auto whitespace-pre-wrap rounded bg-background p-2 font-mono text-2xs text-muted-foreground">
                    {conflict.currentValue === null
                      ? gt`(Deleted remotely)`
                      : formatConflictValuePreview(conflict.currentValue)}
                  </pre>
                </div>

                <div className="mt-5 flex flex-wrap justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-prd-cas-refresh=""
                    disabled={busy}
                    onClick={handleConflictRefresh}
                  >
                    <RefreshCw className="size-3.5" />
                    <T>Refresh Remote Latest</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    data-prd-cas-overwrite=""
                    disabled={busy}
                    onClick={() => void handleConflictForceOverwrite()}
                  >
                    <T>Force Overwrite (Use currentEtag)</T>
                  </Button>
                </div>
              </AlertDialogPrimitive.Popup>
            </AlertDialogPrimitive.Viewport>
          </AlertDialogPrimitive.Portal>
        )}
      </AlertDialogPrimitive.Root>
    </div>
  );
}
