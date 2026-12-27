import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type ModelPartnerPreset,
  ModelPartnerPresetId,
  type ThreadModelPartnerBinding,
} from "@t3tools/contracts/modelPartner";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { mSource, useMessages } from "gt-react";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type ReactNode, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import {
  bindPartnerTriggerSlot,
  createPartnerTriggerHost,
  PARTNER_GUTTER_GAP,
  PARTNER_GUTTER_WIDTH,
  useComposerPartnerPlacement,
} from "../../fork/chat/useComposerPartnerPlacement";
import { focusUnfoldsCollapsedComposer } from "./composerEventScope";
import { ChatComposerFooterActions } from "../../fork/chat/ChatComposerForkControls";

// The row actions are placed by CSS, so a clipping check needs the app's styles.
import "~/index.css";

import { EllipsisIcon, MicIcon, ArrowUpIcon } from "lucide-react";
import { render, type Screen } from "../../../test/render";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { ComposerControl } from "./ComposerControl";
import { ComposerModelPartnerControl } from "./ComposerModelPartnerControl";
import { ModelPartnerPresetEditor } from "./ModelPartnerPresetEditor";
import { composerModelPartnerBannerItems } from "./composerModelPartnerBanner";
import { type ModelPartnerCatalog } from "./modelPartner.logic";
import { deleteModelPartnerPreset, saveModelPartnerPreset } from "./modelPartnerActions";
import { describePartnerDisplay, TurnModelPartnerStrip } from "./TurnModelPartnerStrip";
import type { TurnPartnerPresentation } from "./turnModelPartner.logic";
import { ComposerPartnerPet } from "./ComposerPartnerPet";
import { RunId } from "@t3tools/contracts/baseSchemas";
import type { ComposerModelPartner } from "./useComposerModelPartner";

const reviewer = {
  kind: "model",
  selection: { instanceId: "claudeAgent" as never, model: "claude-opus-4-6" },
} as const;
const preset: ModelPartnerPreset = {
  id: ModelPartnerPresetId.make("night-shift"),
  name: "Night Shift",
  implementer: { kind: "lead" },
  reviewer,
  reviewTrigger: "on-code-change",
  maxFixRounds: 1,
};
const idle: ModelPartnerPreset = {
  id: ModelPartnerPresetId.make("idle"),
  name: "Idle",
  implementer: { kind: "lead" },
  reviewer: null,
  reviewTrigger: "manual",
  maxFixRounds: 0,
};
const binding: ThreadModelPartnerBinding = {
  presetId: preset.id,
  name: preset.name,
  implementer: preset.implementer,
  reviewer: preset.reviewer,
  reviewTrigger: preset.reviewTrigger,
  maxFixRounds: preset.maxFixRounds,
};
const ready = {
  status: "ready",
  missingRoles: [],
  unverifiedRoles: [],
  sameModelWarning: false,
} as const;
const off = {
  status: "unavailable",
  missingRoles: [{ role: "reviewer", selection: reviewer.selection }],
  unverifiedRoles: [],
  sameModelWarning: false,
} as const;
const catalog: ModelPartnerCatalog = { instanceEntries: [], modelOptionsByInstance: new Map() };

function makePartner(overrides: Partial<ComposerModelPartner> = {}): ComposerModelPartner {
  return {
    enabled: true,
    activePartner: null,
    draftFollowsDefault: true,
    availability: ready,
    // As the picker reads it: a role on a provider nothing provides is off.
    availabilityOf: vi.fn(
      (partner: Pick<ThreadModelPartnerBinding, "planner" | "implementer" | "reviewer"> | null) =>
        partner?.reviewer == null ? ready : off,
    ),
    presets: [preset, idle],
    defaultPresetId: preset.id,
    sendPartner: undefined,
    activeSummary: null,
    unavailableModels: null,
    selectPartner: vi.fn(),
    selectPreset: vi.fn(),
    followDefault: vi.fn(),
    ...overrides,
  };
}

function Harness(props: {
  readonly partner: ComposerModelPartner;
  readonly catalog?: ModelPartnerCatalog;
  readonly canEditPresets?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const m = useMessages();
  const display = describePartnerDisplay(null, props.partner, m);
  return (
    <SlotHarness>
      {(host) => (
        <ComposerModelPartnerControl
          environmentId={"environment:test" as never}
          size="sm"
          disabled={false}
          open={open}
          onOpenChange={setOpen}
          partner={props.partner}
          catalog={props.catalog ?? catalog}
          leadSelection={null}
          canEditPresets={props.canEditPresets ?? true}
          display={display}
          placement="footer"
          triggerHost={host}
          stackAnchor={null}
        />
      )}
    </SlotHarness>
  );
}

const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");
const environmentId = EnvironmentId.make("environment:test");

function makeReasoningCatalog(): ModelPartnerCatalog {
  const providers: ReadonlyArray<ServerProvider> = [
    {
      instanceId: codexId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                type: "select",
                label: "Effort",
                role: "reasoning",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
      ],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: claudeId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        {
          slug: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                type: "select",
                label: "Effort",
                role: "reasoning",
                options: [
                  { id: "medium", label: "Medium", isDefault: true },
                  { id: "high", label: "High" },
                ],
              },
            ],
          },
        },
      ],
      slashCommands: [],
      skills: [],
    },
  ];
  return {
    instanceEntries: deriveProviderInstanceEntries(providers),
    modelOptionsByInstance: new Map(
      providers.map((entry) => [
        entry.instanceId,
        entry.models.map((model) => ({ slug: model.slug, name: model.name })),
      ]),
    ),
  };
}

/** The picker opens above its trigger, as it does over the composer, so the trigger starts low. */
function renderPicker(partner: ComposerModelPartner) {
  const container = document.createElement("div");
  container.style.paddingTop = "60vh";
  return render(<Harness partner={partner} />, { container });
}

/** The control alone: its trigger goes into a span of its own, as a row of controls would hold it. */
function SlotHarness(props: { readonly children: (host: HTMLElement) => ReactNode }) {
  const [host] = useState(createPartnerTriggerHost);
  return (
    <>
      <span ref={bindPartnerTriggerSlot(host, true)} />
      {props.children(host)}
    </>
  );
}

function SettingsHarness(props: {
  readonly settings: Atom.Atom<ServerSettings | null>;
  readonly catalog?: ModelPartnerCatalog;
}) {
  const [open, setOpen] = useState(false);
  const m = useMessages();
  const settings = useAtomValue(props.settings);
  const partner = makePartner({
    presets: settings?.modelPartners ?? [],
    defaultPresetId: settings?.defaultModelPartnerId ?? null,
  });
  return (
    <SlotHarness>
      {(host) => (
        <ComposerModelPartnerControl
          environmentId={environmentId}
          size="sm"
          disabled={false}
          open={open}
          onOpenChange={setOpen}
          partner={partner}
          catalog={props.catalog ?? catalog}
          leadSelection={null}
          canEditPresets
          display={describePartnerDisplay(null, partner, m)}
          placement="footer"
          triggerHost={host}
          stackAnchor={null}
        />
      )}
    </SlotHarness>
  );
}

