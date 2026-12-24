import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { WorkflowStoreEntry } from "@t3tools/contracts/workflow";
import { createModelCapabilities } from "@t3tools/shared/model";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../../test/render";
import { deriveProviderInstanceEntries } from "../../../providerInstances";
import { NewDiscussionModal, type NewDiscussionStartInput } from "../modals/NewDiscussionModal";
import { SeatModelPicker } from "../modals/SeatModelPicker";
import { RoleLibraryView } from "../roles/RoleLibraryView";
import {
  createLocalFallbackWorkflowStoreClient,
  type PrdWorkflowStoreClient,
  type RoleLibraryExportBundle,
  type StoredRole,
} from "../roles/roleLibraryStore";
import type { ModelSpec } from "../schemas";

const ENV_ID = EnvironmentId.make("env-prd-p2b2");
const PROJECT_ID = ProjectId.make("proj-prd-1");
const CODEX_ID = ProviderInstanceId.make("codex");
const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

function makeProviderEntries() {
  return deriveProviderInstanceEntries([
    {
      instanceId: CODEX_ID,
      driver: CODEX_DRIVER,
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-06T10:00:00.000Z",
      models: [
        {
          slug: "gpt-6.2-sol",
          name: "GPT-6.2-Sol",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "effort",
                type: "select",
                role: "reasoning",
                label: "Reasoning effort",
                options: [
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High", isDefault: true },
                  { id: "max", label: "Max" },
                ],
                currentValue: "high",
              },
              {
                id: "fastMode",
                type: "boolean",
                label: "Fast",
                currentValue: false,
              },
            ],
          }),
        },
        {
          slug: "gpt-6.2-terra",
          name: "GPT-6.2-Terra",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    },
    {
      instanceId: CLAUDE_ID,
      driver: CLAUDE_DRIVER,
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-06T10:00:00.000Z",
      models: [
        {
          slug: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "effort",
                type: "select",
                role: "reasoning",
                label: "Effort",
                options: [
                  { id: "high", label: "High", isDefault: true },
                  { id: "xhigh", label: "Extra High" },
                ],
                currentValue: "high",
              },
              {
                id: "ultracode",
                type: "boolean",
                label: "Ultracode",
                currentValue: false,
              },
            ],
          }),
        },
      ],
      slashCommands: [],
      skills: [],
    },
  ]);
}

async function waitForSelector<T extends Element>(selector: string): Promise<T> {
  let found: T | null = null;
  await vi.waitFor(() => {
    found = document.querySelector<T>(selector);
    expect(found).not.toBeNull();
  });
  return found!;
}

async function waitForMissing(selector: string): Promise<void> {
  await vi.waitFor(() => {
    expect(document.querySelector(selector)).toBeNull();
  });
}

function SeatModelPickerHarness({
  initialValue,
  onObservedChange,
}: {
  readonly initialValue: ModelSpec;
  readonly onObservedChange: (next: ModelSpec | undefined) => void;
}) {
  const [value, setValue] = useState<ModelSpec | undefined>(initialValue);
  const entries = makeProviderEntries();

  return (
    <div className="p-6">
      <output data-testid="seat-model-json" className="sr-only">
        {JSON.stringify(value ?? null)}
      </output>
      <SeatModelPicker
        environmentId={ENV_ID}
        projectId={PROJECT_ID}
        providerInstanceEntries={entries}
        value={value}
        allowClear
        onChange={(next) => {
          setValue(next);
          onObservedChange(next);
        }}
      />
    </div>
  );
}

