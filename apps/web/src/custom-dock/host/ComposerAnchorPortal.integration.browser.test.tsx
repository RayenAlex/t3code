import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import stylesheet from "~/index.css?inline";

import { ComposerContextMeter } from "~/custom-dock/composer-context/ComposerContextMeter";
import { ComposerOutputRate } from "~/custom-dock/composer-context/ComposerOutputRate";
import { PrototypePolicyCapsule } from "~/custom-dock/prototype/PrototypePolicyCapsule";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";
import { SafeRecordsFooterButton } from "~/safe-xlsx/SafeSpreadsheetButton";
import { useSafeDatasetStore } from "~/safe-xlsx/store";
import { makeThreadProjectionFixture } from "~/test-fixtures";
import { assistantItem, threadWithHistory } from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { deriveDockSnapshot } from "../core/threadObserver";
import { ComposerStatusMetrics, ComposerStatusProgress } from "../panels/session-glance";
import { ComposerAnchorPortal } from "./ComposerAnchorPortal";
import { useComposerTray } from "./composerTraySlots";
import { CompactBar } from "./CustomDockHost";
import { DockRuntime } from "./panelContext";

it("leaves input focus intact while moving between the composer and the floating launcher", async () => {
  const column = document.createElement("div");
  const anchor = document.createElement("div");
  const field = document.createElement("textarea");
  anchor.dataset.chatComposerStack = "true";
  anchor.append(field);
  column.append(anchor);
  document.body.append(column);
  using _remove = { [Symbol.dispose]: () => column.remove() };
  field.focus();
  await using _screen = await render(
    <ComposerAnchorPortal threadActive fallback={<span data-dock-test="pill" />}>
      <span data-dock-test="bar" />
    </ComposerAnchorPortal>,
  );
  await vi.waitFor(() => expect(anchor.querySelector('[data-dock-test="bar"]')).not.toBeNull());
  expect(document.activeElement).toBe(field);
  await act(() => {
    column.dataset.chatColumnMaximizedAway = "true";
  });
  await vi.waitFor(() => expect(document.querySelector('[data-dock-test="pill"]')).not.toBeNull());
  expect(anchor.querySelector('[data-dock-test="bar"]')).toBeNull();
  await act(() => {
    delete column.dataset.chatColumnMaximizedAway;
  });
  await vi.waitFor(() => expect(anchor.querySelector('[data-dock-test="bar"]')).not.toBeNull());
  await act(() => anchor.remove());
  await vi.waitFor(() => expect(document.querySelector('[data-dock-test="pill"]')).not.toBeNull());
  await act(() => column.append(anchor));
  await vi.waitFor(() => expect(anchor.querySelector('[data-dock-test="bar"]')).not.toBeNull());
});

it("keeps an accessible collapse action in a narrow composer", async () => {
  const collapse = vi.fn();
  const container = document.createElement("div");
  container.style.width = "280px";
  await using screen = await render(
    <CompactBar open={() => undefined} close={collapse}>
      <span className="truncate">A long current step from the structured Todo list</span>
    </CompactBar>,
    { container },
  );
  const hide = screen.getByRole("button", { name: "Collapse compact bar" });
  await expect.element(hide).toBeVisible();
  await userEvent.click(hide);
  expect(collapse).toHaveBeenCalledTimes(1);
});

it("puts the status footer inside the composer after its normal controls", async () => {
  const stack = document.createElement("section");
  stack.dataset.chatComposerStack = "true";
  const composer = document.createElement("div");
  composer.dataset.chatComposerMainSurface = "true";
  const input = document.createElement("textarea");
  const toolbar = document.createElement("div");
  composer.append(input, toolbar);
  stack.append(composer);
  document.body.append(stack);
  using _remove = { [Symbol.dispose]: () => stack.remove() };
  input.focus();
  await using screen = await render(
    <ComposerAnchorPortal threadActive fallback={null}>
      <span data-dock-test="footer" />
    </ComposerAnchorPortal>,
  );
  const footer = stack.querySelector('[data-dock-test="footer"]');
  expect(composer.lastElementChild?.contains(footer)).toBe(true);
  expect(toolbar.nextElementSibling?.contains(footer)).toBe(true);
  expect(document.activeElement).toBe(input);
  await screen.unmount();
  expect(composer.lastElementChild).toBe(toolbar);
});

