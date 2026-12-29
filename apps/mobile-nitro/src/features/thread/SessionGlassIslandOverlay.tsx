import {
  APPROVAL_PULL_HANDLE_HEIGHT,
  RATE_DOCK_BOTTOM_REST,
  buildOutputRateDetails,
  createRateTransitionMachine,
  dockRateTarget,
  islandHeroPresentation,
  islandOverlayRateRunId,
  openIslandOverlay,
  planApprovalDropGeometry,
  planIslandSheetTransform,
  planRateMorphGeometry,
  planRateMorphTransform,
  rateDetailContent,
  sheetHeaderSubtitle,
  stepIslandOverlayBack,
  type IslandOverlayState,
  type IslandRect,
  type OutputRateDetails,
} from "@t3tools/client-runtime/state/models";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import { msg } from "gt-i18n";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AnimationCurve,
  Keyboard,
  ScrollView,
  ScrollViewContent,
  Text,
  View,
  type Animator,
  type ViewRef,
  useKeyboardInset,
} from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";
import { isReduceMotionEnabled } from "../../ui/uikit.ts";
import {
  IslandBadge,
  IslandProgressRing,
  IslandRateHeroBar,
  IslandRateMetricTile,
  IslandRollingRateText,
  IslandRollingText,
  IslandStepRowView,
} from "./IslandMotionVisuals.tsx";
import { useIslandPlanModel } from "./SessionTaskPlanBar.tsx";
import { useScreenSize } from "./embedWidth.ts";
import { useServerNowMs } from "../../lib/useSecondClock.ts";
import type { M } from "gt-i18n";

export type NitroApprovalBox = {
  readonly top: number;
  readonly bottom: number;
};

type ApprovalCardWindowBox = NitroApprovalBox;

const UNSELECTED_RUN_SENTINEL = "__plan_c_no_selected_run__" as RunId;

const MemoStepRow = memo(function MemoStepRow(props: {
  readonly row: Parameters<typeof IslandStepRowView>[0]["row"];
  readonly isLast: boolean;
}) {
  return <IslandStepRowView row={props.row} isLast={props.isLast} />;
});

const MemoPlanBody = memo(function MemoPlanBody(props: {
  readonly model: ReturnType<typeof useIslandPlanModel>;
  readonly m: ReturnType<typeof useMessages>;
}) {
  const theme = useTheme();
  const { model, m } = props;
  const hero = islandHeroPresentation(model, m);
  return (
    <>
      <View
        layout={{
          marginLeft: 16,
          marginRight: 16,
          marginTop: 4,
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 18,
          paddingBottom: 16,
          borderWidth: 0.5,
        }}
        style={{
          background: colorWithAlpha(theme.card, 0.94),
          cornerRadius: 30,
          borderColor: colorWithAlpha(theme.border, 0.5),
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 18 }}>
          <View
            layout={{ width: 88, height: 88, alignItems: "center", justifyContent: "center" }}
            style={{ background: colorWithAlpha(hero.ringColorHex, 0.1), cornerRadius: 44 }}
          >
            <IslandProgressRing model={model} color={hero.ringColorHex} size={84} />
          </View>
          <View layout={{ flex: 1, minWidth: 0 }}>
            <IslandBadge label={hero.badgeLabel} tone={hero.badgeTone} />
            {hero.etaText !== null ? (
              <View layout={{ marginTop: 10 }}>
                <Text
                  fontSize={14}
                  fontWeight="bold"
                  color={model.paused ? "#b45309" : theme.foreground}
                  numberOfLines={2}
                >
                  {hero.etaText}
                </Text>
              </View>
            ) : null}
            <View layout={{ marginTop: 6 }}>
              <Text fontSize={11} fontWeight="medium" color={theme.muted} numberOfLines={1}>
                {model.footerToolsText}
                {model.elapsedClockText !== null ? ` · ${model.elapsedClockText}` : ""}
              </Text>
            </View>
          </View>
        </View>
        {model.commandTitle !== null ? (
          <View
            layout={{
              marginTop: 14,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingLeft: 12,
              paddingRight: 12,
              paddingTop: 10,
              paddingBottom: 10,
            }}
            style={{
              background: colorWithAlpha(theme.foreground, 0.05),
              cornerRadius: 12,
            }}
          >
            <Text
              fontSize={10.5}
              color={theme.muted}
              numberOfLines={1}
              layout={{ flex: 1, minWidth: 0 }}
            >
              {`${model.commandTitle.prefix}${model.commandTitle.command}${model.commandTitle.suffix}`}
            </Text>
          </View>
        ) : null}
      </View>

      <View
        layout={{
          marginLeft: 16,
          marginRight: 16,
          marginTop: 14,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 4,
          paddingBottom: 10,
          borderWidth: 0.5,
        }}
        style={{
          background: colorWithAlpha(theme.card, 0.94),
          cornerRadius: 26,
          borderColor: colorWithAlpha(theme.border, 0.5),
        }}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingTop: 8,
            paddingBottom: 8,
          }}
        >
          <Text fontSize={13} fontWeight="bold" color={theme.foreground}>
            {m(msg`Task coordination`)}
          </Text>
          {model.countText !== null ? (
            <IslandRollingText
              text={model.countText.replace("/", " / ")}
              size={11.5}
              color={theme.muted}
              lineHeight={18}
            />
          ) : null}
        </View>
        {!model.todoProvided && model.emptyText !== null ? (
          <Text fontSize={12} color={theme.muted} layout={{ paddingTop: 10, paddingBottom: 10 }}>
            {model.emptyText}
          </Text>
        ) : model.steps.length === 0 ? (
          <Text fontSize={12} color={theme.muted} layout={{ paddingTop: 10, paddingBottom: 10 }}>
            {model.titleText}
          </Text>
        ) : (
          model.steps.map((row, index) => (
            <MemoStepRow key={row.id} row={row} isLast={index === model.steps.length - 1} />
          ))
        )}
      </View>
    </>
  );
});