describe("P2B-2 SeatModelPicker, NewDiscussionModal & RoleLibraryView", () => {
  it("preserves string and boolean model options verbatim in SeatModelPicker", async () => {
    await page.viewport(1280, 900);
    const observed: Array<ModelSpec | undefined> = [];
    await using screen = await render(
      <SeatModelPickerHarness
        initialValue={{
          instanceId: CODEX_ID,
          model: "gpt-6.2-sol",
          options: [
            { id: "effort", value: "high" },
            { id: "fastMode", value: false },
            { id: "customBooleanFlag", value: true },
          ],
        }}
        onObservedChange={(next) => observed.push(next)}
      />,
    );

    await screen.getByRole("button", { name: /GPT-6\.2-Sol/ }).click();
    const fastButton = page.getByRole("button", { name: "Fast" });
    await expect.element(fastButton).toBeVisible();
    await fastButton.click();

    await vi.waitFor(() => {
      expect(observed.length).toBeGreaterThan(0);
    });
    const latestAfterBool = observed.at(-1);
    expect(latestAfterBool?.instanceId).toBe(CODEX_ID);
    expect(latestAfterBool?.model).toBe("gpt-6.2-sol");
    expect(latestAfterBool?.options).toContainEqual({ id: "fastMode", value: true });
    expect(latestAfterBool?.options).toContainEqual({ id: "effort", value: "high" });
    expect(latestAfterBool?.options).toContainEqual({ id: "customBooleanFlag", value: true });

    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.getByRole("option", { name: /Claude Opus 5\.5/ }).click();
    const ultracodeButton = page.getByRole("button", { name: "Ultracode" });
    await expect.element(ultracodeButton).toBeVisible();
    await ultracodeButton.click();

    await vi.waitFor(() => {
      const last = observed.at(-1);
      expect(last?.instanceId).toBe(CLAUDE_ID);
      expect(last?.model).toBe("claude-opus-5-5");
      expect(last?.options).toContainEqual({ id: "ultracode", value: true });
    });
  });

  it("applies presets, surfaces mid-run model switch new-thread notice, and submits payload", async () => {
    await page.viewport(1280, 900);
    const started: Array<NewDiscussionStartInput> = [];
    const entries = makeProviderEntries();
    const storeClient = createLocalFallbackWorkflowStoreClient();

    await using _screen = await render(
      <NewDiscussionModal
        open
        onOpenChange={() => {}}
        environmentId={ENV_ID}
        storeClient={storeClient}
        providerInstanceEntries={entries}
        projects={[
          {
            projectId: PROJECT_ID,
            environmentId: ENV_ID,
            name: "T3 Code",
            cwd: "/tmp/t3code-repo",
          },
        ]}
        previousSessionModels={{
          seatsByRole: {
            reviewer: {
              instanceId: CODEX_ID,
              model: "gpt-6.2-sol",
              options: [
                { id: "effort", value: "high" },
                { id: "fastMode", value: true },
              ],
            },
          },
        }}
        onStartDiscussion={async (req) => {
          started.push(req);
          return { runId: "run-new-1" };
        }}
      />,
    );

    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();

    await userEvent.click(await waitForSelector("[data-prd-nd-preset='quick-review']"));
    await waitForMissing("[data-prd-nd-seat-row='ideator']");
    expect((await waitForSelector<HTMLInputElement>("[data-prd-nd-max-rounds]")).value).toBe("2");

    await userEvent.click(await waitForSelector("[data-prd-nd-preset='standard']"));
    await waitForSelector("[data-prd-nd-seat-row='ideator']");
    expect((await waitForSelector<HTMLInputElement>("[data-prd-nd-max-rounds]")).value).toBe("3");

    const banner = await waitForSelector("[data-prd-model-switch-banner]");
    expect(banner.textContent).toContain("ascending round order");

    const reviewerTrigger = await waitForSelector<HTMLButtonElement>(
      "[data-prd-nd-seat-row='reviewer'] [data-prd-seat-model-trigger]",
    );
    await userEvent.click(reviewerTrigger);
    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.getByRole("option", { name: /Claude Opus 5\.5/ }).click();
    await expect.element(page.getByRole("slider", { name: "Reasoning effort" })).toHaveFocus();
    await userEvent.tab();
    const ultracode = page.getByRole("button", { name: "Ultracode" });
    await expect.element(ultracode).toHaveFocus();
    await userEvent.keyboard("{Space}");
    await expect.element(ultracode).toHaveAttribute("aria-pressed", "true");
    await userEvent.tab();
    await expect.element(page.getByRole("button", { name: "Clear model" })).toHaveFocus();
    await userEvent.tab();
    await expect.element(page.getByRole("button", { name: "Done", exact: true })).toHaveFocus();
    await userEvent.keyboard("{Enter}");

    await waitForSelector("[data-prd-model-switch-banner='changed']");
    const changedBadge = await waitForSelector("[data-prd-model-switch-changed='reviewer']");
    expect(changedBadge.textContent).toContain("claude-opus-5-5");

    const titleInput = await waitForSelector<HTMLInputElement>("[data-prd-nd-title]");
    await userEvent.type(titleInput, "Session Tags PRD");
    await userEvent.click(await waitForSelector("[data-prd-nd-submit]"));

    await vi.waitFor(() => {
      expect(started).toHaveLength(1);
    });
    const req = started[0]!;
    expect(req.workflow).toBe("prd-discussion");
    expect(req.version).toBe(2);
    expect(req.input.requirement).toContain("Session Tags PRD");
    expect(req.input.project).toBe("/tmp/t3code-repo");
    const reviewerSeat = req.input.seats?.find((seat) => seat.role === "reviewer");
    expect(reviewerSeat?.model?.instanceId).toBe(CLAUDE_ID);
    expect(reviewerSeat?.model?.model).toBe("claude-opus-5-5");
    expect(reviewerSeat?.model?.options).toContainEqual({ id: "ultracode", value: true });
  });

  it("handles expectedEtag CAS conflicts with Refresh Remote Latest and Force Overwrite", async () => {
    await page.viewport(1280, 900);
    const remoteReviewerInitial: StoredRole = {
      id: "reviewer",
      label: "Reviewer",
      duty: "Initial duty",
      avatarId: "magnifier-green",
      color: "#10b981",
      readOnly: true,
      builtIn: true,
    };
    const remoteReviewerUpdated: StoredRole = {
      ...remoteReviewerInitial,
      duty: "Updated remotely by peer",
    };

    const entriesMap = new Map<string, WorkflowStoreEntry>([
      [
        "prd-discussion/roles/reviewer",
        {
          key: "prd-discussion/roles/reviewer",
          value: remoteReviewerInitial as unknown as WorkflowStoreEntry["value"],
          etag: "etag-initial-1",
        },
      ],
    ]);

    let simulatePeerBumpOnReviewer = true;
    const setCalls: Array<{ readonly key: string; readonly expectedEtag: string | null }> = [];
    const deleteCalls: Array<{ readonly key: string; readonly expectedEtag: string }> = [];

    const casClient: PrdWorkflowStoreClient = {
      list: async ({ prefix }) => ({
        entries: [...entriesMap.values()].filter((entry) => entry.key.startsWith(prefix)),
      }),
      set: async (input) => {
        setCalls.push({ key: input.key, expectedEtag: input.expectedEtag });
        if (
          simulatePeerBumpOnReviewer &&
          input.key === "prd-discussion/roles/reviewer" &&
          input.expectedEtag === "etag-initial-1"
        ) {
          simulatePeerBumpOnReviewer = false;
          entriesMap.set(input.key, {
            key: input.key,
            value: remoteReviewerUpdated as unknown as WorkflowStoreEntry["value"],
            etag: "etag-remote-2",
          });
          return {
            status: "conflict",
            key: input.key,
            currentEtag: "etag-remote-2",
            currentValue: remoteReviewerUpdated as unknown as WorkflowStoreEntry["value"],
          };
        }
        const existing = entriesMap.get(input.key);
        const currentEtag = existing?.etag ?? null;
        if (input.expectedEtag !== currentEtag) {
          return {
            status: "conflict",
            key: input.key,
            currentEtag,
            currentValue: existing?.value ?? null,
          };
        }
        const nextEtag = `etag-${setCalls.length + 10}`;
        entriesMap.set(input.key, { key: input.key, value: input.value, etag: nextEtag });
        return { status: "updated", key: input.key, value: input.value, etag: nextEtag };
      },
      delete: async (input) => {
        deleteCalls.push(input);
        const existing = entriesMap.get(input.key);
        if (!existing || existing.etag !== input.expectedEtag) {
          return {
            status: "conflict",
            key: input.key,
            currentEtag: existing?.etag ?? null,
            currentValue: existing?.value ?? null,
          };
        }
        entriesMap.delete(input.key);
        return { status: "deleted", key: input.key };
      },
    };

    await using screen = await render(
      <div className="p-6">
        <RoleLibraryView
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          storeClient={casClient}
          providerInstanceEntries={makeProviderEntries()}
        />
      </div>,
    );

    await expect.element(screen.getByText("Initial duty")).toBeVisible();

    await userEvent.click(await waitForSelector("[data-prd-edit-role='reviewer']"));
    await waitForSelector("[data-prd-role-modal]");
    await userEvent.click(await waitForSelector("[data-prd-save-role]"));

    const conflictDialog = await waitForSelector("[data-prd-cas-conflict-dialog]");
    expect(conflictDialog.textContent).toContain("etag-remote-2");
    expect(conflictDialog.textContent).toContain("Updated remotely by peer");

    await userEvent.click(await waitForSelector("[data-prd-cas-refresh]"));
    await waitForMissing("[data-prd-cas-conflict-dialog]");
    await expect.element(screen.getByText("Updated remotely by peer")).toBeVisible();

    entriesMap.set("prd-discussion/roles/reviewer", {
      key: "prd-discussion/roles/reviewer",
      value: {
        ...remoteReviewerUpdated,
        duty: "Peer second update",
      } as unknown as WorkflowStoreEntry["value"],
      etag: "etag-remote-3",
    });

    await userEvent.click(await waitForSelector("[data-prd-edit-role='reviewer']"));
    const dutyTextarea = await waitForSelector<HTMLTextAreaElement>(
      "[data-prd-role-modal] textarea",
    );
    await userEvent.clear(dutyTextarea);
    await userEvent.type(dutyTextarea, "Local forced duty");
    await userEvent.click(await waitForSelector("[data-prd-save-role]"));

    await waitForSelector("[data-prd-cas-conflict-dialog]");
    await userEvent.click(await waitForSelector("[data-prd-cas-overwrite]"));

    await waitForMissing("[data-prd-cas-conflict-dialog]");
    await expect.element(screen.getByText("Local forced duty")).toBeVisible();
    expect(setCalls.at(-1)?.expectedEtag).toBe("etag-remote-3");

    await userEvent.click(await waitForSelector("[data-prd-delete-role='reviewer']"));
    await vi.waitFor(() => {
      expect(deleteCalls).toHaveLength(1);
    });
    expect(deleteCalls[0]?.key).toBe("prd-discussion/roles/reviewer");
  });

  it("supports JSON export/import validation and restoring built-in defaults", async () => {
    await page.viewport(1280, 900);
    const storeClient = createLocalFallbackWorkflowStoreClient();
    await using screen = await render(
      <div className="p-6">
        <RoleLibraryView
          environmentId={ENV_ID}
          projectId={PROJECT_ID}
          storeClient={storeClient}
          providerInstanceEntries={makeProviderEntries()}
        />
      </div>,
    );

    await waitForSelector("[data-prd-role-card='ideator']");

    await userEvent.click(await waitForSelector("[data-prd-edit-role='ideator']"));
    const dutyTextarea = await waitForSelector<HTMLTextAreaElement>(
      "[data-prd-role-modal] textarea",
    );
    await userEvent.clear(dutyTextarea);
    await userEvent.type(dutyTextarea, "Temporary customized ideator duty");
    await userEvent.click(await waitForSelector("[data-prd-save-role]"));
    await expect.element(screen.getByText("Temporary customized ideator duty")).toBeVisible();

    await userEvent.click(await waitForSelector("[data-prd-roles-export]"));
    const exportTextarea = await waitForSelector<HTMLTextAreaElement>("[data-prd-export-textarea]");
    const exportedBundle = JSON.parse(exportTextarea.value) as RoleLibraryExportBundle;
    expect(exportedBundle.schemaVersion).toBe(1);
    expect(exportedBundle.roles.some((r) => r.id === "ideator")).toBe(true);
    await userEvent.click(
      await waitForSelector("[data-prd-export-modal] button[aria-label='Close']"),
    );
    await waitForMissing("[data-prd-export-modal]");

    await userEvent.click(await waitForSelector("[data-prd-roles-restore]"));
    await vi.waitFor(() => {
      expect(screen.container.textContent).not.toContain("Temporary customized ideator duty");
    });

    await userEvent.click(await waitForSelector("[data-prd-roles-import]"));
    const importTextarea = await waitForSelector<HTMLTextAreaElement>("[data-prd-import-textarea]");
    await userEvent.fill(importTextarea, "{not-valid-json");
    await userEvent.click(await waitForSelector("[data-prd-import-submit]"));
    await waitForSelector("[data-prd-import-error]");

    const validBundle: RoleLibraryExportBundle = {
      schemaVersion: 1,
      exportedAt: "2026-12-06T12:00:00.000Z",
      roles: [
        {
          id: "security-sentinel",
          label: "Security Sentinel",
          duty: "Audit auth boundaries and fail-closed checks.",
          avatarId: "cat-coffee",
          color: "#f97316",
          readOnly: true,
          defaultModel: {
            instanceId: CODEX_ID,
            model: "gpt-6.2-sol",
            options: [
              { id: "effort", value: "max" },
              { id: "fastMode", value: true },
            ],
          },
        },
      ],
      presets: [
        {
          id: "security-council",
          name: "Security Council",
          description: "Focused security review lineup.",
          seatRoles: ["security-sentinel", "reviewer", "auditor"],
          moderatorRole: "editor",
          maxRounds: 4,
          maxExtraRounds: 1,
          convergeAt: 0,
          charBudget: 300_000,
          crossDomain: true,
          rootCause: true,
          skipDesign: false,
        },
      ],
    };

    await userEvent.fill(importTextarea, JSON.stringify(validBundle, null, 2));
    await userEvent.click(await waitForSelector("[data-prd-import-submit]"));

    await waitForSelector("[data-prd-role-card='security-sentinel']");
    await waitForSelector("[data-prd-preset-card='security-council']");
  });
});