/** Stays pending until `open` is called. */
function latch() {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** For each recorded write in order, the presets it would leave. */
const writtenPresetIds = (writes: ReadonlyArray<{ readonly patch: ServerSettingsPatch }>) =>
  writes.map((write) => write.patch.modelPartners?.map((candidate) => candidate.id));

/**
 * An environment that holds `presets` and answers settings writes in memory. Only its boundary is
 * faked: what it holds, and how it answers a write. Every write it is asked for is recorded.
 */
async function settingsFixture(
  presets: ReadonlyArray<ModelPartnerPreset>,
  options: {
    readonly favorites?: ReadonlyArray<{
      readonly provider: ProviderInstanceId;
      readonly model: string;
    }>;
  } = {},
) {
  const stack = new AsyncDisposableStack();
  const registry = stack.adopt(AtomRegistry.make(), (registry) => registry.dispose());
  const initial: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    modelPartners: presets,
    defaultModelPartnerId: presets[0]?.id ?? null,
    favorites: options.favorites ?? [],
  };
  const settings = Atom.make<ServerSettings | null>(initial);
  // What the server holds. While a mirror is held it is ahead of what the client has loaded.
  let served = initial;
  const writes: Array<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }> = [];
  const answer = { refuse: false };
  const held = {
    reply: undefined as Promise<void> | undefined,
    mirror: undefined as Promise<void> | undefined,
  };
  const heldSpy = vi.spyOn(serverEnvironment, "settingsValueAtom").mockReturnValue(settings);
  stack.defer(() => heldSpy.mockRestore());
  const run = vi
    .spyOn(serverEnvironment.updateSettings, "run")
    .mockImplementation((writer, input) =>
      Effect.gen(function* () {
        writes.push({ environmentId: input.environmentId, patch: input.input.patch });
        const reply = held.reply;
        if (reply !== undefined) yield* Effect.promise(() => reply);
        if (answer.refuse) {
          answer.refuse = false;
          throw new Error("Environment offline");
        }
        const next = applyServerSettingsPatch(served, input.input.patch);
        served = next;
        // The server answers with its settings, then pushes them to subscribers from another fiber,
        // so the reply can be read while the loaded settings still show the earlier ones.
        const mirror = held.mirror;
        if (mirror === undefined) writer.set(settings, next);
        else void mirror.then(() => writer.set(settings, next));
        return next;
      }),
    );
  stack.defer(() => run.mockRestore());
  let screen: Screen | undefined;
  const mount = async (ui: ReactNode) => {
    const tree = <RegistryContext.Provider value={registry}>{ui}</RegistryContext.Provider>;
    if (screen) await screen.rerender(tree);
    else {
      // The picker opens above its trigger, as it does over the composer, so the trigger starts low.
      const container = document.createElement("div");
      container.style.paddingTop = "60vh";
      screen = stack.use(await render(tree, { container }));
    }
  };
  return {
    registry,
    writes,
    answer,
    mountPicker: () => mount(<SettingsHarness settings={settings} />),
    mount,
    /** Until the returned function is called, a write is recorded but not answered. */
    holdReplies: () => {
      const gate = latch();
      held.reply = gate.promise;
      return () => {
        held.reply = undefined;
        gate.open();
      };
    },
    /** Until the returned function is called, the loaded settings do not show a write that was answered. */
    holdMirror: () => {
      const gate = latch();
      held.mirror = gate.promise;
      return () => {
        held.mirror = undefined;
        gate.open();
      };
    },
    /** Simulates another client pushing a settings update directly to this registry. */
    pushExternal: (patch: ServerSettingsPatch) => {
      const next = applyServerSettingsPatch(served, patch);
      served = next;
      registry.set(settings, next);
    },
    get settings(): ServerSettings {
      return registry.get(serverEnvironment.settingsValueAtom(environmentId))!;
    },
    get screen() {
      return screen!;
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it("picks a saved partner from the trigger, and the picker closes on the pick", async () => {
  const partner = makePartner();
  await using screen = await renderPicker(partner);
  await screen.getByRole("button", { name: "Model partner: Partner" }).click();
  // A row is named for screen readers with the separators its layout draws.
  await expect
    .element(page.getByRole("radio", { name: "Idle · Lead · No review step" }))
    .toBeInTheDocument();
  await expect
    .element(
      page.getByRole("radio", {
        name: "Night Shift · Default · Unavailable · Lead → Claude Opus 4.6 · Reviews when code changed · 1 fix round",
      }),
    )
    .toBeInTheDocument();
  await page.getByRole("radio", { name: /^Night Shift/ }).click();
  expect(partner.selectPreset).toHaveBeenCalledWith(preset);
  await expect
    .element(page.getByRole("radiogroup", { name: "Model partner" }))
    .not.toBeInTheDocument();
});

it("switches to solo from the picker", async () => {
  const partner = makePartner();
  await using screen = await renderPicker(partner);
  await screen.getByRole("button", { name: "Model partner: Partner" }).click();
  await page.getByRole("radio", { name: /^Solo/ }).click();
  expect(partner.selectPartner).toHaveBeenCalledWith(null);
});

it("clears the active partner to solo from the × on its chip", async () => {
  const partner = makePartner({ activePartner: binding, activeSummary: "Lead → Opus" });
  await using screen = await render(
    <ComposerBannerStack items={composerModelPartnerBannerItems(partner, mSource)} />,
  );
  await expect.element(screen.getByText("Partner: Lead → Opus")).toBeInTheDocument();
  await screen.getByRole("button", { name: "Switch to solo" }).click();
  expect(partner.selectPartner).toHaveBeenCalledWith(null);
});

it("warns without blocking when a partner role is unavailable, and offers a one-click switch to solo", async () => {
  const partner = makePartner({
    activePartner: binding,
    availability: off,
    activeSummary: "Lead → Opus",
    unavailableModels: "reviewer (claude-opus-4-6)",
  });
  const items = composerModelPartnerBannerItems(partner, mSource);
  expect(items.map((item) => [item.id, item.variant])).toEqual([
    ["model-partner-unavailable", "warning"],
  ]);
  await using screen = await render(<ComposerBannerStack items={items} />);
  await expect
    .element(
      screen.getByText(
        /Night Shift is missing reviewer \(claude-opus-4-6\)\. You can still chat with the lead model\./,
      ),
    )
    .toBeInTheDocument();
  await screen.getByRole("button", { name: "Switch to solo" }).click();
  expect(partner.selectPartner).toHaveBeenCalledWith(null);
});

it("shows a thread kept on an edited preset as the partner in use, and does not tick the edited preset", async () => {
  // The thread bound Night Shift before its reviewer was added.
  const beforeTheEdit: ThreadModelPartnerBinding = { ...binding, reviewer: null };
  const partner = makePartner({ activePartner: beforeTheEdit });
  await using screen = await renderPicker(partner);
  await screen.getByRole("button", { name: "Model partner: Lead" }).click();
  const inUse = page.getByRole("radio", { name: "Night Shift · Lead · No review step" });
  await expect.element(inUse).toHaveAttribute("aria-checked", "true");
  // The saved Night Shift now reviews, which is not what this thread runs.
  const edited = page.getByRole("radio", { name: /^Night Shift · Default · Unavailable/ });
  await expect.element(edited).toHaveAttribute("aria-checked", "false");
});

it("configures planner, implementer with policy, reviewer, and reasoning efforts in the v2 editor", async () => {
  const reasoningCatalog = makeReasoningCatalog();
  const onSave = vi.fn().mockResolvedValue(undefined);
  const initial: ModelPartnerPreset = {
    id: ModelPartnerPresetId.make("v2-team"),
    name: "V2 Team",
    planner: {
      kind: "model",
      selection: {
        instanceId: claudeId,
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      },
    },
    implementer: {
      kind: "model",
      selection: {
        instanceId: codexId,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
    },
    implementationPolicy: "smart",
    reviewer: {
      kind: "model",
      selection: {
        instanceId: claudeId,
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      },
    },
    reviewTrigger: "on-code-change",
    maxFixRounds: 1,
  };
  await using screen = await render(
    <ModelPartnerPresetEditor
      catalog={reasoningCatalog}
      leadSelection={null}
      initial={initial}
      onCancel={vi.fn()}
      onSave={onSave}
    />,
  );
  await expect.element(screen.getByText("Lead: Current session model")).toBeInTheDocument();
  // Sharing a model between planner and reviewer does not trigger the same-model warning.
  await expect
    .element(screen.getByText(/Implementer and reviewer share a model/))
    .not.toBeInTheDocument();

  // Change implementer reasoning effort from Medium to High and policy from Smart to On request.
  await screen.getByRole("combobox", { name: "Implementer: Effort" }).click();
  await page.getByRole("option", { name: "High" }).click();
  await screen.getByRole("button", { name: "On request" }).click();
  await screen.getByRole("button", { name: "Save" }).click();

  expect(onSave).toHaveBeenCalledWith(
    expect.objectContaining({
      name: "V2 Team",
      planner: initial.planner,
      implementer: {
        kind: "model",
        selection: {
          instanceId: codexId,
          model: "gpt-5.4",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      },
      implementationPolicy: "manual",
      reviewer: initial.reviewer,
    }),
  );
});

it("fits the full 3-role v2 preset editor in the centered dialog within viewport bounds with pinned header and footer in Chinese", async () => {
  const reasoningCatalog = makeReasoningCatalog();
  const fullPreset: ModelPartnerPreset = {
    id: ModelPartnerPresetId.make("full-team"),
    name: "Full Team",
    planner: {
      kind: "model",
      selection: {
        instanceId: claudeId,
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      },
    },
    implementer: {
      kind: "model",
      selection: {
        instanceId: codexId,
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
    },
    implementationPolicy: "smart",
    reviewer: {
      kind: "model",
      selection: {
        instanceId: claudeId,
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "high" }],
      },
    },
    reviewTrigger: "on-code-change",
    maxFixRounds: 2,
  };
  const partner = makePartner({ presets: [fullPreset], defaultPresetId: fullPreset.id });
  const originalViewport = { width: window.innerWidth, height: window.innerHeight };
  await using _restoreViewport = {
    [Symbol.asyncDispose]: () => page.viewport(originalViewport.width, originalViewport.height),
  };
  await page.viewport(1280, 620);
  const container = document.createElement("div");
  container.style.paddingTop = "70vh";
  await using screen = await render(<Harness partner={partner} catalog={reasoningCatalog} />, {
    container,
    locale: "zh",
  });
  await screen.getByRole("button", { name: /模型搭档/ }).click();
  await page.getByRole("button", { name: /编辑 Full Team/ }).click();

  const dialog = document.querySelector<HTMLElement>("[data-model-partner-editor-dialog='true']");
  const header = dialog?.querySelector<HTMLElement>("[data-slot='dialog-header']") ?? null;
  const footer = dialog?.querySelector<HTMLElement>("[data-slot='dialog-footer']") ?? null;
  const viewport = dialog?.querySelector<HTMLElement>("[data-slot='scroll-area-viewport']") ?? null;
  const editor = dialog?.querySelector<HTMLElement>("[data-model-partner-editor='true']") ?? null;
  const saveButton = page.getByRole("button", { name: "保存" });
  const cancelButton = page.getByRole("button", { name: "取消" });

  await expect.element(saveButton).toBeInTheDocument();
  await expect.element(cancelButton).toBeInTheDocument();
  expect(dialog).not.toBeNull();
  expect(header).not.toBeNull();
  expect(footer).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(editor).not.toBeNull();
  expect(dialog!.querySelector("[data-model-partner-role='planner']")).not.toBeNull();
  expect(dialog!.querySelector("[data-model-partner-role='implementer']")).not.toBeNull();
  expect(dialog!.querySelector("[data-model-partner-role='reviewer']")).not.toBeNull();

  // Expand advanced policy so the body genuinely overflows on a short desktop window.
  await page.getByRole("button", { name: "高级策略" }).click();
  await expect.poll(() => viewport!.scrollHeight > viewport!.clientHeight).toBe(true);

  await expect
    .poll(() => {
      const rect = dialog!.getBoundingClientRect();
      return rect.top >= 16 && rect.bottom <= window.innerHeight - 16;
    })
    .toBe(true);

  const dialogRect = dialog!.getBoundingClientRect();
  const headerRectBefore = header!.getBoundingClientRect();
  const footerRectBefore = footer!.getBoundingClientRect();
  const editorRect = editor!.getBoundingClientRect();
  const saveRect = (await saveButton.element()).getBoundingClientRect();
  expect(editorRect.right).toBeLessThanOrEqual(dialogRect.right + 1);
  expect(saveRect.right).toBeLessThanOrEqual(dialogRect.right + 1);
  expect(saveRect.width).toBeGreaterThan(20);
  expect(headerRectBefore.top).toBeGreaterThanOrEqual(dialogRect.top - 1);
  expect(footerRectBefore.bottom).toBeLessThanOrEqual(dialogRect.bottom + 1);

  viewport!.scrollTop = viewport!.scrollHeight;
  expect(viewport!.scrollTop).toBeGreaterThan(0);
  expect(Math.abs(header!.getBoundingClientRect().top - headerRectBefore.top)).toBeLessThan(1);
  expect(Math.abs(footer!.getBoundingClientRect().bottom - footerRectBefore.bottom)).toBeLessThan(
    1,
  );
});

it("isolates remote same-name models from local reasoning capabilities and clears environmentId when switching to local", async () => {
  const localProvider: ServerProvider = {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [
      {
        slug: "gpt-5.4",
        name: "Local Codex 5.4",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "reasoningEffort",
              type: "select",
              label: "Effort",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "xhigh", label: "Local Ultra" },
              ],
            },
          ],
        },
      },
    ],
    slashCommands: [],
    skills: [],
  };
  const reasoningCatalog: ModelPartnerCatalog = {
    instanceEntries: deriveProviderInstanceEntries([localProvider]),
    modelOptionsByInstance: new Map([
      [
        localProvider.instanceId,
        localProvider.models.map((model) => ({ slug: model.slug, name: model.name })),
      ],
    ]),
  };
  const remoteEnv = EnvironmentId.make("env-remote");
  const remoteImplementer = {
    kind: "model" as const,
    environmentId: remoteEnv,
    selection: {
      instanceId: codexId,
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    },
  };
  const remotePreset: ModelPartnerPreset = {
    id: ModelPartnerPresetId.make("remote-same-name"),
    name: "Remote Codex",
    implementer: remoteImplementer,
    implementationPolicy: "smart",
    reviewer: null,
    reviewTrigger: "on-code-change",
    maxFixRounds: 0,
  };

  // Saving untouched preserves the remote target and its options without showing a local effort dropdown
  // or adopting local catalog display/effort labels for the same slug.
  const onSavePreserved = vi.fn().mockResolvedValue(undefined);
  await using preservedScreen = await render(
    <ModelPartnerPresetEditor
      catalog={reasoningCatalog}
      leadSelection={null}
      initial={remotePreset}
      onCancel={vi.fn()}
      onSave={onSavePreserved}
    />,
  );
  await expect
    .element(preservedScreen.getByRole("combobox", { name: "Implementer: Effort" }))
    .not.toBeInTheDocument();
  await expect
    .element(preservedScreen.getByRole("combobox", { name: "Implementer" }))
    .toHaveTextContent("GPT-5.4 (Extra High)");
  await expect
    .element(preservedScreen.getByRole("combobox", { name: "Implementer" }))
    .not.toHaveTextContent("Local Ultra");
  await preservedScreen.getByRole("button", { name: "Save" }).click();
  expect(onSavePreserved).toHaveBeenCalledWith(
    expect.objectContaining({
      implementer: remoteImplementer,
    }),
  );

  // The picker keeps the other environment's model as its own quick pick, named as that
  // environment runs it and marked with where it comes from, never by a local label.
  const onSaveLocal = vi.fn().mockResolvedValue(undefined);
  await using switchedScreen = await render(
    <ModelPartnerPresetEditor
      catalog={reasoningCatalog}
      leadSelection={null}
      initial={remotePreset}
      onCancel={vi.fn()}
      onSave={onSaveLocal}
    />,
  );
  await switchedScreen.getByRole("combobox", { name: "Implementer" }).click();
  // A quick pick is a toggle button; only the model list below has options.
  const remoteOption = page.getByRole("button", {
    name: "GPT-5.4 (Extra High), Environment: env-remote",
    exact: true,
  });
  await expect.element(remoteOption).toHaveAttribute("aria-pressed", "true");

  // Switching to the same-name local model strips environmentId and exposes the local effort picker.
  await page
    .getByRole("listbox", { name: "Models" })
    .getByRole("option", { name: /^Local Codex 5.4/ })
    .click();
  await expect
    .element(switchedScreen.getByRole("combobox", { name: "Implementer: Effort" }))
    .toBeInTheDocument();
  await switchedScreen.getByRole("button", { name: "Save" }).click();
  expect(onSaveLocal).toHaveBeenCalledWith(
    expect.objectContaining({
      implementer: {
        kind: "model",
        selection: {
          instanceId: codexId,
          model: "gpt-5.4",
        },
      },
    }),
  );

  // Going back to the other environment's model restores its id and options in one pick. This
  // needs a fresh form: once this harness saves, the form waits for its host to close it.
  await expect
    .element(page.getByRole("combobox", { name: "Search models..." }))
    .not.toBeInTheDocument();
  const onSaveRestored = vi.fn().mockResolvedValue(undefined);
  await using restoredScreen = await render(
    <ModelPartnerPresetEditor
      catalog={reasoningCatalog}
      leadSelection={null}
      initial={remotePreset}
      onCancel={vi.fn()}
      onSave={onSaveRestored}
    />,
  );
  await restoredScreen.getByRole("combobox", { name: "Implementer" }).click();
  await page
    .getByRole("listbox", { name: "Models" })
    .getByRole("option", { name: /^Local Codex 5.4/ })
    .click();
  await expect
    .element(restoredScreen.getByRole("combobox", { name: "Implementer: Effort" }))
    .toBeInTheDocument();
  await restoredScreen.getByRole("combobox", { name: "Implementer" }).click();
  await page
    .getByRole("button", { name: "GPT-5.4 (Extra High), Environment: env-remote", exact: true })
    .click();
  await expect
    .element(restoredScreen.getByRole("combobox", { name: "Implementer: Effort" }))
    .not.toBeInTheDocument();
  await expect
    .element(restoredScreen.getByRole("combobox", { name: "Implementer" }))
    .toHaveTextContent("GPT-5.4 (Extra High)");
  await restoredScreen.getByRole("button", { name: "Save" }).click();
  expect(onSaveRestored).toHaveBeenCalledWith(
    expect.objectContaining({ implementer: remoteImplementer }),
  );
});