it("opens task coordination from the footer without opening the side drawer and can reopen it", async () => {
  const openDetails = vi.fn();
  const container = document.createElement("div");
  const anchor = document.createElement("section");
  anchor.style.cssText = "position: fixed; bottom: 16px; left: 16px; width: 320px; height: 110px";
  container.append(anchor);
  document.body.append(container);
  using _remove = { [Symbol.dispose]: () => container.remove() };
  await using screen = await render(
    <CompactBar anchor={anchor} open={openDetails} panel={<p>Verify composer geometry</p>}>
      <span>Task progress</span>
    </CompactBar>,
    { container: anchor },
  );
  const trigger = screen.getByText("Task progress");
  await trigger.click();
  expect(openDetails).not.toHaveBeenCalled();
  const popup = page.getByRole("dialog", { name: "Task coordination" });
  await expect.element(popup.getByText("Verify composer geometry")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(popup).not.toBeInTheDocument();
  await trigger.click();
  await expect.element(popup).toBeVisible();
  await popup.getByRole("button", { name: "Collapse task coordination" }).click();
  await expect.element(popup).not.toBeInTheDocument();
});

function straySeparators(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>('[aria-hidden="true"].opacity-55')).filter(
    (dot) =>
      dot.getClientRects().length > 0 &&
      !(
        dot.nextElementSibling !== null &&
        dot.nextElementSibling.getClientRects().length > 0 &&
        (dot.nextElementSibling.textContent ?? "").trim() !== ""
      ),
  );
}

function trayFixture() {
  const stack = document.createElement("section");
  stack.dataset.chatComposerStack = "true";
  const surface = document.createElement("div");
  surface.dataset.chatComposerMainSurface = "true";
  const tray = document.createElement("div");
  tray.dataset.chatComposerTray = "true";
  stack.append(surface, tray);
  document.body.append(stack);
  return { stack, surface, tray };
}