function useRateDetails(
  projection: OrchestrationV2ThreadProjection,
  runId: RunId,
  environmentId: ScopedThreadRef["environmentId"],
  nowMs: number,
  m: M,
): OutputRateDetails {
  return useMemo(
    () => buildOutputRateDetails({ projection, runId, nowMs, environmentId, m }),
    [projection, runId, environmentId, nowMs, m],
  );
}

const MemoRateContent = memo(function MemoRateContent(props: {
  readonly details: OutputRateDetails;
  readonly rateRunId: string | null;
  readonly active: boolean;
  readonly onBack: () => void;
  readonly m: ReturnType<typeof useMessages>;
}) {
  const theme = useTheme();
  const { details, m } = props;
  const rateContent = rateDetailContent({ details, m });
  return (
    <View layout={{ flex: 1 }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 14,
          paddingBottom: 8,
        }}
      >
        <Pressable
          onPress={props.onBack}
          accessibilityTitle={m(msg`Back`)}
          layout={{
            height: 40,
            justifyContent: "center",
            paddingLeft: 10,
            paddingRight: 10,
          }}
          style={{ background: theme.card, cornerRadius: 16 }}
        >
          <Text fontSize={12} fontWeight="bold" color="#2563eb">
            {m(msg`Back`)}
          </Text>
        </Pressable>
        <Text
          fontSize={12.5}
          fontWeight="bold"
          color={theme.muted}
          textAlign="center"
          layout={{ flex: 1, minWidth: 0 }}
          numberOfLines={1}
        >
          {details.title}
        </Text>
        {details.isStreaming ? (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingLeft: 8,
              paddingRight: 8,
              paddingTop: 3,
              paddingBottom: 3,
            }}
            style={{ background: "rgba(37,99,235,0.1)", cornerRadius: 12 }}
          >
            <View
              layout={{ width: 6, height: 6 }}
              style={{ background: "#2563eb", cornerRadius: 3 }}
            />
            <Text fontSize={10.5} fontWeight="bold" color="#2563eb">
              {m(msg`Output rate`)}
            </Text>
          </View>
        ) : details.isSettled ? (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              paddingLeft: 8,
              paddingRight: 8,
              paddingTop: 3,
              paddingBottom: 3,
            }}
            style={{ background: colorWithAlpha(theme.muted, 0.1), cornerRadius: 12 }}
          >
            <Text fontSize={10.5} fontWeight="bold" color={theme.muted}>
              {m(msg`Settled`)}
            </Text>
          </View>
        ) : (
          <View layout={{ minWidth: 54 }} />
        )}
      </View>

      <ScrollView showsVerticalScrollIndicator={false} layout={{ flex: 1, width: "100%" }}>
        <ScrollViewContent
          layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 24 }}
        >
          <View
            layout={{ padding: 16, borderWidth: 0.5 }}
            style={{
              background: "rgba(59,130,246,0.08)",
              borderColor: "rgba(59,130,246,0.14)",
              cornerRadius: 22,
            }}
          >
            <Text fontSize={12} fontWeight="bold" color="#2563eb">
              {rateContent.heroTitle}
            </Text>
            <View
              layout={{
                marginTop: 6,
                minHeight: 44,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                flexWrap: "wrap",
              }}
            >
              {rateContent.heroNumericRate !== null ? (
                <IslandRollingRateText
                  key={props.rateRunId ?? "none"}
                  value={rateContent.heroNumericRate}
                  estimated={rateContent.heroEstimated}
                  size={32}
                  lineHeight={40}
                  weight="bold"
                  color="#2563eb"
                  animate={props.active && rateContent.heroStreaming}
                  rolling={props.active && rateContent.heroStreaming}
                />
              ) : (
                <Text
                  fontSize={32}
                  fontWeight="bold"
                  color="#2563eb"
                  numberOfLines={2}
                  layout={{ flexShrink: 0 }}
                >
                  {rateContent.heroValue}
                </Text>
              )}
              {rateContent.heroNumericRate !== null && rateContent.heroUnit !== null ? (
                <Text
                  fontSize={14}
                  lineHeight={40}
                  fontWeight="semibold"
                  color={theme.muted}
                  numberOfLines={1}
                  ellipsizeMode="clip"
                  iosRenderer="core-text"
                  layout={{ flexShrink: 0 }}
                >
                  {rateContent.heroUnit}
                </Text>
              ) : null}
            </View>
            <Text fontSize={11} color={theme.muted} layout={{ marginTop: 4 }}>
              {rateContent.heroCaption}
            </Text>
            {rateContent.heroBarPercent !== null ? (
              <IslandRateHeroBar
                percent={rateContent.heroBarPercent}
                animate={props.active && rateContent.heroStreaming}
              />
            ) : null}
          </View>

          <View layout={{ flexDirection: "row", gap: 10, marginTop: 10 }}>
            <IslandRateMetricTile
              title={rateContent.turnAvgTitle}
              value={rateContent.turnAvgValue}
              caption={rateContent.turnAvgCaption}
            />
            <IslandRateMetricTile
              title={rateContent.latestTitle}
              value={rateContent.latestValue}
              caption={rateContent.latestCaption}
            />
          </View>

          <View
            layout={{ marginTop: 10, gap: 8, padding: 14 }}
            style={{ background: colorWithAlpha(theme.foreground, 0.05), cornerRadius: 18 }}
          >
            {rateContent.usageRows.map((row) => (
              <View
                key={row.label}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text fontSize={12.5} color={theme.muted} numberOfLines={1}>
                  {row.label}
                </Text>
                <Text
                  fontSize={12}
                  fontWeight="semibold"
                  color={theme.secondary}
                  numberOfLines={1}
                  layout={{ flexShrink: 1 }}
                >
                  {row.value}
                </Text>
              </View>
            ))}
          </View>

          {rateContent.contextTitle !== null && rateContent.contextValue !== null ? (
            <View
              layout={{ marginTop: 10, padding: 14 }}
              style={{ background: colorWithAlpha(theme.foreground, 0.05), cornerRadius: 18 }}
            >
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <Text fontSize={12.5} fontWeight="semibold" color={theme.foreground}>
                  {rateContent.contextTitle}
                </Text>
                {rateContent.contextPercentText !== null ? (
                  <Text fontSize={12} fontWeight="bold" color="#2563eb">
                    {rateContent.contextPercentText}
                  </Text>
                ) : null}
              </View>
              {rateContent.contextPercent !== null ? (
                <View
                  layout={{ marginTop: 10, height: 7, overflow: "hidden" }}
                  style={{ background: "rgba(120,120,128,0.15)", cornerRadius: 4 }}
                >
                  <View
                    layout={{ width: `${rateContent.contextPercent}%`, height: "100%" }}
                    style={{ background: "#2f6bff", cornerRadius: 4 }}
                  />
                </View>
              ) : null}
              <Text fontSize={11} color={theme.muted} layout={{ marginTop: 8 }}>
                {rateContent.contextValue}
              </Text>
            </View>
          ) : null}
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
});