it("keeps a long preset's Edit and Delete inside the popup, and Edit opens the editor", async () => {
  const longName = "Neon · GLM-5.4 (high) → 6.3 Astra · Remote magpie › ChatGPT";
  const longPreset: ModelPartnerPreset = {
    ...idle,
    id: ModelPartnerPresetId.make("neon"),
    name: longName,
  };
  const partner = makePartner({ presets: [longPreset], defaultPresetId: longPreset.id });
  await using screen = await renderPicker(partner);
  await screen.getByRole("button", { name: "Model partner: Partner" }).click();
  const popup = document.querySelector<HTMLElement>("[data-slot='popover-popup']");
  expect(popup).not.toBeNull();
  const popupRect = popup!.getBoundingClientRect();
  for (const name of [`Edit ${longName}`, `Delete ${longName}`]) {
    const button = page.getByRole("button", { name });
    await expect.element(button).toBeInTheDocument();
    const rect = (await button.element()).getBoundingClientRect();
    expect(rect.right).toBeLessThanOrEqual(popupRect.right + 1);
    expect(rect.width).toBeGreaterThan(12);
  }
  await page.getByRole("button", { name: `Edit ${longName}` }).click();
  await expect.element(page.getByText("Edit model partner")).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Save" })).toBeInTheDocument();
});

it("asks before removing a preset: Cancel keeps it, Remove deletes it with the default that named it", async () => {
  await using fixture = await settingsFixture([preset, idle]);
  await fixture.mountPicker();
  await fixture.screen.getByRole("button", { name: "Model partner: Partner" }).click();
  const nightShift = page.getByRole("radio", { name: /^Night Shift/ });

  await page.getByRole("button", { name: "Delete Night Shift" }).click();
  await expect.element(page.getByText('Remove "Night Shift"?')).toBeInTheDocument();
  // Its row steps aside for the question, so the preset cannot be picked while it is asked.
  await expect.element(nightShift).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(nightShift).toBeInTheDocument();
  expect(fixture.writes).toEqual([]);
  // The question took the row's Delete button away, so cancelling brings focus back to it.
  await expect
    .poll(() => document.activeElement?.getAttribute("data-partner-delete-id"))
    .toBe(preset.id);

  await page.getByRole("button", { name: "Delete Night Shift" }).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect
    .poll(() => fixture.writes)
    .toEqual([{ environmentId, patch: { modelPartners: [idle], defaultModelPartnerId: null } }]);
  // The picker stays open on what is left.
  await expect.element(page.getByText('Remove "Night Shift"?')).not.toBeInTheDocument();
  await expect.element(nightShift).not.toBeInTheDocument();
  await expect.element(page.getByRole("radio", { name: /^Idle/ })).toBeInTheDocument();
  // The question that held focus went with the row, so the list takes the focus back.
  await expect.poll(() => document.activeElement?.hasAttribute("data-partner-row")).toBe(true);
});