it("hands the tray's slots to the composer of the same surface, beside the progress trigger rather than inside it", async () => {
  const own = trayFixture();
  const other = trayFixture();
  using _remove = {
    [Symbol.dispose]: () => {
      own.stack.remove();
      other.stack.remove();
    },
  };
  const open = vi.fn(() => undefined);
  const collapse = vi.fn(() => undefined);

  function Tray() {
    return (
      <ComposerAnchorPortal threadActive fallback={null}>
        {(anchor) => (
          <CompactBar
            anchor={anchor}
            open={open}
            close={collapse}
            metrics={<span data-dock-test="metrics">This run: 900 tokens</span>}
          >
            <span data-dock-test="progress">Run 17</span>
          </CompactBar>
        )}
      </ComposerAnchorPortal>
    );
  }
  function Composer({ forSurface }: { readonly forSurface: HTMLElement }) {
    const tray = useComposerTray(forSurface);
    return (
      <>
        <output data-dock-test="composer">
          {JSON.stringify([
            tray.present,
            tray.collapsed,
            tray.slots.context !== null,
            tray.slots.safeRecords !== null,
          ])}
        </output>
        {tray.slots.context === null
          ? null
          : createPortal(
              <button type="button" data-dock-test="meter">
                62%
              </button>,
              tray.slots.context,
            )}
        {tray.slots.safeRecords === null
          ? null
          : createPortal(
              <button type="button" data-dock-test="records">
                3
              </button>,
              tray.slots.safeRecords,
            )}
      </>
    );
  }

  const view = (withTray: boolean) => (
    <>
      {withTray ? <Tray /> : null}
      <Composer forSurface={own.stack} />
      <Composer forSurface={other.stack} />
    </>
  );
  await using screen = await render(view(true));
  const meter = () => own.tray.querySelector<HTMLButtonElement>('[data-dock-test="meter"]');
  await vi.waitFor(() => expect(meter()).not.toBeNull());

  expect(own.surface.querySelector("[data-dock-placement]")).toBeNull();
  expect(own.tray.querySelector('[data-dock-placement="anchored"]')).not.toBeNull();
  expect(meter()!.parentElement!.closest("button")).toBeNull();
  expect(meter()!.parentElement?.dataset.dockTraySlot).toBe("context");
  const bar = own.tray.querySelector<HTMLElement>("[data-custom-dock-compact-bar]")!;
  const order = Array.from(bar.children, (child) => {
    const element = child as HTMLElement;
    return (
      element.dataset.dockTraySlot ?? element.dataset.dockTest ?? element.tagName.toLowerCase()
    );
  });
  expect(order).toEqual(["button", "context", "metrics", "safeRecords", "span"]);
  expect(order.indexOf("context")).toBeGreaterThan(order.indexOf("button"));
  expect(order.indexOf("safeRecords")).toBeLessThan(order.lastIndexOf("span"));

  const outputs = () =>
    Array.from(
      screen.container.querySelectorAll("[data-dock-test='composer']"),
      (node) => node.textContent,
    );
  expect(outputs()).toEqual([
    JSON.stringify([true, false, true, true]),
    JSON.stringify([false, false, false, false]),
  ]);
  expect(other.tray.querySelector("[data-dock-placement]")).toBeNull();

  await userEvent.click(meter()!);
  await userEvent.click(own.tray.querySelector<HTMLElement>('[data-dock-test="records"]')!);
  expect(open).not.toHaveBeenCalled();
  expect(collapse).not.toHaveBeenCalled();
  await own.tray.querySelector<HTMLElement>('[data-dock-test="progress"]')!.click();
  expect(open).toHaveBeenCalledTimes(1);

  await screen.rerender(view(false));
  await vi.waitFor(() => expect(meter()).toBeNull());
  expect(outputs()).toEqual([
    JSON.stringify([false, false, false, false]),
    JSON.stringify([false, false, false, false]),
  ]);
});