/**
 * Plan C sheet: opens above the keyboard, renders only the selected run's rate and reveals only the
 * approval request bound to `approvalRevealOpen`. Rate morph waits for sheet open progress >= 0.86.
 */
export function SessionGlassIslandOverlay(props: {
  readonly threadRef: ScopedThreadRef;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly live: boolean;
  readonly overlay: IslandOverlayState;
  readonly onOverlayChange: (next: IslandOverlayState) => void;
  /** Reads the CURRENTLY DISPLAYED approval card's window box for `requestId` (null if absent). */
  readonly getApprovalBoxForRequest: (requestId: string) => ApprovalCardWindowBox | null;
  readonly currentApproval: PendingApproval | null;
  readonly safeBottomInset: number;
  readonly islandCenterWindowY: number | null;
  readonly updateIslandVisibility: (
    opacity: number,
    translateY: number,
    interactive: boolean,
  ) => void;
}) {
  const { updateIslandVisibility, getApprovalBoxForRequest, safeBottomInset, islandCenterWindowY } =
    props;
  const {
    sheetOpen,
    rateOpen,
    approvalRevealOpen,
    approvalRequestId: rawApprovalRequestId,
  } = props.overlay;
  const approvalRequestId = rawApprovalRequestId ?? null;
  const theme = useTheme();
  const m = useMessages();
  const keyboardInset = useKeyboardInset();
  const screenSize = useScreenSize();
  const reduceMotion = isReduceMotionEnabled();

  useEffect(() => {
    if (!props.overlay.sheetOpen) return;
    void Keyboard.dismiss({ animated: true });
  }, [props.overlay.sheetOpen]);

  const model = useIslandPlanModel(
    props.projection,
    props.live && props.overlay.sheetOpen,
    props.threadRef.environmentId,
  );
  const nowMs = useServerNowMs(
    props.threadRef.environmentId,
    props.live && props.overlay.sheetOpen && props.overlay.rateOpen,
  );
  const [rateTransition] = useState(() =>
    createRateTransitionMachine({
      initialOpen: rateOpen && sheetOpen,
      reducedMotion: reduceMotion,
      enterMs: 420,
      exitMs: 340,
      scheduler: {
        setTimeout: (cb, ms) => setTimeout(cb, ms),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      },
    }),
  );
  const transitionActive = rateOpen && sheetOpen;
  const subscribeTransition = useCallback(
    (onStoreChange: () => void) => {
      const unsub = rateTransition.subscribe(onStoreChange);
      rateTransition.sync(transitionActive, reduceMotion);
      return unsub;
    },
    [rateTransition, transitionActive, reduceMotion],
  );
  const ratePhase = useSyncExternalStore(subscribeTransition, rateTransition.getPhase);
  const rateSettledClosed = !rateOpen && ratePhase === "rest-closed";
  const dockRate = dockRateTarget(model, m);
  const selectedRateRunId = islandOverlayRateRunId(props.overlay);
  const [lastRateRunId, setLastRateRunId] = useState<RunId | null>(selectedRateRunId);
  if (selectedRateRunId !== null && selectedRateRunId !== lastRateRunId) {
    setLastRateRunId(selectedRateRunId);
  }
  const effectiveRateRunId = rateSettledClosed
    ? (dockRate.runId ?? model.outputRateRunId ?? lastRateRunId)
    : (selectedRateRunId ?? lastRateRunId ?? dockRate.runId ?? model.outputRateRunId);
  const details = useRateDetails(
    props.projection,
    effectiveRateRunId ?? UNSELECTED_RUN_SENTINEL,
    props.threadRef.environmentId,
    nowMs,
    m,
  );

  const rootRef = useRef<ViewRef | null>(null);
  const sheetRef = useRef<ViewRef | null>(null);
  const contentRef = useRef<ViewRef | null>(null);
  const backdropRef = useRef<ViewRef | null>(null);
  const rateSurfaceRef = useRef<ViewRef | null>(null);
  const rateInnerRef = useRef<ViewRef | null>(null);
  const rateTintRef = useRef<ViewRef | null>(null);
  const rateGlassRef = useRef<ViewRef | null>(null);
  const planContentRef = useRef<ViewRef | null>(null);
  const dockRef = useRef<ViewRef | null>(null);
  const dockBtnRef = useRef<ViewRef | null>(null);
  const pullHandleRef = useRef<ViewRef | null>(null);

  const hostWidth = Math.max(1, screenSize.width);
  const hostHeight = Math.max(1, screenSize.height);
  const restingTopLocal = hostHeight * 0.085;
  const sheetHeightPx = Math.max(0, hostHeight - restingTopLocal);
  const restingBottomOffset = Math.max(
    RATE_DOCK_BOTTOM_REST + Math.max(safeBottomInset, keyboardInset, 8),
    keyboardInset + 12,
  );

  const rateMorphTarget = useMemo(
    () =>
      planRateMorphGeometry({
        sheetWidth: hostWidth,
        sheetHeight: sheetHeightPx,
        dockBottomInset: restingBottomOffset,
        navHeight: 86,
        anchorTop: 86,
        dockButtonRect: null,
        progress: 1,
      }),
    [hostWidth, sheetHeightPx, restingBottomOffset],
  );
  const dstRect = rateMorphTarget.dstRect;

  const rateSurfaceLayout = useMemo(
    () => ({
      position: "absolute" as const,
      left: dstRect.x,
      top: dstRect.y,
      width: dstRect.width,
      height: dstRect.height,
      overflow: "hidden" as const,
      borderWidth: 0.5,
    }),
    [dstRect],
  );
  const rateSurfaceStyle = useMemo(
    () => ({
      cornerRadius: 28,
      borderColor: colorWithAlpha(theme.border, 0.5),
      opacity: 0,
    }),
    [theme.border],
  );

  const hostMetricsRef = useRef({ originWindowY: 0, width: hostWidth, height: hostHeight });
  const progressRef = useRef({ open: 0, drop: 0 });
  const wantsApproval = approvalRevealOpen && sheetOpen;

  useLayoutEffect(() => {
    const frame = rootRef.current?.getFrameInWindow();
    if (frame !== undefined && frame.height > 0 && frame.width > 0) {
      hostMetricsRef.current = { originWindowY: frame.y, width: frame.width, height: frame.height };
    } else {
      hostMetricsRef.current = { originWindowY: 0, width: hostWidth, height: hostHeight };
    }

    const draw = () => {
      const metrics = hostMetricsRef.current;
      const cur = progressRef.current;
      const safeBottom = Math.max(safeBottomInset, keyboardInset, 8);
      const localRestingTop = metrics.height * 0.085;
      const localSheetHeight = Math.max(0, metrics.height - localRestingTop);
      const restingCenterLocal = localRestingTop + localSheetHeight / 2;

      const sheet = sheetRef.current;
      const islandLocalY =
        islandCenterWindowY !== null ? islandCenterWindowY - metrics.originWindowY : null;
      const islandCenterOffset =
        islandLocalY !== null ? islandLocalY - restingCenterLocal : -localSheetHeight * 0.3;
      const t = planIslandSheetTransform({
        islandCenterOffsetY: islandCenterOffset,
        progress: cur.open,
      });

      let revealBelowLocalY: number | null = null;
      if (wantsApproval && approvalRequestId !== null) {
        const box = getApprovalBoxForRequest(approvalRequestId);
        const boxLocalY =
          box !== null ? box.bottom - metrics.originWindowY - localRestingTop : null;
        if (boxLocalY !== null && boxLocalY > 0) revealBelowLocalY = boxLocalY;
      }
      const drop = planApprovalDropGeometry({
        sheetTop: 0,
        windowHeight: localSheetHeight,
        safeBottom,
        revealBelowY: revealBelowLocalY,
        progress: cur.drop,
        openProgress: cur.open,
      });
      if (sheet !== null) {
        sheet.setTranslation(0, t.translateY + drop.dropPx, 0);
        sheet.setScale(t.scale, t.scale, 1);
        sheet.opacity = cur.open <= 0.002 ? 0 : Math.min(1, cur.open * 2.2);
      }
      updateIslandVisibility(
        t.islandOpacity,
        cur.open <= 0.002 ? 0 : (1 - cur.open) * 14,
        !sheetOpen && cur.open <= 0.002,
      );
      if (contentRef.current !== null) {
        contentRef.current.opacity = t.contentOpacity;
        contentRef.current.isUserInteractionEnabled = cur.open > 0.7;
      }
      if (backdropRef.current !== null) {
        backdropRef.current.opacity = 0.24 * t.backdropOpacity * (1 - cur.drop);
      }
      if (pullHandleRef.current !== null) {
        const show = drop.pullHandleVisible;
        pullHandleRef.current.opacity = show ? 1 : 0;
        pullHandleRef.current.isUserInteractionEnabled = show;
        pullHandleRef.current.setTranslation(0, show ? 0 : 28, 0);
      }
      if (rootRef.current !== null) {
        rootRef.current.isUserInteractionEnabled = cur.open > 0.01 || wantsApproval;
      }
    };

    let raf = 0;
    let cancelled = false;
    let lastTime = Date.now();

    const tick = () => {
      if (cancelled) return;
      const now = Date.now();
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;
      const cur = progressRef.current;
      const targetOpen = sheetOpen ? 1 : 0;
      const targetDrop = targetOpen === 1 && wantsApproval ? 1 : 0;

      const stepValue = (value: number, target: number, seconds: number): number => {
        if (reduceMotion || Math.abs(target - value) < 0.0015) return target;
        const alpha = 1 - Math.exp(-dt / seconds);
        const next = value + (target - value) * alpha;
        return Math.abs(target - next) < 0.0015 ? target : next;
      };

      cur.open = stepValue(cur.open, targetOpen, 0.085);
      cur.drop = stepValue(cur.drop, targetDrop, 0.07);
      draw();

      const settled = cur.open === targetOpen && cur.drop === targetDrop;
      if (!settled) raf = requestAnimationFrame(tick);
    };

    draw();
    raf = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [
    sheetOpen,
    approvalRequestId,
    safeBottomInset,
    islandCenterWindowY,
    getApprovalBoxForRequest,
    wantsApproval,
    reduceMotion,
    keyboardInset,
    hostWidth,
    hostHeight,
    updateIslandVisibility,
  ]);

  useLayoutEffect(() => () => updateIslandVisibility(1, 0, true), [updateIslandVisibility]);

  const rateAnimatorRef = useRef<Animator | null>(null);
  const rateHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rateAnimGenRef = useRef(0);
  const rateHiddenRef = useRef(true);
  const rateSourceRectRef = useRef(rateMorphTarget.srcRect);
  const restingDockRectRef = useRef<IslandRect | null>(null);
  const rateContentActive = rateOpen && sheetOpen && ratePhase === "rest-open";
  const rateActiveRef = useRef(rateOpen && sheetOpen);

  useLayoutEffect(() => {
    rateActiveRef.current = rateOpen && sheetOpen;
  }, [rateOpen, sheetOpen]);

  useLayoutEffect(() => {
    const applyPlanRestPose = () => {
      if (rateTintRef.current !== null) rateTintRef.current.opacity = 1;
      if (rateGlassRef.current !== null) rateGlassRef.current.opacity = 0;
      if (rateInnerRef.current !== null) {
        rateInnerRef.current.opacity = 0;
        rateInnerRef.current.setTranslation(0, 14, 0);
      }
      if (planContentRef.current !== null) {
        planContentRef.current.opacity = 1;
        planContentRef.current.setScale(1, 1, 1);
        planContentRef.current.isUserInteractionEnabled = true;
      }
      if (dockRef.current !== null) {
        dockRef.current.opacity = 1;
        dockRef.current.setTranslation(0, 0, 0);
        dockRef.current.isUserInteractionEnabled = true;
      }
    };
    const stopPreviousAnimator = () => {
      const prev = rateAnimatorRef.current;
      rateAnimatorRef.current = null;
      if (prev !== null) {
        try {
          prev.stopAnimation(true);
        } catch {
          void 0;
        }
      }
    };

    rateAnimGenRef.current += 1;
    const gen = rateAnimGenRef.current;
    if (rateHideTimerRef.current !== null) {
      clearTimeout(rateHideTimerRef.current);
      rateHideTimerRef.current = null;
    }
    stopPreviousAnimator();

    const surface = rateSurfaceRef.current;
    if (!sheetOpen) {
      if (surface !== null) {
        surface.isUserInteractionEnabled = false;
        surface.setHidden(true);
        surface.opacity = 0;
      }
      rateHiddenRef.current = true;
      applyPlanRestPose();
      return;
    }
    if (surface === null) {
      if (!rateOpen) {
        rateHiddenRef.current = true;
        applyPlanRestPose();
      }
      return;
    }
    const dstRect = rateMorphTarget.dstRect;

    const sheet = sheetRef.current;
    const btn = dockBtnRef.current;
    const sheetW =
      sheet !== null && sheet.getFrame().width > 0 ? sheet.getFrame().width : hostWidth;
    const sheetH =
      sheet !== null && sheet.getFrame().height > 0 ? sheet.getFrame().height : sheetHeightPx;
    const btnLayout = btn?.getFrame();
    const btnW = btnLayout !== undefined && btnLayout.width > 0 ? btnLayout.width : 150;
    const btnH = btnLayout !== undefined && btnLayout.height > 0 ? btnLayout.height : 44;
    const layoutSrcRect: IslandRect = {
      x: Math.max(16, sheetW - 20 - btnW),
      y: Math.max(0, sheetH - restingBottomOffset - 56 + (56 - btnH) / 2),
      width: btnW,
      height: btnH,
    };
    if (!rateOpen) {
      restingDockRectRef.current = layoutSrcRect;
      rateSourceRectRef.current = layoutSrcRect;
    }
    const srcRect =
      rateOpen && restingDockRectRef.current === null
        ? layoutSrcRect
        : (restingDockRectRef.current ?? rateSourceRectRef.current);
    const from = planRateMorphTransform({ srcRect, dstRect, progress: 0 });
    const inner = rateInnerRef.current;
    const tint = rateTintRef.current;
    const glass = rateGlassRef.current;
    const planContent = planContentRef.current;
    const dock = dockRef.current;

    if (rateOpen) {
      if (rateHiddenRef.current) {
        surface.setHidden(false);
        surface.opacity = 1;
        surface.setTranslation(from.fromTranslateX, from.fromTranslateY, 0);
        surface.setScale(from.fromScaleX, from.fromScaleY, 1);
        if (tint !== null) tint.opacity = 1;
        if (glass !== null) glass.opacity = 0;
        if (inner !== null) {
          inner.opacity = 0;
          inner.setTranslation(0, 14, 0);
        }
        rateHiddenRef.current = false;
      }
      surface.isUserInteractionEnabled = true;
      if (dock !== null) dock.isUserInteractionEnabled = false;
      if (planContent !== null) planContent.isUserInteractionEnabled = false;

      if (reduceMotion) {
        surface.setTranslation(0, 0, 0);
        surface.setScale(1, 1, 1);
        surface.opacity = 1;
        if (tint !== null) tint.opacity = 0;
        if (glass !== null) glass.opacity = 1;
        if (inner !== null) {
          inner.opacity = 1;
          inner.setTranslation(0, 0, 0);
        }
        if (planContent !== null) {
          planContent.opacity = 0.12;
          planContent.setScale(0.97, 0.97, 1);
        }
        if (dock !== null) {
          dock.opacity = 0;
          dock.setTranslation(0, 14, 0);
        }
        return;
      }

      const delaySeconds = progressRef.current.open >= 0.9 ? 0 : 0.08;
      const animator = surface.animateSpring(0.32, 0.92, () => {
        surface.setTranslation(0, 0, 0);
        surface.setScale(1, 1, 1);
        surface.opacity = 1;
        if (tint !== null) tint.opacity = 0;
        if (glass !== null) glass.opacity = 1;
        if (inner !== null) {
          inner.opacity = 1;
          inner.setTranslation(0, 0, 0);
        }
        if (planContent !== null) {
          planContent.opacity = 0.12;
          planContent.setScale(0.97, 0.97, 1);
        }
        if (dock !== null) {
          dock.opacity = 0;
          dock.setTranslation(0, 14, 0);
        }
      });
      rateAnimatorRef.current = animator;
      if (delaySeconds > 0) animator.startAnimation(delaySeconds);
      else animator.startAnimation();
      return;
    }

    surface.isUserInteractionEnabled = false;
    if (dock !== null) dock.isUserInteractionEnabled = true;
    if (planContent !== null) planContent.isUserInteractionEnabled = true;

    if (reduceMotion || rateHiddenRef.current) {
      surface.setTranslation(from.fromTranslateX, from.fromTranslateY, 0);
      surface.setScale(from.fromScaleX, from.fromScaleY, 1);
      surface.opacity = 0;
      surface.setHidden(true);
      rateHiddenRef.current = true;
      applyPlanRestPose();
      return;
    }

    const closeAnimator = surface.animate(0.22, AnimationCurve.EaseOut, () => {
      surface.setTranslation(from.fromTranslateX, from.fromTranslateY, 0);
      surface.setScale(from.fromScaleX, from.fromScaleY, 1);
      surface.opacity = 0;
      if (tint !== null) tint.opacity = 1;
      if (glass !== null) glass.opacity = 0;
      if (inner !== null) {
        inner.opacity = 0;
        inner.setTranslation(0, 14, 0);
      }
      if (planContent !== null) {
        planContent.opacity = 1;
        planContent.setScale(1, 1, 1);
      }
      if (dock !== null) {
        dock.opacity = 1;
        dock.setTranslation(0, 0, 0);
      }
    });
    rateAnimatorRef.current = closeAnimator;
    closeAnimator.startAnimation();
    rateHideTimerRef.current = setTimeout(() => {
      rateHideTimerRef.current = null;
      if (rateAnimGenRef.current !== gen || rateActiveRef.current) return;
      try {
        closeAnimator.stopAnimation(true);
      } catch {
        void 0;
      }
      surface.setTranslation(from.fromTranslateX, from.fromTranslateY, 0);
      surface.setScale(from.fromScaleX, from.fromScaleY, 1);
      surface.opacity = 0;
      surface.setHidden(true);
      surface.isUserInteractionEnabled = false;
      applyPlanRestPose();
      rateHiddenRef.current = true;
    }, 260);
  }, [
    sheetOpen,
    rateOpen,
    reduceMotion,
    rateMorphTarget,
    hostWidth,
    sheetHeightPx,
    restingBottomOffset,
  ]);

  useEffect(
    () => () => {
      rateAnimGenRef.current += 1;
      if (rateHideTimerRef.current !== null) clearTimeout(rateHideTimerRef.current);
      const prev = rateAnimatorRef.current;
      rateAnimatorRef.current = null;
      if (prev !== null) {
        try {
          prev.stopAnimation(true);
        } catch {
          void 0;
        }
      }
    },
    [],
  );

  const handleBackStep = () => {
    props.onOverlayChange(stepIslandOverlayBack(props.overlay).next);
  };

  const subtitle = sheetHeaderSubtitle(model, m);
  const currentApprovalId = props.currentApproval?.requestId ?? null;
  const canRevealApproval =
    model.paused &&
    props.currentApproval !== null &&
    currentApprovalId !== null &&
    (props.overlay.approvalRequestId == null ||
      props.overlay.approvalRequestId === currentApprovalId);
  const dockAction = canRevealApproval ? "approval" : "rate";
  const dockDisabled =
    !props.overlay.sheetOpen || props.overlay.rateOpen || props.overlay.approvalRevealOpen;
  const dockRateMotionActive =
    props.overlay.sheetOpen && rateSettledClosed && model.cardOutputRateStreaming;

  return (
    <View
      ref={rootRef}
      layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, overflow: "hidden" }}
      isUserInteractionEnabled={false}
    >
      {props.overlay.approvalRevealOpen ? null : (
        <Pressable
          onPress={handleBackStep}
          accessibilityTitle={model.collapseLabel}
          disabled={!props.overlay.sheetOpen}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        >
          <View
            ref={backdropRef}
            layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
            style={{ background: "#0f172a", opacity: 0 }}
          />
        </Pressable>
      )}

      <View
        ref={sheetRef}
        layout={{
          position: "absolute",
          top: "8.5%",
          left: 0,
          right: 0,
          bottom: 0,
          overflow: "hidden",
        }}
        style={{
          background: colorWithAlpha(theme.screen, 0.97),
          cornerRadius: 28,
        }}
      >
        <View ref={contentRef} layout={{ flex: 1 }} style={{ opacity: 0 }}>
          <View layout={{ alignItems: "center", paddingTop: 10, paddingBottom: 4 }}>
            <View
              layout={{ width: 36, height: 5 }}
              style={{ background: "rgba(120,120,128,0.28)", cornerRadius: 3 }}
            />
          </View>

          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 4,
              paddingBottom: 8,
            }}
          >
            <Pressable
              onPress={handleBackStep}
              accessibilityTitle={model.collapseLabel}
              layout={{ width: 34, height: 34, alignItems: "center", justifyContent: "center" }}
              style={{ background: theme.card, cornerRadius: 17 }}
            >
              <Text fontSize={16} fontWeight="bold" color={theme.muted}>
                ✕
              </Text>
            </Pressable>
            <View
              layout={{
                flex: 1,
                minWidth: 0,
                alignItems: "center",
                paddingLeft: 8,
                paddingRight: 8,
              }}
            >
              <Text fontSize={16} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
                {model.cardTitle}
              </Text>
              {subtitle !== null ? (
                <Text
                  fontSize={11.5}
                  fontWeight="medium"
                  color={theme.muted}
                  numberOfLines={1}
                  layout={{ marginTop: 1 }}
                >
                  {subtitle}
                </Text>
              ) : null}
            </View>
            <View layout={{ minWidth: 54, alignItems: "flex-end" }}>
              {model.countText !== null ? (
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingLeft: 10,
                    paddingRight: 10,
                    paddingTop: 2,
                    paddingBottom: 2,
                  }}
                  style={{ background: "rgba(37,99,235,0.1)", cornerRadius: 14 }}
                >
                  <View
                    layout={{ width: 6, height: 6 }}
                    style={{ background: "#2456d6", cornerRadius: 3 }}
                  />
                  <IslandRollingText
                    text={model.countText}
                    size={11}
                    weight="bold"
                    color="#2456d6"
                    lineHeight={17}
                  />
                </View>
              ) : null}
            </View>
          </View>

          <View
            ref={planContentRef}
            layout={{ flex: 1 }}
            isUserInteractionEnabled={!props.overlay.rateOpen}
          >
            <ScrollView showsVerticalScrollIndicator={false} layout={{ flex: 1, width: "100%" }}>
              <ScrollViewContent layout={{ paddingBottom: 120 }}>
                <MemoPlanBody model={model} m={m} />
              </ScrollViewContent>
            </ScrollView>
          </View>
        </View>

        {props.overlay.sheetOpen || props.overlay.rateOpen ? (
          <View
            ref={rateSurfaceRef}
            layout={rateSurfaceLayout}
            style={rateSurfaceStyle}
            isUserInteractionEnabled={false}
          >
            <View
              ref={rateTintRef}
              layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
              style={{ opacity: 1 }}
            >
              <View layout={{ flex: 1 }} style={{ background: "#4f6bf5" }} />
            </View>
            <View
              ref={rateGlassRef}
              layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
              style={{ background: theme.screen, opacity: 0 }}
            />
            <View ref={rateInnerRef} layout={{ flex: 1 }} style={{ opacity: 0 }}>
              <MemoRateContent
                details={details}
                rateRunId={effectiveRateRunId}
                active={rateContentActive}
                m={m}
                onBack={handleBackStep}
              />
            </View>
          </View>
        ) : null}

        <View
          ref={dockRef}
          layout={{
            position: "absolute",
            left: 16,
            right: 16,
            bottom: restingBottomOffset,
            height: 56,
            borderWidth: 0.5,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingLeft: 4,
            paddingRight: 4,
          }}
          style={{
            background: colorWithAlpha(theme.card, 0.94),
            cornerRadius: 28,
            borderColor: colorWithAlpha(theme.border, 0.5),
          }}
        >
          <Text
            fontSize={12}
            fontWeight="semibold"
            color={theme.secondary}
            numberOfLines={1}
            layout={{ flex: 1, minWidth: 0, marginLeft: 12, marginRight: 8 }}
          >
            {model.footerToolsText}
            {model.elapsedClockText !== null ? ` · ${model.elapsedClockText}` : ""}
          </Text>
          <View ref={dockBtnRef} layout={{ flexShrink: 0 }}>
            <Pressable
              disabled={dockDisabled}
              onPress={() => {
                if (dockDisabled) return;
                if (dockAction === "approval" && currentApprovalId !== null) {
                  props.onOverlayChange(
                    openIslandOverlay("approval", { approvalRequestId: currentApprovalId }),
                  );
                } else if (dockRate.opensRate) {
                  props.onOverlayChange(openIslandOverlay("rate", { rateRunId: dockRate.runId }));
                }
              }}
              accessibilityTitle={
                dockAction === "approval"
                  ? (model.approvalActionText ?? model.outputRateActionLabel)
                  : model.outputRateActionLabel
              }
              layout={{
                height: 44,
                minWidth: dockAction === "approval" ? 124 : 128,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                paddingLeft: 14,
                paddingRight: 14,
              }}
              style={{
                background: dockAction === "approval" ? "#f59e0b" : "#2f6bff",
                cornerRadius: 22,
              }}
            >
              {dockAction === "approval" ? (
                <Text fontSize={12} fontWeight="bold" color="#ffffff" numberOfLines={1}>
                  {model.approvalActionText ?? model.outputRateActionLabel}
                </Text>
              ) : model.cardOutputRateValue !== null ? (
                <View
                  layout={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 }}
                >
                  <IslandRollingRateText
                    value={model.cardOutputRateValue}
                    estimated={model.cardOutputRateEstimated}
                    animate={dockRateMotionActive}
                    rolling={dockRateMotionActive}
                    size={12}
                    lineHeight={16}
                    weight="bold"
                    color="#ffffff"
                  />
                  <Text
                    fontSize={10}
                    fontWeight="semibold"
                    color="#ffffff"
                    numberOfLines={1}
                    ellipsizeMode="clip"
                    iosRenderer="core-text"
                    layout={{ flexShrink: 0 }}
                  >
                    {"tok/s"}
                  </Text>
                </View>
              ) : (
                <Text fontSize={12} fontWeight="bold" color="#ffffff" numberOfLines={1}>
                  {dockRate.text}
                </Text>
              )}
            </Pressable>
          </View>
        </View>
      </View>

      <View
        ref={pullHandleRef}
        layout={{
          position: "absolute",
          bottom: 0,
          left: 0,
          right: 0,
          height:
            APPROVAL_PULL_HANDLE_HEIGHT +
            Math.max(props.safeBottomInset, keyboardInset > 0 ? 0 : props.safeBottomInset),
          paddingBottom: props.safeBottomInset,
          borderWidth: 0.5,
          alignItems: "center",
          justifyContent: "center",
        }}
        style={{
          background: theme.screen,
          borderColor: colorWithAlpha(theme.border, 0.5),
          opacity: 0,
        }}
        isUserInteractionEnabled={false}
      >
        <Pressable
          onPress={handleBackStep}
          accessibilityTitle={model.expandLabel}
          layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
        >
          <View
            layout={{ width: 36, height: 5, marginBottom: 4 }}
            style={{ background: "rgba(120,120,128,0.28)", cornerRadius: 3 }}
          />
          <Text fontSize={10.5} fontWeight="semibold" color="#2563eb">
            {model.expandLabel}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