it("removes the preset from inside its editor dialog and closes cleanly", async () => {
  await using fixture = await settingsFixture([preset, idle]);
  await fixture.mountPicker();
  await fixture.screen.getByRole("button", { name: "Model partner: Partner" }).click();
  await page.getByRole("button", { name: "Edit Night Shift" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  // While the question is asked, saving and leaving wait for its answer.
  await expect.element(page.getByRole("button", { name: "Save" })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Confirm delete" }).click();
  await expect.poll(() => fixture.writes.length).toBe(1);
  await expect
    .poll(() => document.querySelector("[data-model-partner-editor-dialog='true']"))
    .toBeNull();
  await expect
    .poll(() => document.activeElement?.getAttribute("data-chat-composer-model-partner"))
    .toBe("true");
  await fixture.screen.getByRole("button", { name: "Model partner: Partner" }).click();
  await expect.element(page.getByRole("radio", { name: /^Night Shift/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole("radio", { name: /^Idle/ })).toBeInTheDocument();
});

it("keeps the editor dialog open while its removal is out, then closes and restores focus", async () => {
  await using fixture = await settingsFixture([preset, idle]);
  const answer = fixture.holdReplies();
  await fixture.mountPicker();
  await fixture.screen.getByRole("button", { name: "Model partner: Partner" }).click();
  await page.getByRole("button", { name: "Edit Night Shift" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Confirm delete" }).click();
  await expect.poll(() => fixture.writes.length).toBe(1);
  await expect.element(page.getByText("Edit model partner")).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Confirm delete" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();

  answer();
  await expect
    .poll(() => document.querySelector("[data-model-partner-editor-dialog='true']"))
    .toBeNull();
  await expect
    .poll(() => document.activeElement?.getAttribute("data-chat-composer-model-partner"))
    .toBe("true");
});

it("lets a removal answered after its editor closed leave the editor opened since alone", async () => {
  await using fixture = await settingsFixture([preset, idle]);
  const answer = fixture.holdReplies();
  await fixture.mountPicker();
  await fixture.screen.getByRole("button", { name: "Model partner: Partner" }).click();
  await page.getByRole("button", { name: "Edit Night Shift" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Confirm delete" }).click();
  await expect.poll(() => fixture.writes.length).toBe(1);
  // Closing the dialog early must not let the first removal close a later editor.
  await userEvent.keyboard("{Escape}");
  await expect
    .poll(() => document.querySelector("[data-model-partner-editor-dialog='true']"), {
      timeout: 5000,
    })
    .toBeNull();
  await fixture.screen.getByRole("button", { name: "Model partner: Partner" }).click();
  await page.getByRole("button", { name: "Edit Idle" }).click();
  await expect.element(page.getByRole("button", { name: "Save" })).toBeInTheDocument();

  answer();
  await expect
    .poll(() => fixture.settings.modelPartners.map((candidate) => candidate.id))
    .toEqual([idle.id]);
  // Typed after the removal was answered: had its settling closed this editor, the field is gone.
  await page.getByRole("textbox", { name: "Name" }).fill("Idle Two");
  await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveValue("Idle Two");
  await expect.element(page.getByRole("button", { name: "Delete", exact: true })).toBeEnabled();
});

it("keeps New, Edit and Delete waiting while a removal is out", async () => {
  await using fixture = await settingsFixture([preset, idle]);
  const answer = fixture.holdReplies();
  await fixture.mountPicker();
  await fixture.screen.getByRole("button", { name: "Model partner: Partner" }).click();
  await page.getByRole("button", { name: "Delete Night Shift" }).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect.poll(() => fixture.writes.length).toBe(1);
  // A change asked for now would be patched from the presets as they stood before the removal.
  await expect.element(page.getByRole("button", { name: "New model partner" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Edit Idle" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Delete Idle" })).toBeDisabled();

  answer();
  await expect.element(page.getByText('Remove "Night Shift"?')).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "New model partner" })).toBeEnabled();
  await expect.element(page.getByRole("button", { name: "Edit Idle" })).toBeEnabled();
});

it("saves a preset asked for during a removal from what the removal left", async () => {
  await using fixture = await settingsFixture([preset, idle]);
  const answer = fixture.holdReplies();
  const removal = deleteModelPartnerPreset({
    registry: fixture.registry,
    environmentId,
    preset,
    resolve: mSource,
  });
  const creation = saveModelPartnerPreset({
    registry: fixture.registry,
    environmentId,
    previous: null,
    draft: {
      name: "Pair",
      implementer: { kind: "lead" },
      reviewer: null,
      reviewTrigger: "manual",
      maxFixRounds: 0,
    },
    resolve: mSource,
  });
  // Asked at once: the save waits for the removal instead of patching the presets as they were.
  await expect.poll(() => fixture.writes.length).toBe(1);

  answer();
  const [, created] = await Promise.all([removal, creation]);
  expect(writtenPresetIds(fixture.writes)).toEqual([[idle.id], [idle.id, created.id]]);
  expect(fixture.settings.modelPartners.map((candidate) => candidate.id)).toEqual([
    idle.id,
    created.id,
  ]);
});

it("starts a change asked right after another from what the server answered, once it is the only sign of it", async () => {
  await using fixture = await settingsFixture([preset, idle]);
  const show = fixture.holdMirror();
  await deleteModelPartnerPreset({
    registry: fixture.registry,
    environmentId,
    preset,
    resolve: mSource,
  });
  // Answered, yet the loaded settings still list Night Shift as the default.
  expect(fixture.settings.modelPartners.map((candidate) => candidate.id)).toEqual([
    preset.id,
    idle.id,
  ]);
  const created = await saveModelPartnerPreset({
    registry: fixture.registry,
    environmentId,
    previous: null,
    draft: {
      name: "Pair",
      implementer: { kind: "lead" },
      reviewer: null,
      reviewTrigger: "manual",
      maxFixRounds: 0,
    },
    resolve: mSource,
  });
  expect(writtenPresetIds(fixture.writes)).toEqual([[idle.id], [idle.id, created.id]]);

  show();
  await expect
    .poll(() => fixture.settings.modelPartners.map((candidate) => candidate.id))
    .toEqual([idle.id, created.id]);
  expect(fixture.settings.defaultModelPartnerId).toBeNull();
});

it("does not resurrect a preset deleted by another client after an earlier local add synced (ABA)", async () => {
  await using fixture = await settingsFixture([preset]);
  const show = fixture.holdMirror();
  const addedB = await saveModelPartnerPreset({
    registry: fixture.registry,
    environmentId,
    previous: null,
    draft: {
      name: "Second",
      implementer: { kind: "lead" },
      reviewer: null,
      reviewTrigger: "manual",
      maxFixRounds: 0,
    },
    resolve: mSource,
  });
  // Push lands for [A, B], clearing the unmirrored cache immediately.
  show();
  await expect
    .poll(() => fixture.settings.modelPartners.map((candidate) => candidate.id))
    .toEqual([preset.id, addedB.id]);

  // Another client removes B, returning the loaded settings to [A].
  fixture.pushExternal({ modelPartners: [preset] });
  expect(fixture.settings.modelPartners.map((candidate) => candidate.id)).toEqual([preset.id]);

  // Adding C must start from [A] and never resurrect B from an old reply cache.
  const addedC = await saveModelPartnerPreset({
    registry: fixture.registry,
    environmentId,
    previous: null,
    draft: {
      name: "Third",
      implementer: { kind: "lead" },
      reviewer: null,
      reviewTrigger: "manual",
      maxFixRounds: 0,
    },
    resolve: mSource,
  });
  expect(writtenPresetIds(fixture.writes)).toEqual([
    [preset.id, addedB.id],
    [preset.id, addedC.id],
  ]);
  expect(fixture.settings.modelPartners.map((candidate) => candidate.id)).toEqual([
    preset.id,
    addedC.id,
  ]);
});

it("does not resurrect a preset when [A,B] and external revert [A] both push before the RPC reply returns (reverse ABA)", async () => {
  await using fixture = await settingsFixture([preset]);
  const answer = fixture.holdReplies();
  const releaseMirror = fixture.holdMirror();
  const addB = saveModelPartnerPreset({
    registry: fixture.registry,
    environmentId,
    previous: null,
    draft: {
      name: "Second",
      implementer: { kind: "lead" },
      reviewer: null,
      reviewTrigger: "manual",
      maxFixRounds: 0,
    },
    resolve: mSource,
  });
  await expect.poll(() => fixture.writes.length).toBe(1);
  const bId = fixture.writes[0]!.patch.modelPartners![1]!.id;

  // Before the RPC reply resolves, push [A, B] arrives followed by another client deleting B back to [A].
  fixture.pushExternal({ modelPartners: fixture.writes[0]!.patch.modelPartners! });
  fixture.pushExternal({ modelPartners: [preset] });
  expect(fixture.settings.modelPartners.map((candidate) => candidate.id)).toEqual([preset.id]);

  // Now the delayed RPC reply arrives (its push already landed earlier); it must NOT cache stale [A, B].
  answer();
  const addedB = await addB;
  expect(addedB.id).toBe(bId);
  expect(fixture.settings.modelPartners.map((candidate) => candidate.id)).toEqual([preset.id]);

  // Next add starts from [A], never resurrecting B from the delayed reply.
  const addedC = await saveModelPartnerPreset({
    registry: fixture.registry,
    environmentId,
    previous: null,
    draft: {
      name: "Third",
      implementer: { kind: "lead" },
      reviewer: null,
      reviewTrigger: "manual",
      maxFixRounds: 0,
    },
    resolve: mSource,
  });
  expect(writtenPresetIds(fixture.writes)).toEqual([
    [preset.id, bId],
    [preset.id, addedC.id],
  ]);
  releaseMirror();
});

it("rejects saving an edit to a preset that was concurrently deleted instead of succeeding silently", async () => {
  await using fixture = await settingsFixture([preset, idle]);
  const answer = fixture.holdReplies();
  const removal = deleteModelPartnerPreset({
    registry: fixture.registry,
    environmentId,
    preset,
    resolve: mSource,
  });
  const edit = saveModelPartnerPreset({
    registry: fixture.registry,
    environmentId,
    previous: preset,
    draft: {
      name: "Renamed Night Shift",
      implementer: preset.implementer,
      reviewer: preset.reviewer,
      reviewTrigger: preset.reviewTrigger,
      maxFixRounds: preset.maxFixRounds,
    },
    resolve: mSource,
  });
  await expect.poll(() => fixture.writes.length).toBe(1);

  answer();
  await removal;
  await expect(edit).rejects.toThrow("removed before your changes were saved");
  expect(writtenPresetIds(fixture.writes)).toEqual([[idle.id]]);
  expect(fixture.settings.modelPartners.map((candidate) => candidate.id)).toEqual([idle.id]);
});

it("keeps the editor open for another try when the preset cannot be removed", async () => {
  await using fixture = await settingsFixture([preset, idle]);
  await fixture.mountPicker();
  await fixture.screen.getByRole("button", { name: "Model partner: Partner" }).click();
  await page.getByRole("button", { name: "Edit Night Shift" }).click();
  fixture.answer.refuse = true;
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Confirm delete" }).click();
  await expect.element(page.getByRole("button", { name: "Confirm delete" })).toBeEnabled();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(page.getByRole("button", { name: "Save" })).toBeInTheDocument();
  await expect.element(page.getByRole("radio", { name: "Solo" })).not.toBeInTheDocument();
});

it("filters a role's models by search, narrows them by provider tab, and picks one for the role", async () => {
  const onSave = vi.fn().mockResolvedValue(undefined);
  await using screen = await render(
    <ModelPartnerPresetEditor
      catalog={makeReasoningCatalog()}
      leadSelection={null}
      initial={null}
      onCancel={vi.fn()}
      onSave={onSave}
    />,
  );
  const trigger = screen.getByRole("combobox", { name: "Implementer" });
  await expect.element(trigger).toHaveTextContent("Lead");
  await trigger.click();
  const search = page.getByRole("combobox", { name: "Search models..." });
  // The picker takes focus into its search, so typing filters at once.
  await expect.poll(() => document.activeElement === search.element()).toBe(true);
  const models = page.getByRole("listbox", { name: "Models" });
  await expect.element(models.getByRole("option", { name: /^GPT-5.4/ })).toBeInTheDocument();
  await expect.element(models.getByRole("option", { name: /^Claude Opus/ })).toBeInTheDocument();

  await page
    .getByRole("group", { name: "Providers" })
    .getByRole("button", { name: "Codex" })
    .click();
  await expect
    .element(models.getByRole("option", { name: /^Claude Opus/ }))
    .not.toBeInTheDocument();

  // A search reaches every provider, whichever tab is open.
  await search.fill("claude");
  await expect.element(models.getByRole("option", { name: /^GPT-5.4/ })).not.toBeInTheDocument();
  await expect.element(models.getByRole("option", { name: /^Claude Opus/ })).toBeInTheDocument();
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect.element(models.getByRole("option", { name: /^GPT-5.4/ })).toBeInTheDocument();
  await expect
    .element(models.getByRole("option", { name: /^Claude Opus/ }))
    .not.toBeInTheDocument();

  await search.fill("claude");
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("combobox", { name: "Search models..." }))
    .not.toBeInTheDocument();
  await expect.element(trigger).toHaveTextContent("Opus 4.6");
  await screen.getByRole("button", { name: "Create partner" }).click();
  expect(onSave).toHaveBeenCalledWith(
    expect.objectContaining({
      implementer: {
        kind: "model",
        selection: { instanceId: claudeId, model: "claude-opus-4-6" },
      },
    }),
  );
});

it("stars the environment's favorites and opens a role's picker on them", async () => {
  await using fixture = await settingsFixture([], {
    favorites: [{ provider: claudeId, model: "claude-opus-4-6" }],
  });
  await fixture.mount(
    <ModelPartnerPresetEditor
      catalog={makeReasoningCatalog()}
      leadSelection={null}
      initial={null}
      environmentId={environmentId}
      onCancel={vi.fn()}
      onSave={vi.fn().mockResolvedValue(undefined)}
    />,
  );
  await fixture.screen.getByRole("combobox", { name: "Reviewer" }).click();
  await expect
    .element(page.getByRole("button", { name: "Favorites" }))
    .toHaveAttribute("aria-pressed", "true");
  const models = page.getByRole("listbox", { name: "Models" });
  const favorite = models.getByRole("option", { name: /^Claude Opus/ });
  await expect.element(favorite).toBeInTheDocument();
  await expect.element(models.getByRole("option", { name: /^GPT-5.4/ })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "All", exact: true }).click();
  await expect.element(favorite).toBeInTheDocument();
  await expect.element(models.getByRole("option", { name: /^GPT-5.4/ })).toBeInTheDocument();
});

it("closes only the model picker on Escape or a click elsewhere in the partner popover", async () => {
  const partner = makePartner({ presets: [idle], defaultPresetId: idle.id });
  await using screen = await renderPicker(partner);
  await screen.getByRole("button", { name: "Model partner: Partner" }).click();
  await page.getByRole("button", { name: "Edit Idle" }).click();
  const editor = page.getByRole("button", { name: "Save" });
  const search = page.getByRole("combobox", { name: "Search models..." });

  const trigger = page.getByRole("combobox", { name: "Implementer" });
  await trigger.click();
  await expect.element(search).toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(editor).toBeInTheDocument();
  // Keyboard focus goes back to the role's trigger, not out of the partner popover.
  await expect.poll(() => document.activeElement === trigger.element()).toBe(true);

  await trigger.click();
  await page.getByRole("textbox", { name: "Name" }).click();
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(editor).toBeInTheDocument();
  await expect.element(page.getByRole("radio", { name: "Solo" })).not.toBeInTheDocument();
});

it("keeps the popup's size while another row is previewed, and shows that partner's lineup and policy", async () => {
  await using screen = await renderPicker(makePartner());
  await screen.getByRole("button", { name: "Model partner: Partner" }).click();
  // Layout height, which the popup's scale-in does not change.
  const popupHeight = () =>
    document.querySelector<HTMLElement>("[data-slot='popover-popup']")?.offsetHeight ?? 0;
  await expect.element(page.getByText("Working solo has no review policy")).toBeInTheDocument();
  const opened = popupHeight();
  expect(opened).toBeGreaterThan(0);

  // The popup opens upward, so a footer that grew under the pointer would carry the next row
  // into its place before the click lands.
  await page.getByRole("radio", { name: /^Idle/ }).hover();
  await expect
    .element(page.getByText("Plan Lead · Implement Lead · Review No review step"))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Review: No review step" }))
    .toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /^Fix rounds/ })).not.toBeInTheDocument();
  expect(popupHeight()).toBe(opened);

  await page.getByRole("radio", { name: /^Night Shift/ }).hover();
  await expect
    .element(page.getByText("Plan Lead · Implement Lead · Review Claude Opus 4.6"))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Review: Reviews when code changed" }))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Fix rounds: 1 fix round" }))
    .toBeInTheDocument();
  expect(popupHeight()).toBe(opened);
});