it("drops the tray's secondary metrics step by step on a narrow composer, without stray separators or overflow", async () => {
  const styles = document.createElement("style");
  styles.textContent = stylesheet;
  document.head.append(styles);
  using _styles = { [Symbol.dispose]: () => styles.remove() };
  const fixture = makeThreadProjectionFixture();
  const scope = {
    environmentId: EnvironmentId.make("tray-widths"),
    threadId: fixture.thread.id,
  };
  const snapshot = {
    ...deriveDockSnapshot(fixture, scope, DateTime.toEpochMillis(fixture.thread.createdAt), []),
    currentRun: {
      runId: RunId.make("tray-width-run"),
      status: "complete" as const,
      elapsedMs: 1000,
      queueMs: 0,
      waitingUserMs: 0,
      toolMs: 0,
      activeWorkMs: 1000,
      tokenUsage: {
        inputTokens: 2_900_000,
        cachedInputTokens: 2_700_000,
        cacheWriteInputTokens: 0,
        uncachedInputTokens: 200_000,
        outputTokens: 200_000,
        reasoningOutputTokens: null,
      },
      otherUsage: [],
      isLocalCommandOnly: false,
      cacheHitRate: 0.961,
      turnAvgOutputTps: 89,
      activeOutputTps: 89,
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  using _remove = { [Symbol.dispose]: () => container.remove() };
  const collapse = vi.fn(() => undefined);

  function Tray({ width }: { readonly width: number }) {
    return (
      <div style={{ width }}>
        <DockRuntime
          value={{
            environmentId: scope.environmentId,
            snapshot,
            runOrdinal: 9,
            runStartedAtMs: null,
            cwd: undefined,
          }}
        >
          <CompactBar
            open={() => undefined}
            close={collapse}
            metrics={<ComposerStatusMetrics className="hidden @min-[44rem]/dock-bar:inline-flex" />}
          >
            <ComposerStatusProgress />
          </CompactBar>
        </DockRuntime>
      </div>
    );
  }

  const bar = () => document.querySelector<HTMLElement>("[data-custom-dock-compact-bar]")!;
  const close = () => page.getByRole("button", { name: "Collapse compact bar" });
  await using screen = await render(<Tray width={736} />, { container });
  await expect.element(screen.getByText("Run 9")).toBeVisible();
  const metrics = () => screen.getByText("This run: 3.1M tokens", { exact: true });
  await expect.element(metrics()).toBeVisible();
  await expect.element(screen.getByText("Cache hit 96.1%", { exact: true })).toBeVisible();

  for (const width of [560, 448, 360, 280]) {
    await screen.rerender(<Tray width={width} />);
    await expect.element(metrics()).not.toBeVisible();
    expect(bar().innerText).not.toMatch(/This run:|Cache hit/u);
    await expect.element(close()).toBeVisible();
    const box = bar().getBoundingClientRect();
    const closeButton = close().element().getBoundingClientRect();
    expect(closeButton.right).toBeLessThanOrEqual(box.right + 0.5);
    expect(closeButton.left).toBeGreaterThanOrEqual(box.left);
    expect(bar().scrollWidth).toBeLessThanOrEqual(Math.ceil(box.width));
    expect(bar().textContent).toMatch(/Run 9/u);
    expect(straySeparators(bar())).toHaveLength(0);
  }
});

it("fits every tray trigger on a 390px and a 560px composer without overlap, overflow or stray separators", async () => {
  const styles = document.createElement("style");
  styles.textContent = stylesheet;
  document.head.append(styles);
  using _styles = { [Symbol.dispose]: () => styles.remove() };
  const own = trayFixture();
  using _remove = { [Symbol.dispose]: () => own.stack.remove() };
  const sample = threadWithHistory("tray-narrow", 1);
  const scope = {
    environmentId: EnvironmentId.make("tray-narrow"),
    threadId: sample.id,
  };
  const run = {
    ...sample.runs[0]!,
    status: "running" as const,
    completedAt: null,
    requestedAt: DateTime.makeUnsafe(9_000),
    startedAt: DateTime.makeUnsafe(10_000),
    workStartedAt: DateTime.makeUnsafe(10_000),
  };
  const projection = {
    ...makeThreadProjectionFixture(),
    thread: { ...makeThreadProjectionFixture().thread, id: sample.id },
    runs: [run],
    turnItems: [
      {
        ...assistantItem(sample.id, run.id, "tray-narrow-reply", 1, "a".repeat(1200), true),
        startedAt: DateTime.makeUnsafe(10_000),
        updatedAt: DateTime.makeUnsafe(13_000),
        outputTiming: { firstDeltaAtMs: 10_000, lastDeltaAtMs: 13_000 },
      },
    ],
  };
  const atom = Atom.make({ environmentId: scope.environmentId, projection });
  using _details = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(atom);
  const snapshot = deriveDockSnapshot(
    projection as ThreadStructure,
    scope,
    DateTime.toEpochMillis(DateTime.makeUnsafe(13_500)),
    [],
  );
  using _clock = vi.spyOn(Date, "now").mockReturnValue(13_500);
  useSafeDatasetStore.getState().setRecordCount(scope.environmentId, 12);

  function Tray() {
    return (
      <ComposerAnchorPortal threadActive fallback={null}>
        {(anchor) => (
          <CompactBar
            anchor={anchor}
            open={() => undefined}
            close={() => undefined}
            metrics={<ComposerStatusMetrics className="hidden @min-[44rem]/dock-bar:inline-flex" />}
            tools={<PrototypePolicyCapsule scope={scope} />}
          >
            <DockRuntime
              value={{
                environmentId: scope.environmentId,
                snapshot: snapshot,
                runOrdinal: 9,
                runStartedAtMs: null,
                cwd: undefined,
              }}
            >
              <ComposerStatusProgress />
            </DockRuntime>
          </CompactBar>
        )}
      </ComposerAnchorPortal>
    );
  }
  function Composer() {
    const tray = useComposerTray(own.stack);
    return (
      <AppAtomRegistryProvider>
        {tray.slots.context === null
          ? null
          : createPortal(
              <>
                <ComposerContextMeter
                  scope={null}
                  canCompact={false}
                  modelSelection={sample.modelSelection!}
                  providers={[]}
                  onCompact={() => undefined}
                  placement="tray"
                />
                <ComposerOutputRate
                  scope={scope}
                  projection={projection as ThreadStructure}
                  placement="tray"
                />
              </>,
              tray.slots.context,
            )}
        {tray.slots.safeRecords === null
          ? null
          : createPortal(
              <SafeRecordsFooterButton compact environmentId={scope.environmentId} />,
              tray.slots.safeRecords,
            )}
      </AppAtomRegistryProvider>
    );
  }

  const view = () => (
    <>
      <Tray />
      <Composer />
    </>
  );
  await using screen = await render(view());
  const bar = () => document.querySelector<HTMLElement>("[data-custom-dock-compact-bar]")!;
  const visible = (selector: string) =>
    Array.from(bar().querySelectorAll<HTMLElement>(selector)).filter(
      (element) => element.getClientRects().length > 0,
    );
  const expectTrayFits = () => {
    const box = bar().getBoundingClientRect();
    expect(bar().scrollWidth).toBeLessThanOrEqual(Math.ceil(box.width));
    const triggers = [
      ...visible("button"),
      ...visible("[data-composer-output-rate]"),
      ...visible('[data-rate-live-badge="true"]'),
    ]
      .map((element) => element.getBoundingClientRect())
      .toSorted((a, b) => a.left - b.left);
    for (let index = 1; index < triggers.length; index++) {
      expect(triggers[index]!.left).toBeGreaterThanOrEqual(triggers[index - 1]!.right - 0.5);
      expect(triggers[index]!.right).toBeLessThanOrEqual(box.right + 0.5);
    }
    expect(bar().textContent).toMatch(/Run 9/u);
    expect(straySeparators(bar())).toHaveLength(0);
  };
  const resize = async (width: number) => {
    own.stack.style.width = `${width}px`;
    await screen.rerender(view());
  };

  await resize(560);
  await vi.waitFor(() => expect(visible("[data-composer-output-rate]")).toHaveLength(1));
  await vi.waitFor(() => expect(bar().querySelector("[data-rate-visual]")).not.toBeNull());
  expect(visible('[data-safe-records-trigger="tray"]')).toHaveLength(1);
  expect(visible("[data-prototype-policy]")).toHaveLength(1);
  expect(visible('[aria-label="Collapse compact bar"]')).toHaveLength(1);
  expect(visible('[aria-label="Open Custom Dock"]')).toHaveLength(1);
  expect(bar().textContent).toMatch(/Prototypes:/u);
  expectTrayFits();

  await resize(390);
  await vi.waitFor(() => expect(visible("[data-composer-output-rate]")).toHaveLength(0));
  expect(visible('[data-safe-records-trigger="tray"]')).toHaveLength(1);
  expect(visible("[data-prototype-policy]")).toHaveLength(1);
  expect(visible('[aria-label="Collapse compact bar"]')).toHaveLength(1);
  const capsule = bar().querySelector<HTMLElement>("[data-prototype-policy]")!;
  expect(Array.from(capsule.querySelectorAll("span"))).toHaveLength(1);
  expect(capsule.querySelector("span")!.getClientRects().length).toBe(0);
  expectTrayFits();
});
