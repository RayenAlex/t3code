import { sortModelPartnerPresetsByMru } from "@t3tools/client-runtime/state/models";
import { resolveDefaultModelPartnerId } from "@t3tools/shared/projectSettings";
import { ModelPartnerPresetId, type ModelPartnerPreset } from "@t3tools/contracts/modelPartner";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { HandshakeIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { randomUUID } from "../../lib/utils";
import { requestConfirmDialog } from "../../confirmDialog";
import { ModelPartnerPresetEditor } from "../chat/ModelPartnerPresetEditor";
import {
  describeModelPartner,
  type ModelPartnerCatalog,
  type ModelPartnerPresetDraft,
  modelPartnerAvailability,
} from "../chat/modelPartner.logic";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";

type ModelPartnersPatch = Pick<ServerSettingsPatch, "modelPartners" | "defaultModelPartnerId">;

/**
 * The environment's saved partners. `editable` is off outside one environment's own settings,
 * where a write would replace several environments' lists with one.
 */
export function ModelPartnerPresetsList(input: {
  readonly settings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId | null;
  /** Whose favorites the preset editor's model picker stars. */
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly editable: boolean;
  /** Why the list cannot be changed here. */
  readonly readOnlyReason: ReactNode;
  readonly onUpdate: (patch: ModelPartnersPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(input.settings.modelPartners.length > 0);
  // `null` adds a preset. A changed preset remounts the form through its key.
  const [editing, setEditing] = useState<{
    readonly key: string;
    readonly preset: ModelPartnerPreset | null;
  } | null>(null);
  const entries = providerInstanceEntriesFor(input.providers, input.settings, input.projectId);
  const catalog: ModelPartnerCatalog = {
    instanceEntries: entries,
    modelOptionsByInstance: getCustomModelOptionsByInstance(input.settings, input.providers),
  };
  const defaultPresetId = resolveDefaultModelPartnerId(input.settings, input.projectId);
  const presets = sortModelPartnerPresetsByMru(input.settings.modelPartners, defaultPresetId);

  const save = (draft: ModelPartnerPresetDraft) => {
    const previous = editing?.preset ?? null;
    const saved: ModelPartnerPreset = {
      ...draft,
      id: previous?.id ?? ModelPartnerPresetId.make(`partner-${randomUUID()}`),
      ...(previous?.lastUsedAt === undefined ? {} : { lastUsedAt: previous.lastUsedAt }),
    };
    input.onUpdate({
      modelPartners:
        previous === null
          ? [...input.settings.modelPartners, saved]
          : input.settings.modelPartners.map((preset) => (preset.id === saved.id ? saved : preset)),
    });
    setEditing(null);
    return Promise.resolve();
  };
  const remove = async (preset: ModelPartnerPreset) => {
    const confirmed = await requestConfirmDialog(
      gt`Remove model partner ${{ name: preset.name }}? Threads already running it keep it.`,
      { variant: "destructive" },
    );
    if (confirmed !== true) return;
    input.onUpdate({
      modelPartners: input.settings.modelPartners.filter((candidate) => candidate.id !== preset.id),
      // A default that named it would read as solo; say so instead of leaving a dangling id.
      ...(input.settings.defaultModelPartnerId === preset.id
        ? { defaultModelPartnerId: null }
        : {}),
    });
  };

  return (
    <div className="pb-2" data-model-partner-presets="true">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">
            <CollapsibleTrigger
              render={<CollapsibleSectionHeader expanded={open} tone="emphasized" />}
            >
              <T context="list of saved model partners">Model partners</T> ({presets.length})
            </CollapsibleTrigger>
          </div>
          {input.editable ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                setOpen(true);
                setEditing({ key: "new", preset: null });
              }}
            >
              <PlusIcon />
              <T>New partner</T>
            </Button>
          ) : null}
        </div>
        <CollapsiblePanel>
          {editing !== null ? (
            <div className="max-w-lg px-2 py-2">
              <div className="rounded-lg border border-border/70 bg-card/40 p-3.5">
                <ModelPartnerPresetEditor
                  key={editing.key}
                  catalog={catalog}
                  leadSelection={null}
                  initial={editing.preset}
                  environmentId={input.environmentId}
                  onCancel={() => setEditing(null)}
                  onSave={save}
                />
              </div>
            </div>
          ) : presets.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">
              {input.editable ? (
                <T>No model partners yet. Create one to pair an implementer with a reviewer.</T>
              ) : (
                <T>No model partners on this environment.</T>
              )}
            </p>
          ) : (
            <div className="grid gap-1 px-1">
              {presets.map((preset) => {
                const description = describeModelPartner(preset, catalog, m);
                const availability = modelPartnerAvailability({
                  partner: preset,
                  settings: input.settings,
                  projectId: input.projectId,
                  catalog,
                  leadSelection: null,
                });
                return (
                  <div
                    key={preset.id}
                    className="flex items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-accent/40"
                  >
                    <HandshakeIcon
                      aria-hidden="true"
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-sm font-medium">
                        <span className="truncate" dir="auto">
                          {preset.name}
                        </span>
                        {preset.id === defaultPresetId ? (
                          <Badge variant="secondary" size="sm">
                            <T context="the partner new threads start with">Default</T>
                          </Badge>
                        ) : null}
                        {availability.status === "unavailable" ? (
                          <Badge variant="warning" size="sm">
                            <T>Unavailable</T>
                          </Badge>
                        ) : null}
                      </div>
                      <div className="truncate text-xs text-muted-foreground">
                        {description.summary} · {description.detail}
                      </div>
                    </div>
                    {input.editable ? (
                      <div className="flex shrink-0 gap-0.5">
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={gt`Edit ${{ name: preset.name }}`}
                          onClick={() => setEditing({ key: preset.id, preset })}
                        >
                          <PencilIcon />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost-destructive"
                          aria-label={gt`Remove ${{ name: preset.name }}`}
                          onClick={() => void remove(preset)}
                        >
                          <Trash2Icon />
                        </Button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
          {!input.editable && input.readOnlyReason ? (
            <p className="px-2 pt-1 pb-1 text-xs text-muted-foreground">{input.readOnlyReason}</p>
          ) : null}
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