it("marks only an unset reviewer as not configured, and names each role's model from the catalog", async () => {
  const team: ModelPartnerPreset = {
    ...idle,
    id: ModelPartnerPresetId.make("team"),
    name: "Team",
    implementer: {
      kind: "model",
      selection: { instanceId: codexId, model: "gpt-5.4" },
    },
    reviewer: {
      kind: "model",
      selection: { instanceId: claudeId, model: "claude-opus-4-6" },
    },
    reviewTrigger: "on-code-change",
    maxFixRounds: 1,
  };
  const container = document.createElement("div");
  container.style.paddingTop = "60vh";
  await using screen = await render(
    <Harness
      partner={makePartner({ presets: [team, idle], defaultPresetId: team.id })}
      catalog={makeReasoningCatalog()}
    />,
    { container },
  );
  await screen.getByRole("button", { name: "Model partner: Partner" }).click();
  const tile = async (row: RegExp, role: string) => {
    const element = await page.getByRole("radio", { name: row }).element();
    return element.querySelector<HTMLElement>(`[data-partner-role-icon="${role}"]`);
  };

  const kind = async (row: RegExp, role: string) =>
    (await tile(row, role))?.getAttribute("data-partner-role-kind");

  // Idle leaves its planner to the lead: that is the lead's tile, not one left unset.
  expect(await kind(/^Idle/, "planner")).toBe("lead");
  expect(await kind(/^Idle/, "implementer")).toBe("lead");
  expect((await tile(/^Idle/, "planner"))?.className).not.toContain("border-dashed");
  const unset = await tile(/^Idle/, "reviewer");
  expect(unset?.getAttribute("data-partner-role-kind")).toBe("unset");
  expect(unset?.className).toContain("border-dashed");

  // A model role shows its provider's logo, and the row's own tile is the implementer's model.
  expect(await kind(/^Team/, "implementer")).toBe("model");
  expect((await tile(/^Team/, "implementer"))?.querySelector("svg")).not.toBeNull();
  expect(await kind(/^Team/, "reviewer")).toBe("model");
  expect(await kind(/^Team/, "lead")).toBe("model");
  // Each role's model is named in the footer while its row is previewed, as the catalog knows it.
  await page.getByRole("radio", { name: /^Team/ }).hover();
  await expect
    .element(page.getByText("Plan Lead · Implement GPT-5.4 · Review Opus 4.6"))
    .toBeInTheDocument();
});

it("keeps the trigger to a short label, with the lineup in its name rather than on its face", async () => {
  await using solo = await renderPicker(makePartner());
  await expect.element(solo.getByText("+ Partner")).toBeInTheDocument();
  await expect
    .element(solo.getByRole("button", { name: "Model partner: Partner" }))
    .toHaveAttribute("aria-pressed", "false");

  await using active = await renderPicker(
    makePartner({ activePartner: binding, activeSummary: "Lead → Claude Opus 4.6" }),
  );
  await expect.element(active.getByText("Partner", { exact: true })).toBeInTheDocument();
  await expect.element(active.getByText("Lead → Claude Opus 4.6")).not.toBeInTheDocument();
  await expect
    .element(active.getByRole("button", { name: "Model partner: Lead → Claude Opus 4.6" }))
    .toHaveAttribute("aria-pressed", "true");
});

const centerX = (element: Element) => {
  const box = element.getBoundingClientRect();
  return box.left + box.width / 2;
};

function expectColumnsAligned(picker: Element) {
  const header = picker.querySelector('[data-model-partner-columns="header"]')!;
  const labels = Array.from(header.querySelectorAll(".grid-cols-3 > span"), centerX);
  expect(labels).toHaveLength(3);
  const rows = Array.from(picker.querySelectorAll('[data-model-partner-columns="row"]'));
  expect(rows.length).toBeGreaterThanOrEqual(3);
  for (const row of rows) {
    const cells = Array.from(row.querySelector(".col-start-3")!.children, centerX);
    expect(cells).toHaveLength(3);
    for (const [index, center] of cells.entries()) {
      expect(Math.abs(center - labels[index]!)).toBeLessThanOrEqual(1);
    }
  }
  return rows;
}

it("lines every row's role columns up with the header's, with or without row actions", async () => {
  const openPicker = async (ui: ReactNode) => {
    const screen = await render(ui);
    await screen.getByRole("button", { name: /^Model partner:/ }).click();
    const picker = await vi.waitFor(() => {
      const nodes = document.querySelectorAll('[data-model-partner-picker="true"]');
      expect(nodes).toHaveLength(1);
      return nodes[0]!;
    });
    return { screen, picker };
  };
  {
    const { screen, picker } = await openPicker(
      <Harness partner={makePartner({ activePartner: binding })} />,
    );
    await using _dispose = screen;
    const rows = expectColumnsAligned(picker);
    expect(rows.some((row) => row.querySelector("[data-partner-delete-id]") !== null)).toBe(true);
    expect(rows.some((row) => row.querySelector("[data-partner-delete-id]") === null)).toBe(true);
  }
  {
    const { screen, picker } = await openPicker(
      <Harness partner={makePartner({ activePartner: binding })} canEditPresets={false} />,
    );
    await using _dispose = screen;
    const rows = expectColumnsAligned(picker);
    expect(rows.every((row) => row.querySelector("[data-partner-delete-id]") === null)).toBe(true);
  }
});

it("folds its label away on a narrow composer so the primary row neither overlaps nor overflows", async () => {
  const container = document.createElement("div");
  const row = (width: number) => (
    <div className="@container/context-footer flex items-center gap-1" style={{ width }}>
      <ComposerControl size="sm">
        <span data-composer-control-label>Showcase</span>
      </ComposerControl>
      <Harness partner={makePartner()} />
      <ComposerControl size="sm">
        <span data-composer-control-label>需审批</span>
      </ComposerControl>
      <ComposerControl size="sm" aria-label="More composer controls">
        <EllipsisIcon />
      </ComposerControl>
      <ComposerControl size="sm" aria-label="Voice input">
        <MicIcon />
      </ComposerControl>
      <ComposerControl size="sm" aria-label="Send">
        <ArrowUpIcon />
      </ComposerControl>
    </div>
  );
  await using screen = await render(row(358), { container });
  const trigger = screen.getByRole("button", { name: /^Model partner:/ }).element();
  const label = trigger.querySelector<HTMLElement>("[data-composer-control-label]")!;
  expect(getComputedStyle(label).display).toBe("none");
  // Its 28px avatar and the control's padding, and nothing more.
  expect(trigger.getBoundingClientRect().width).toBeLessThan(48);
  const expectRowFits = () => {
    const footer = container.firstElementChild!;
    expect(footer.scrollWidth).toBeLessThanOrEqual(footer.clientWidth);
    const boxes = Array.from(container.querySelectorAll("button"), (button) =>
      button.getBoundingClientRect(),
    );
    for (let index = 1; index < boxes.length; index++) {
      expect(boxes[index]!.left).toBeGreaterThanOrEqual(boxes[index - 1]!.right - 0.5);
    }
  };
  expectRowFits();

  await screen.rerender(row(640));
  expect(getComputedStyle(label).display).not.toBe("none");
  expectRowFits();
});

const STACK_WIDTH = 480;

/** What the composer's stack frees on each side of itself at this canvas width. */
const canvasFreeing = (free: number) => STACK_WIDTH + free * 2;

/** The test viewport is a phone's, so the 382px picker fits only from here to the viewport's right edge. */
const PICKER_LEFTMOST = 5;

type StackProps = {
  readonly partner: ComposerModelPartner;
  readonly canvasWidth: number;
  readonly stackWidth?: number;
  readonly collapsed?: boolean;
  /** Stands where the pet would, as a left git rail tall enough to reach it does. */
  readonly leftGit?: boolean;
  readonly turn?: TurnPartnerPresentation | null;
  /** The new draft's headline, laid out above the stack as ChatView does while the draft is the hero. */
  readonly hero?: boolean;
  /** More of the canvas, below the lane, for a page that mounts a left git rail later. */
  readonly canvasChildren?: ReactNode;
};

/** The composer as ChatView lays it out: a lane holding a stack of the status strip, the form and its card. */
function StackHarness(props: StackProps) {
  const [open, setOpen] = useState(false);
  const [unfolded, setUnfolded] = useState(false);
  const m = useMessages();
  const [form, setForm] = useState<HTMLFormElement | null>(null);
  const [stack, setStack] = useState<HTMLDivElement | null>(null);
  const [triggerHost] = useState(createPartnerTriggerHost);
  const collapsed = props.collapsed === true && !unfolded;
  const stackWidth = props.stackWidth ?? STACK_WIDTH;
  const placement = useComposerPartnerPlacement({ form, mobileViewport: false, collapsed });
  return (
    <div
      data-chat-canvas
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        justifyContent: "flex-end",
        width: props.canvasWidth,
        height: 640,
      }}
    >
      {props.leftGit ? (
        <div
          data-custom-dock-left-git="icon"
          style={{ position: "absolute", left: 8, bottom: 0, width: 60, height: 28 }}
        />
      ) : null}
      <div className="chat-composer-lane" style={{ padding: 0 }}>
        <div
          data-chat-composer-stack="true"
          ref={setStack}
          style={{ width: stackWidth, margin: "0 auto", position: "relative" }}
        >
          {props.hero ? (
            <div
              data-chat-composer-hero-headline="true"
              className="absolute inset-x-0 bottom-full"
              style={{ height: 64 }}
            />
          ) : null}
          <TurnModelPartnerStrip turn={props.turn ?? null} partner={props.partner} />
          <form
            ref={setForm}
            data-chat-composer-form
            style={{ position: "relative" }}
            // As the composer does: focus unfolds it unless it lands on one of its folded controls.
            onFocusCapture={(event) => {
              if (focusUnfoldsCollapsedComposer(event.target, collapsed)) setUnfolded(true);
            }}
          >
            <div data-chat-composer-main-surface style={{ position: "relative", height: 96 }}>
              <div
                ref={bindPartnerTriggerSlot(triggerHost, placement === "gutter")}
                data-chat-composer-partner-gutter
                className="absolute bottom-0 right-[calc(100%+10px)] w-[102px]"
              />
              {collapsed ? (
                <div className="flex items-center justify-between gap-2 px-3 py-2">
                  <span
                    ref={bindPartnerTriggerSlot(triggerHost, placement === "collapsed")}
                    data-chat-composer-partner-slot="collapsed"
                    data-chat-composer-collapsed-controls="true"
                    className="contents"
                  />
                  <button
                    type="button"
                    aria-label="Expand composer"
                    className="min-w-0 flex-1 text-left"
                  >
                    Ask anything...
                  </button>
                </div>
              ) : (
                <div className="flex items-center px-2 pb-2">
                  <ChatComposerFooterActions
                    attachButton={<button type="button" aria-label="Attach" />}
                    partnerSlotRef={bindPartnerTriggerSlot(triggerHost, placement === "footer")}
                    inlineContextSlotRef={() => {}}
                  />
                </div>
              )}
            </div>
          </form>
          <ComposerModelPartnerControl
            environmentId={environmentId}
            size="sm"
            disabled={false}
            open={open}
            onOpenChange={setOpen}
            partner={props.partner}
            catalog={catalog}
            leadSelection={null}
            canEditPresets
            display={describePartnerDisplay(props.turn ?? null, props.partner, m)}
            placement={placement}
            triggerHost={triggerHost}
            stackAnchor={stack}
          />
        </div>
      </div>
      {props.canvasChildren}
    </div>
  );
}

const activePartner = makePartner({ activePartner: binding, activeSummary: "Lead → Opus" });
const unavailablePartner = makePartner({
  activePartner: binding,
  activeSummary: "Lead → Opus",
  availability: off,
  unavailableModels: "reviewer (claude-opus-4-6)",
});

const triggers = () => document.querySelectorAll("[data-chat-composer-model-partner]");
const petIn = (selector: string) => document.querySelector(`${selector} [data-partner-pet]`);
const rect = (element: Element) => element.getBoundingClientRect();
const stackRect = () => rect(document.querySelector('[data-chat-composer-stack="true"]')!);

/** The picker is above the whole stack, the status strip included, and inside the viewport; returns it at rest. */
const expectPopupAboveStack = async () => {
  const popup = await vi.waitFor(() => {
    const nodes = document.querySelectorAll('[data-model-partner-popup="true"]');
    expect(nodes).toHaveLength(1);
    return nodes[0]!;
  });
  const stack = stackRect();
  // The positioner slides in from where it last painted, so its place is read once it rests.
  await expect.poll(() => rect(popup).bottom).toBeLessThanOrEqual(stack.top - 6);
  await expect.poll(() => rect(popup).top).toBeGreaterThanOrEqual(0);
  expect(rect(popup).right).toBeGreaterThan(stack.left);
  const strip = document.querySelector('[data-model-partner-strip="true"]');
  if (strip !== null) expect(rect(popup).bottom).toBeLessThanOrEqual(rect(strip).top);
  return popup;
};

/** Resolves a theme color the way the browser paints it, to compare with what an element computes to. */
function paintedColor(name: string): string {
  const probe = document.createElement("span");
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}

it("stands the pet in the gutter with 112px free beside the card, and in the footer row with 111px", async () => {
  {
    await using _wide = await render(
      <StackHarness partner={activePartner} canvasWidth={canvasFreeing(112)} />,
    );
    expect(triggers()).toHaveLength(1);
    const pet = petIn("[data-chat-composer-partner-gutter]")!;
    expect(pet.getAttribute("data-partner-pet")).toBe("gutter");
    const card = rect(document.querySelector("[data-chat-composer-main-surface]")!);
    expect(rect(pet).right).toBeCloseTo(card.left - 10, 0);
    expect(rect(pet).bottom).toBeCloseTo(card.bottom, 0);
    // The bubble, a 4px tuck under it, the art, a 2px gap and the plate.
    expect(rect(pet).height).toBe(140);
    // The drawing's entrance scales it briefly; its resting size is the art's own.
    const art = pet.querySelector("img")!;
    await expect.poll(() => Math.round(rect(art).width)).toBe(102);
    await expect.poll(() => Math.round(rect(art).height)).toBe(102);
    expect(art.getAttribute("alt")).toBe("");
    expect(petIn('[data-chat-composer-partner-slot="footer"]')).toBeNull();
  }
  {
    await using _narrow = await render(
      <StackHarness partner={activePartner} canvasWidth={canvasFreeing(111)} />,
    );
    expect(triggers()).toHaveLength(1);
    expect(petIn("[data-chat-composer-partner-gutter]")).toBeNull();
    const inline = petIn('[data-chat-composer-partner-slot="footer"]')!;
    expect(inline.getAttribute("data-partner-pet")).toBe("inline");
    expect(inline.getAttribute("data-partner-pose")).toBe("idle-cute");
  }
});

it("draws the inline avatar right after the attach button, with the pet's tone and warning pip", async () => {
  await using screen = await render(
    <StackHarness partner={activePartner} canvasWidth={canvasFreeing(111)} />,
  );
  const attach = screen.getByRole("button", { name: "Attach" }).element();
  const slot = attach.nextElementSibling!;
  expect(slot.matches('[data-chat-composer-partner-slot="footer"]')).toBe(true);
  const avatar = slot.querySelector("[data-partner-pet]")!;
  expect(avatar.getAttribute("data-partner-pet")).toBe("inline");
  expect(avatar.getAttribute("data-partner-tone")).toBe("info");
  expect(avatar.querySelector("[data-composer-control-label]")?.textContent).toBe("Partner");
  expect(getComputedStyle(avatar.querySelector("span.absolute")!).opacity).toBe("0");

  await using warned = await render(
    <StackHarness partner={unavailablePartner} canvasWidth={canvasFreeing(111)} />,
  );
  const warnAvatar = warned.container.querySelector('[data-partner-pet="inline"]')!;
  expect(warnAvatar.getAttribute("data-partner-tone")).toBe("warn");
  const warnPip = warnAvatar.querySelector("span.absolute")!;
  expect(getComputedStyle(warnPip).opacity).toBe("1");
  expect(getComputedStyle(warnPip).backgroundColor).toBe(
    paintedColor("--color-warning-foreground"),
  );
  expect(getComputedStyle(warnPip).color).toBe(paintedColor("--color-card"));
});

it("falls back to the footer for a full-width chat or a left git rail under the pet", async () => {
  {
    await using _full = await render(
      <StackHarness partner={activePartner} canvasWidth={canvasFreeing(300)} />,
    );
    expect(petIn("[data-chat-composer-partner-gutter]")).not.toBeNull();
    document.documentElement.dataset.chatWidth = "full";
    try {
      await vi.waitFor(() => {
        expect(petIn("[data-chat-composer-partner-gutter]")).toBeNull();
        expect(petIn('[data-chat-composer-partner-slot="footer"]')).not.toBeNull();
      });
    } finally {
      delete document.documentElement.dataset.chatWidth;
    }
    await vi.waitFor(() => expect(petIn("[data-chat-composer-partner-gutter]")).not.toBeNull());
  }

  await using _railed = await render(
    <StackHarness partner={activePartner} canvasWidth={canvasFreeing(112)} leftGit />,
  );
  expect(petIn("[data-chat-composer-partner-gutter]")).toBeNull();
  expect(petIn('[data-chat-composer-partner-slot="footer"]')).not.toBeNull();
});

it("keeps one avatar beside the expand button of the folded mobile composer, never inside it", async () => {
  await using screen = await render(
    <StackHarness partner={activePartner} canvasWidth={canvasFreeing(112)} collapsed />,
  );
  expect(triggers()).toHaveLength(1);
  expect(petIn("[data-chat-composer-partner-gutter]")).toBeNull();
  const slot = screen.container.querySelector('[data-chat-composer-partner-slot="collapsed"]')!;
  expect(slot.closest("button")).toBeNull();
  const trigger = slot.querySelector("[data-partner-pet]")!;
  expect(trigger.tagName).toBe("BUTTON");
  expect(trigger.querySelector("[data-composer-control-label]")).toBeNull();
  const expand = screen.getByRole("button", { name: "Expand composer" }).element();
  expect(expand.contains(trigger)).toBe(false);
  expect(slot.compareDocumentPosition(expand) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("blushes while its menu is open, opens the picker over the pet above the whole stack, and takes its pose back", async () => {
  await using screen = await render(
    <StackHarness
      partner={activePartner}
      canvasWidth={canvasFreeing(PARTNER_GUTTER_WIDTH + PARTNER_GUTTER_GAP + PICKER_LEFTMOST)}
    />,
  );
  const pet = () => screen.container.querySelector("[data-partner-pet]")!;
  expect(pet().getAttribute("data-partner-pose")).toBe("idle-cute");
  expect(pet().getAttribute("data-partner-tone")).toBe("info");
  expect(pet().getAttribute("data-partner-busy")).toBe("false");
  expect(pet().querySelector("span[aria-hidden]")!.textContent).toBe("Standing by");
  expect(
    document.querySelector('[data-model-partner-strip="true"]')?.getAttribute("data-partner-tone"),
  ).toBe("info");
  await screen.getByRole("button", { name: /^Model partner:/ }).click();
  expect(pet().getAttribute("data-partner-pose")).toBe("blush");
  const popup = await expectPopupAboveStack();
  await expect.poll(() => Math.abs(rect(popup).left - rect(pet()).left)).toBeLessThan(0.5);
  expect(rect(popup).right).toBeLessThanOrEqual(window.innerWidth);
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("radio", { name: /^Solo/ })).not.toBeInTheDocument();
  expect(pet().getAttribute("data-partner-pose")).toBe("idle-cute");
  await expect
    .poll(() => document.activeElement?.getAttribute("data-chat-composer-model-partner"))
    .toBe("true");
});

it("opens the picker above the whole stack from the footer too, over the stack's own left edge", async () => {
  const canvasWidth = 414;
  // The stack sits as far left as the picker can open over it without sliding to fit the viewport.
  await using screen = await render(
    <StackHarness
      partner={activePartner}
      canvasWidth={canvasWidth}
      stackWidth={canvasWidth - PICKER_LEFTMOST * 2}
    />,
  );
  expect(petIn('[data-chat-composer-partner-slot="footer"]')).not.toBeNull();
  await screen.getByRole("button", { name: /^Model partner:/ }).click();
  const popup = await expectPopupAboveStack();
  const stack = stackRect();
  await expect.poll(() => Math.abs(rect(popup).left - stack.left)).toBeLessThan(0.5);
  expect(rect(popup).right).toBeLessThanOrEqual(window.innerWidth);
});

it("moves the trigger with the composer's width and hands focus to its new slot", async () => {
  await using screen = await render(
    <StackHarness partner={activePartner} canvasWidth={canvasFreeing(120)} />,
  );
  const gutterTrigger = screen.container.querySelector<HTMLElement>(
    "[data-chat-composer-partner-gutter] [data-chat-composer-model-partner]",
  )!;
  gutterTrigger.focus();
  expect(document.activeElement).toBe(gutterTrigger);

  await screen.rerender(<StackHarness partner={activePartner} canvasWidth={canvasFreeing(100)} />);
  await vi.waitFor(() => {
    const footerTrigger = document.querySelector(
      '[data-chat-composer-partner-slot="footer"] [data-chat-composer-model-partner]',
    );
    expect(footerTrigger).not.toBeNull();
    expect(footerTrigger).toBe(document.activeElement);
  });
  expect(triggers()).toHaveLength(1);

  await screen.rerender(<StackHarness partner={activePartner} canvasWidth={canvasFreeing(120)} />);
  await vi.waitFor(() => {
    const back = document.querySelector(
      "[data-chat-composer-partner-gutter] [data-chat-composer-model-partner]",
    );
    expect(back).not.toBeNull();
    expect(back).toBe(document.activeElement);
  });
  expect(triggers()).toHaveLength(1);
});

const theTrigger = () => document.querySelector<HTMLElement>("[data-chat-composer-model-partner]");
const popupCount = () => document.querySelectorAll('[data-model-partner-popup="true"]').length;

/** The second shadow of a two-shadow glow, as the browser serializes it. */
const glowOf = (filter: string) =>
  /drop-shadow\((?:[^()]|\([^()]*\))*\)\s*(drop-shadow\((?:[^()]|\([^()]*\))*\))/.exec(
    filter,
  )?.[1] ?? null;

/** The same glow written on a probe, so the token's resolved color is compared like with like. */
function paintedGlow(toneToken: string, strength: string, blur: number): string | null {
  const probe = document.createElement("span");
  probe.style.filter = `drop-shadow(0 0 ${blur}px color-mix(in srgb, var(${toneToken}) ${strength}, transparent))`;
  document.body.append(probe);
  const glow = glowOf(getComputedStyle(probe).filter) ?? getComputedStyle(probe).filter;
  probe.remove();
  return glow;
}

it("keeps an open menu through a move across the threshold and into the folded row, and a click on the moved trigger closes it", async () => {
  await using screen = await render(
    <StackHarness partner={activePartner} canvasWidth={canvasFreeing(120)} />,
  );
  await screen.getByRole("button", { name: /^Model partner:/ }).click();
  await expectPopupAboveStack();
  expect(theTrigger()?.getAttribute("aria-expanded")).toBe("true");

  await screen.rerender(<StackHarness partner={activePartner} canvasWidth={canvasFreeing(100)} />);
  await vi.waitFor(() => {
    const moved = document.querySelector(
      '[data-chat-composer-partner-slot="footer"] [data-chat-composer-model-partner]',
    );
    expect(moved).not.toBeNull();
    expect(moved?.getAttribute("aria-expanded")).toBe("true");
  });
  expect(triggers()).toHaveLength(1);
  expect(petIn("[data-chat-composer-partner-gutter]")).toBeNull();
  expect(
    petIn('[data-chat-composer-partner-slot="footer"]')?.getAttribute("data-partner-pose"),
  ).toBe("blush");
  expect(popupCount()).toBe(1);
  await expectPopupAboveStack();

  await screen.rerender(
    <StackHarness partner={activePartner} canvasWidth={canvasFreeing(100)} collapsed />,
  );
  await vi.waitFor(() => {
    const folded = document.querySelector(
      '[data-chat-composer-partner-slot="collapsed"] [data-chat-composer-model-partner]',
    );
    expect(folded).not.toBeNull();
    expect(folded?.getAttribute("aria-expanded")).toBe("true");
  });
  expect(triggers()).toHaveLength(1);
  expect(popupCount()).toBe(1);
  await expectPopupAboveStack();

  await screen.getByRole("button", { name: /^Model partner:/ }).click();
  await vi.waitFor(() => expect(popupCount()).toBe(0));
  expect(theTrigger()?.getAttribute("aria-expanded")).toBe("false");
  expect(theTrigger()?.getAttribute("data-partner-pose")).toBe("idle-cute");
  await screen.getByRole("button", { name: /^Model partner:/ }).click();
  await vi.waitFor(() => expect(popupCount()).toBe(1));
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(popupCount()).toBe(0));
  expect(theTrigger()?.getAttribute("aria-expanded")).toBe("false");
  await expect
    .poll(() => document.activeElement?.getAttribute("data-chat-composer-model-partner"))
    .toBe("true");
});

it("lights the drawing with a still glow in its tone: two shadows for a partner at work and for a warning, one at rest", async () => {
  const art = (screen: Awaited<ReturnType<typeof render>>) =>
    screen.container.querySelector<HTMLImageElement>("[data-partner-pet] img")!;
  const busyTurn: TurnPartnerPresentation = {
    state: {
      turnId: RunId.make("run:turn"),
      subagents: [],
      steps: [{ id: "lead_fix", status: "running", roleTarget: { kind: "lead" } }],
      hasCodeChanges: false,
      needsManualReview: false,
      canRequestManualReview: false,
      savablePartner: null,
    },
    notice: "progress",
    partnerName: "Night Shift",
    catalog,
    onOpenThread: () => {},
    onRunReviewer: () => {},
    reviewerUnavailable: null,
    onSavePartner: () => {},
    onDismiss: () => {},
    control: null,
    onIntervene: () => {},
    canIntervene: true,
  };
  await using busy = await render(
    <StackHarness partner={activePartner} turn={busyTurn} canvasWidth={canvasFreeing(120)} />,
  );
  const busyFilter = getComputedStyle(art(busy)).filter;
  expect(busyFilter.match(/drop-shadow\(/g)).toHaveLength(2);
  expect(glowOf(busyFilter)).toBe(paintedGlow("--color-info-foreground", "44%", 9));

  await using warned = await render(
    <StackHarness partner={unavailablePartner} canvasWidth={canvasFreeing(120)} />,
  );
  const warnFilter = getComputedStyle(art(warned)).filter;
  expect(warnFilter.match(/drop-shadow\(/g)).toHaveLength(2);
  expect(glowOf(warnFilter)).toBe(paintedGlow("--color-warning-foreground", "40%", 8));
  expect(glowOf(warnFilter)).not.toBe(glowOf(busyFilter));

  await using idle = await render(
    <StackHarness partner={activePartner} canvasWidth={canvasFreeing(120)} />,
  );
  expect(getComputedStyle(art(idle)).filter.match(/drop-shadow\(/g)).toHaveLength(1);
});

it("shows the blush at full strength over a sleeping solo pet, and the warning pip says nothing while hidden", async () => {
  const container = document.createElement("div");
  await using screen = await render(
    <ComposerPartnerPet
      variant="gutter"
      pose="sleep"
      open
      tone="muted"
      busy={false}
      bubble={null}
      plate="Working solo"
      aria-label="Pet"
    />,
    { container },
  );
  const art = () => container.querySelector("img")!;
  await expect.poll(() => getComputedStyle(art()).opacity).toBe("1");
  expect(art().closest("[data-partner-pet]")?.getAttribute("data-partner-pose")).toBe("blush");
  expect(container.querySelector("span.absolute")?.textContent).toBe("");

  await screen.rerender(
    <ComposerPartnerPet
      variant="gutter"
      pose="sleep"
      open={false}
      tone="warn"
      busy={false}
      bubble="No reviewer"
      plate="Needs attention"
      aria-label="Pet"
    />,
  );
  expect(container.querySelector("span.absolute")?.textContent).toBe("!");
  await screen.rerender(
    <ComposerPartnerPet
      variant="gutter"
      pose="sleep"
      open={false}
      tone="muted"
      busy={false}
      bubble={null}
      plate="Working solo"
      aria-label="Pet"
    />,
  );
  await expect.poll(() => getComputedStyle(art()).opacity).toBe("0.8");
});

it("opens the partner menu on the first tap of the folded composer's avatar, and leaves the composer folded", async () => {
  await using screen = await render(
    <StackHarness partner={activePartner} canvasWidth={390} collapsed />,
  );
  const expand = () =>
    screen.container.querySelector<HTMLElement>('button[aria-label="Expand composer"]');
  const avatar = screen.getByRole("button", { name: /^Model partner:/ }).element();
  expect(avatar.closest('[data-chat-composer-partner-slot="collapsed"]')).not.toBeNull();
  expect(avatar.getAttribute("aria-expanded")).toBe("false");

  // A pointer-down on a focused page focuses its target before the click; this test page is not the
  // focused document, so the focus a real first tap brings is given here first.
  avatar.focus();
  expect(expand()).not.toBeNull();
  expect(avatar.getAttribute("aria-expanded")).toBe("false");
  await screen.getByRole("button", { name: /^Model partner:/ }).click();
  expect(avatar.getAttribute("aria-expanded")).toBe("true");
  expect(popupCount()).toBe(1);
  // The focus landed on a folded control, so the composer stayed folded and the click reached the avatar.
  expect(expand()).not.toBeNull();
  expect(triggers()).toHaveLength(1);
  await expectPopupAboveStack();

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(popupCount()).toBe(0));
  expect(avatar.getAttribute("aria-expanded")).toBe("false");
  expect(expand()).not.toBeNull();

  expand()!.focus();
  await vi.waitFor(() =>
    expect(
      document.querySelector(
        '[data-chat-composer-partner-slot="footer"] [data-chat-composer-model-partner]',
      ),
    ).not.toBeNull(),
  );
  expect(expand()).toBeNull();
  expect(triggers()).toHaveLength(1);
});

it("lifts the picker above the pet's bubble when no status strip makes the stack taller than the pet", async () => {
  // A thread without a partner shows no strip, so the 96px card is shorter than the pet beside it.
  await using screen = await render(
    <StackHarness
      partner={makePartner()}
      canvasWidth={canvasFreeing(PARTNER_GUTTER_WIDTH + PARTNER_GUTTER_GAP + PICKER_LEFTMOST)}
    />,
  );
  expect(document.querySelector('[data-model-partner-strip="true"]')).toBeNull();
  await screen.getByRole("button", { name: /^Model partner:/ }).click();
  const popup = await expectPopupAboveStack();
  const pet = rect(petIn("[data-chat-composer-partner-gutter]")!);
  await expect.poll(() => rect(popup).bottom).toBeLessThanOrEqual(pet.top - 6);
  await expect.poll(() => Math.abs(rect(popup).left - pet.left)).toBeLessThan(0.5);
});

it("lifts the picker above the draft headline that sits over the stack", async () => {
  await using screen = await render(
    <StackHarness
      partner={activePartner}
      hero
      canvasWidth={canvasFreeing(PARTNER_GUTTER_WIDTH + PARTNER_GUTTER_GAP + PICKER_LEFTMOST)}
    />,
  );
  await screen.getByRole("button", { name: /^Model partner:/ }).click();
  const popup = await expectPopupAboveStack();
  const headline = rect(document.querySelector('[data-chat-composer-hero-headline="true"]')!);
  expect(headline.bottom).toBeLessThanOrEqual(stackRect().top);
  await expect.poll(() => rect(popup).bottom).toBeLessThanOrEqual(headline.top - 6);
  await expect
    .poll(() =>
      Math.abs(rect(popup).left - rect(petIn("[data-chat-composer-partner-gutter]")!).left),
    )
    .toBeLessThan(0.5);
});

it("follows a left git rail mounted later, wherever in the canvas it lands, as it moves, grows and goes", async () => {
  await using screen = await render(
    <StackHarness
      partner={activePartner}
      canvasWidth={canvasFreeing(120)}
      canvasChildren={
        <div
          data-testid="rail-mount"
          style={{ position: "absolute", left: 0, top: 0, width: 0, height: 0 }}
        />
      }
    />,
  );
  const inGutter = () => petIn("[data-chat-composer-partner-gutter]") !== null;
  const inFooter = () => petIn('[data-chat-composer-partner-slot="footer"]') !== null;
  expect(inGutter()).toBe(true);

  const rail = document.createElement("div");
  rail.dataset.customDockLeftGit = "icon";
  rail.style.cssText = "position:absolute;left:8px;top:300px;width:60px;height:28px";
  screen.container.querySelector('[data-testid="rail-mount"]')!.append(rail);
  await vi.waitFor(() => expect(rail.isConnected).toBe(true));
  expect(inGutter()).toBe(true);

  rail.style.top = "560px";
  await vi.waitFor(() => {
    expect(inGutter()).toBe(false);
    expect(inFooter()).toBe(true);
  });
  rail.style.top = "300px";
  await vi.waitFor(() => expect(inGutter()).toBe(true));

  rail.style.height = "300px";
  await vi.waitFor(() => {
    expect(inGutter()).toBe(false);
    expect(inFooter()).toBe(true);
  });
  rail.style.height = "28px";
  await vi.waitFor(() => expect(inGutter()).toBe(true));

  rail.style.top = "560px";
  await vi.waitFor(() => expect(inFooter()).toBe(true));
  rail.remove();
  await vi.waitFor(() => expect(inGutter()).toBe(true));
  expect(triggers()).toHaveLength(1);
});

it("keeps a solo menu anchored in-viewport and clear of the pet across wide-to-narrow, full-width, threshold and narrow-to-wide moves", async () => {
  const solo = makePartner();
  const minWidth = PARTNER_GUTTER_WIDTH + PARTNER_GUTTER_GAP;
  const expectPopupInFooter = async () => {
    const popup = await expectPopupAboveStack();
    const stack = stackRect();
    await expect.poll(() => rect(popup).top).toBeGreaterThanOrEqual(0);
    await expect.poll(() => stack.top - rect(popup).bottom).toBeGreaterThanOrEqual(6);
    await expect.poll(() => stack.top - rect(popup).bottom).toBeLessThanOrEqual(12);
    await expect.poll(() => rect(popup).bottom).toBeLessThanOrEqual(window.innerHeight);
    await expect.poll(() => rect(popup).left).toBeGreaterThanOrEqual(0);
    await expect.poll(() => rect(popup).right).toBeLessThanOrEqual(window.innerWidth);
    // In narrow test viewports, `align: "shift"` slides the 382px picker left to stay inside the padding.
    await expect
      .poll(() => {
        const expectedLeft = Math.max(
          PICKER_LEFTMOST,
          Math.min(stack.left, window.innerWidth - PICKER_LEFTMOST - rect(popup).width),
        );
        return Math.abs(rect(popup).left - expectedLeft);
      })
      .toBeLessThan(0.5);
  };
  const expectPopupInGutter = async () => {
    const popup = await expectPopupAboveStack();
    const pet = rect(petIn("[data-chat-composer-partner-gutter]")!);
    await expect.poll(() => rect(popup).top).toBeGreaterThanOrEqual(0);
    await expect.poll(() => pet.top - rect(popup).bottom).toBeGreaterThanOrEqual(6);
    await expect.poll(() => pet.top - rect(popup).bottom).toBeLessThanOrEqual(12);
    await expect.poll(() => Math.abs(rect(popup).left - pet.left)).toBeLessThan(0.5);
  };

  await using screen = await render(
    <StackHarness partner={solo} canvasWidth={canvasFreeing(minWidth + PICKER_LEFTMOST)} />,
  );
  expect(document.querySelector('[data-model-partner-strip="true"]')).toBeNull();
  await screen.getByRole("button", { name: /^Model partner:/ }).click();
  await expectPopupInGutter();

  // Threshold 112px -> 111px while open.
  await screen.rerender(<StackHarness partner={solo} canvasWidth={canvasFreeing(minWidth - 1)} />);
  await vi.waitFor(() => {
    const moved = petIn('[data-chat-composer-partner-slot="footer"]');
    expect(moved).not.toBeNull();
    expect(moved?.getAttribute("aria-expanded")).toBe("true");
  });
  expect(triggers()).toHaveLength(1);
  expect(popupCount()).toBe(1);
  await expectPopupInFooter();

  // Narrow -> wide back into the gutter while open: must clear the newly mounted 144px pet.
  await screen.rerender(
    <StackHarness partner={solo} canvasWidth={canvasFreeing(minWidth + PICKER_LEFTMOST + 20)} />,
  );
  await vi.waitFor(() => {
    const back = petIn("[data-chat-composer-partner-gutter]");
    expect(back).not.toBeNull();
    expect(theTrigger()?.getAttribute("aria-expanded")).toBe("true");
  });
  expect(triggers()).toHaveLength(1);
  expect(popupCount()).toBe(1);
  await expectPopupInGutter();

  // Full-width setting while open.
  document.documentElement.dataset.chatWidth = "full";
  try {
    await vi.waitFor(() => {
      expect(petIn('[data-chat-composer-partner-slot="footer"]')).not.toBeNull();
      expect(theTrigger()?.getAttribute("aria-expanded")).toBe("true");
    });
    expect(popupCount()).toBe(1);
    await expectPopupInFooter();
  } finally {
    delete document.documentElement.dataset.chatWidth;
  }
  await vi.waitFor(() => {
    expect(petIn("[data-chat-composer-partner-gutter]")).not.toBeNull();
    expect(theTrigger()?.getAttribute("aria-expanded")).toBe("true");
  });
  await expectPopupInGutter();

  await screen.getByRole("button", { name: /^Model partner:/ }).click();
  await vi.waitFor(() => expect(popupCount()).toBe(0));
  expect(theTrigger()?.getAttribute("aria-expanded")).toBe("false");
});
