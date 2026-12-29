import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  APPROVAL_PULL_HANDLE_HEIGHT,
  RATE_DOCK_BOTTOM_REST,
  buildOutputRateDetails,
  createRateTransitionMachine,
  dockRateTarget,
  islandHeroPresentation,
  openIslandOverlay,
  planApprovalDropGeometry,
  planRateMorphGeometry,
  rateDetailContent,
  sheetHeaderSubtitle,
  stepIslandOverlayBack,
  type IslandOverlayState,
} from "@t3tools/client-runtime/state/models";
import type { OutputRateDetails } from "@t3tools/client-runtime/state/models";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import { msg, useMessages, type M } from "gt-react-native";
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, View, useWindowDimensions, type ViewInstance } from "react-native";
import Animated, {
  type DerivedValue,
  ReduceMotion,
  useAnimatedStyle,
  useDerivedValue,
  useReducedMotion,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { cn } from "../../lib/cn";
import { useIslandPlanModel } from "./SessionTaskPlanBar";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import {
  BoltIcon,
  HeroBadge,
  IslandStepRow,
  ProgressRing,
  RateMetricTile,
  RollingRateHeroBar,
  RollingRateText,
  RollingText,
  ShieldIcon,
} from "./IslandPlanVisuals";
import {
  islandEaseOut,
  islandRateMorphWorklet,
  islandSheetTransformWorklet,
} from "./islandWorklets";

export type ApprovalCardWindowBox = {
  readonly top: number;
  readonly bottom: number;
};

const UNSELECTED_RUN_SENTINEL = "__plan_c_no_selected_run__" as RunId;

function withIslandTiming(target: number, baseMs: number, reducedMotion: boolean) {
  "worklet";
  return withTiming(target, {
    duration: reducedMotion ? 0 : baseMs,
    easing: islandEaseOut,
    reduceMotion: ReduceMotion.System,
  });
}

function clampUnit(value: number) {
  "worklet";
  return Math.min(1, Math.max(0, value));
}

export function SessionGlassIslandOverlay(props: {
  readonly threadRef: ScopedThreadRef;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly live: boolean;
  readonly overlay: IslandOverlayState;
  readonly openProgress: DerivedValue<number>;
  readonly onOverlayChange: (next: IslandOverlayState) => void;
  readonly overlayOriginWindowY: number;
  readonly safeBottomInset: number;
  readonly islandCenterWindowY: number | null;
  /** Measured approval card window box bound to `approvalBoxRequestId`. */
  readonly approvalBox: ApprovalCardWindowBox | null;
  readonly approvalBoxRequestId: string | null;
  readonly currentApproval: PendingApproval | null;
}) {
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const openP = props.openProgress;

  // Host size measured via onLayout so split-view / multi-column containers never use full window width.
  const [hostBox, setHostBox] = useState<{ width: number; height: number } | null>(null);
  const hostWidth = hostBox !== null && hostBox.width > 0 ? hostBox.width : windowWidth;
  const hostHeight =
    hostBox !== null && hostBox.height > 0
      ? hostBox.height
      : windowHeight - props.overlayOriginWindowY;
  const containerHeight = Math.max(0, hostHeight);

  const wantsRate = props.overlay.sheetOpen && props.overlay.rateOpen ? 1 : 0;
  // Pure worklet: only local worklet helpers and primitive literals are called on the UI Runtime.
  const rateP = useDerivedValue<number>(() => {
    const gate = wantsRate === 1 && openP.value >= 0.86 ? 1 : 0;
    return withIslandTiming(gate, 340, reducedMotion);
  }, [wantsRate, reducedMotion, openP]);

  const sheetRateOpen = props.overlay.sheetOpen && props.overlay.rateOpen;
  const model = useIslandPlanModel(
    props.projection,
    props.live && props.overlay.sheetOpen,
    props.threadRef.environmentId,
  );
  // approvalRevealOpen is reconciled in ThreadDetailScreen state (cleared on resolve/replace, never
  // merely hidden), so Back navigation never spends a press on an invisible layer.
  const approvalRevealActive = props.overlay.approvalRevealOpen && props.overlay.sheetOpen;
  const dropP = useDerivedValue<number>(
    () => withIslandTiming(approvalRevealActive ? 1 : 0, 360, reducedMotion),
    [approvalRevealActive, reducedMotion],
  );

  const nowMs = useVisibleSecondClock(props.live && sheetRateOpen, (ms) =>
    toServerClock(props.threadRef.environmentId, ms),
  );
  const [rateTransition] = useState(() =>
    createRateTransitionMachine({
      initialOpen: sheetRateOpen,
      reducedMotion: reducedMotion ?? false,
      enterMs: 740,
      exitMs: 360,
      scheduler: {
        setTimeout: (cb, ms) => setTimeout(cb, ms),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      },
    }),
  );
  const reduceMotionFlag = reducedMotion ?? false;
  const subscribeTransition = useCallback(
    (onStoreChange: () => void) => {
      const unsub = rateTransition.subscribe(onStoreChange);
      rateTransition.sync(sheetRateOpen, reduceMotionFlag, openP.value >= 0.86 ? 360 : 740);
      return unsub;
    },
    [rateTransition, sheetRateOpen, reduceMotionFlag, openP],
  );
  const ratePhase = useSyncExternalStore(subscribeTransition, rateTransition.getPhase);
  const rateSettledClosed = !props.overlay.rateOpen && ratePhase === "rest-closed";

  const dockRate = dockRateTarget(model, m);
  // Rate details render ONLY the run selected when rate opened (never another run's rate).
  const selectedRateRunId = props.overlay.rateOpen ? (props.overlay.rateRunId ?? null) : null;
  const [lastRateRunId, setLastRateRunId] = useState<RunId | null>(selectedRateRunId);
  if (selectedRateRunId !== null && selectedRateRunId !== lastRateRunId) {
    setLastRateRunId(selectedRateRunId);
  }
  const effectiveRateRunId = rateSettledClosed
    ? (dockRate.runId ?? model.outputRateRunId ?? lastRateRunId)
    : (selectedRateRunId ?? lastRateRunId ?? dockRate.runId ?? model.outputRateRunId);
  const rateContentActive = sheetRateOpen && ratePhase === "rest-open";
  const dockRateMotionActive =
    props.overlay.sheetOpen && rateSettledClosed && model.cardOutputRateStreaming;
  const details = useRateDetails(
    props.projection,
    effectiveRateRunId ?? UNSELECTED_RUN_SENTINEL,
    props.threadRef.environmentId,
    nowMs,
    m,
  );

  const restingTopLocal = containerHeight * 0.085;
  const sheetHeightPx = containerHeight - restingTopLocal;
  const restingCenterLocal = restingTopLocal + sheetHeightPx / 2;
  const islandCenterLocalY =
    props.islandCenterWindowY !== null
      ? props.islandCenterWindowY - props.overlayOriginWindowY
      : null;
  const islandCenterOffset =
    islandCenterLocalY !== null ? islandCenterLocalY - restingCenterLocal : -sheetHeightPx * 0.3;

  // Approval reveal geometry: only trust the measured box when its requestId matches the revealed request.
  const revealedRequestId = props.overlay.approvalRequestId ?? null;
  const revealBelowWindowLocalY =
    approvalRevealActive &&
    props.approvalBox !== null &&
    revealedRequestId !== null &&
    props.approvalBoxRequestId === revealedRequestId &&
    props.approvalBox.bottom > 0
      ? props.approvalBox.bottom - props.overlayOriginWindowY
      : null;
  const safeBottomLocal = Math.max(
    insets.bottom,
    props.safeBottomInset > 0 && props.safeBottomInset < 80 ? props.safeBottomInset : 0,
  );

  const restingBottom = Math.max(insets.bottom, RATE_DOCK_BOTTOM_REST);
  const dockBottomInset = Math.max(restingBottom + 6, 16);

  const [dockButtonRect, setDockButtonRect] = useState<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  const [anchorTop, setAnchorTop] = useState<number | null>(null);
  const dockBtnRef = useRef<ViewInstance>(null);
  const anchorCardRef = useRef<ViewInstance>(null);
  const sheetRef = useRef<ViewInstance>(null);

  const measureAnchors = () => {
    const sheetNode = sheetRef.current;
    if (sheetNode === null) return;
    const btn = dockBtnRef.current;
    if (btn !== null) {
      btn.measureLayout(
        sheetNode,
        (x: number, y: number, width: number, height: number) => {
          setDockButtonRect({ x, y, width, height });
        },
        () => undefined,
      );
    }
    const card = anchorCardRef.current;
    if (card !== null) {
      card.measureLayout(
        sheetNode,
        (_x: number, y: number) => {
          setAnchorTop(y);
        },
        () => undefined,
      );
    }
  };

  const restingRateRect = useMemo(
    () =>
      planRateMorphGeometry({
        sheetWidth: hostWidth,
        sheetHeight: sheetHeightPx,
        dockBottomInset,
        navHeight: 86,
        anchorTop: anchorTop ?? 0,
        dockButtonRect,
        progress: 1,
      }).dstRect,
    [hostWidth, sheetHeightPx, dockBottomInset, anchorTop, dockButtonRect],
  );

  const backdropStyle = useAnimatedStyle(() => ({
    opacity: clampUnit(openP.value * 1.2) * 0.24 * (1 - clampUnit(dropP.value)),
  }));

  const sheetStyle = useAnimatedStyle(() => {
    const t = islandSheetTransformWorklet(islandCenterOffset, openP.value);
    const drop = planApprovalDropGeometry({
      sheetTop: 0,
      windowHeight: sheetHeightPx,
      safeBottom: safeBottomLocal,
      revealBelowY:
        revealBelowWindowLocalY !== null ? revealBelowWindowLocalY - restingTopLocal : null,
      progress: dropP.value,
      openProgress: openP.value,
    });
    const open = clampUnit(openP.value);
    return {
      transform: [{ translateY: t.translateY + drop.dropPx }, { scale: t.scale }],
      opacity: open <= 0.002 ? 0 : Math.min(1, open * 2.2),
    };
  });

  const contentStyle = useAnimatedStyle(() => ({
    opacity: clampUnit((openP.value - 0.22) / 0.68),
  }));

  const srcX = dockButtonRect?.x ?? 0;
  const srcY = dockButtonRect?.y ?? 0;
  const srcW = dockButtonRect?.width ?? 0;
  const srcH = dockButtonRect?.height ?? 0;
  const resolvedAnchorTop = anchorTop ?? 0;

  const rateSurfaceStyle = useAnimatedStyle(() => {
    const g = islandRateMorphWorklet(
      hostWidth,
      sheetHeightPx,
      dockBottomInset,
      86,
      srcX,
      srcY,
      srcW,
      srcH,
      resolvedAnchorTop,
      rateP.value,
    );
    return {
      opacity: g.visible ? 1 : 0,
      transform: [
        { translateX: g.translateX },
        { translateY: g.translateY },
        { scaleX: g.scaleX },
        { scaleY: g.scaleY },
      ],
    };
  });

  const rateTintStyle = useAnimatedStyle(() => ({ opacity: clampUnit(1 - rateP.value * 2.2) }));
  const rateGlassStyle = useAnimatedStyle(() => ({ opacity: clampUnit(rateP.value * 1.6) }));
  const rateInnerStyle = useAnimatedStyle(() => ({
    opacity: clampUnit((rateP.value - 0.45) / 0.55),
    transform: [{ translateY: (1 - rateP.value) * 14 }],
  }));
  const planContentStyle = useAnimatedStyle(() => ({
    opacity: 1 - 0.88 * rateP.value,
    transform: [{ scale: 1 - 0.03 * rateP.value }],
  }));
  const dockStyle = useAnimatedStyle(() => {
    const dockOpacity = clampUnit(1 - rateP.value * 1.5);
    // Drive pointerEvents directly on the UI thread (Fabric prop) so a fading Dock never takes taps.
    const interactive = openP.value > 0.7 && rateP.value < 0.2 && dropP.value < 0.3;
    return {
      opacity: dockOpacity,
      transform: [{ translateY: (1 - dockOpacity) * 14 }],
      pointerEvents: (interactive ? "box-none" : "none") as "box-none" | "none",
    };
  });

  const pullHandleStyle = useAnimatedStyle(() => {
    const visible = openP.value > 0.95 && dropP.value > 0.5;
    return {
      opacity: visible ? 1 : 0,
      transform: [{ translateY: visible ? 0 : 28 }],
    };
  });

  const handleBackStep = () => {
    props.onOverlayChange(stepIslandOverlayBack(props.overlay).next);
  };

  const subtitle = sheetHeaderSubtitle(model, m);
  const hero = islandHeroPresentation(model, m);
  const rateContent = rateDetailContent({ details, m });

  const currentApprovalId = props.currentApproval?.requestId ?? null;
  const canRevealApproval =
    model.paused &&
    props.currentApproval !== null &&
    currentApprovalId !== null &&
    (props.overlay.approvalRequestId == null ||
      props.overlay.approvalRequestId === currentApprovalId);
  const dockAction = canRevealApproval ? "approval" : "rate";

  return (
    <View
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        setHostBox((prev) =>
          prev !== null && Math.abs(prev.width - width) < 1 && Math.abs(prev.height - height) < 1
            ? prev
            : { width, height },
        );
      }}
      pointerEvents={props.overlay.sheetOpen ? "box-none" : "none"}
      accessibilityElementsHidden={!props.overlay.sheetOpen}
      importantForAccessibility={props.overlay.sheetOpen ? "auto" : "no-hide-descendants"}
      className="absolute inset-0 z-40"
    >
      <Pressable
        pointerEvents={props.overlay.sheetOpen && !approvalRevealActive ? "auto" : "none"}
        accessible={false}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        onPress={handleBackStep}
        className="absolute inset-0"
      >
        <Animated.View
          pointerEvents="none"
          className="absolute inset-0"
          style={[backdropStyle, { backgroundColor: "#0f172a" }]}
        />
      </Pressable>

      <Animated.View
        ref={sheetRef}
        collapsable={false}
        onLayout={measureAnchors}
        pointerEvents={props.overlay.sheetOpen && !approvalRevealActive ? "auto" : "box-none"}
        className="absolute left-0 right-0 overflow-hidden bg-sheet"
        style={[
          {
            top: restingTopLocal,
            height: sheetHeightPx,
            opacity: 0,
            borderTopLeftRadius: 32,
            borderTopRightRadius: 32,
            boxShadow: "0 -12px 48px -12px rgba(15,23,42,0.24)",
          },
          sheetStyle,
        ]}
      >
        <View pointerEvents="none" className="absolute inset-0 bg-card/40" />

        <Animated.View className="flex-1" style={contentStyle} pointerEvents="box-none">
          <View className="items-center pt-2.5 pb-1">
            <View className="h-[5px] w-9 rounded-full bg-foreground/20" />
          </View>

          <View className="flex-row items-center justify-between px-[18px] pt-1 pb-2">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={model.collapseLabel}
              hitSlop={7}
              onPress={handleBackStep}
              className="h-[34px] w-[34px] items-center justify-center rounded-full bg-card shadow-sm active:opacity-60"
            >
              <SymbolView name="xmark" size={13} tintColorClassName="text-foreground" />
            </Pressable>
            <View className="min-w-0 flex-1 items-center px-2">
              <Text numberOfLines={1} className="text-[16px] font-t3-bold text-foreground">
                {model.cardTitle}
              </Text>
              {subtitle !== null ? (
                <Text className="mt-[1px] font-mono text-[11.5px] tabular-nums text-foreground-muted">
                  {subtitle}
                </Text>
              ) : null}
            </View>
            <View className="min-w-[54px] items-end">
              {model.countText !== null ? (
                <View
                  className="flex-row items-center gap-1.5 rounded-full px-2.5 py-1"
                  style={{
                    backgroundColor:
                      model.countTone === "warning"
                        ? "rgba(245,158,11,0.14)"
                        : model.countTone === "success"
                          ? "rgba(34,197,94,0.14)"
                          : "rgba(37,99,235,0.12)",
                  }}
                >
                  <View
                    className="h-1.5 w-1.5 rounded-full"
                    style={{
                      backgroundColor:
                        model.countTone === "warning"
                          ? "#b45309"
                          : model.countTone === "success"
                            ? "#1e8a4f"
                            : "#2456d6",
                    }}
                  />
                  <RollingText
                    text={model.countText}
                    lineHeight={17}
                    textClassName="font-mono text-[11px] font-t3-bold tabular-nums text-foreground"
                  />
                </View>
              ) : null}
            </View>
          </View>

          <Animated.View
            className="flex-1"
            style={planContentStyle}
            pointerEvents={props.overlay.rateOpen ? "none" : "box-none"}
          >
            <ScrollView
              nestedScrollEnabled
              scrollEnabled={!(props.overlay.rateOpen && props.overlay.sheetOpen)}
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{
                paddingBottom: restingBottom + 72,
              }}
            >
              <View
                ref={anchorCardRef}
                collapsable={false}
                onLayout={measureAnchors}
                className="mx-4 mt-1 rounded-[30px] border border-white/40 bg-card px-[18px] pt-[18px] pb-4"
                style={{
                  boxShadow: "0 8px 22px -6px rgba(50,64,120,0.10)",
                }}
              >
                <View className="flex-row items-center gap-[18px]">
                  <View
                    className="items-center justify-center rounded-full"
                    style={{ width: 88, height: 88, backgroundColor: `${hero.ringColorHex}10` }}
                  >
                    <ProgressRing
                      model={model}
                      colorHex={hero.ringColorHex}
                      size={84}
                      strokeWidth={7}
                    />
                  </View>
                  <View className="min-w-0 flex-1">
                    <HeroBadge label={hero.badgeLabel} tone={hero.badgeTone} />
                    {hero.etaText !== null ? (
                      <Text
                        numberOfLines={2}
                        className={cn(
                          "mt-2.5 text-[14px] font-t3-bold leading-[1.35]",
                          model.paused ? "text-adaptive-amber-700-400" : "text-foreground",
                        )}
                      >
                        {hero.etaText}
                      </Text>
                    ) : null}
                    <Text className="mt-1.5 font-mono text-[11px] tabular-nums text-foreground-muted">
                      {barToolsClock(model.footerToolsText, model.elapsedClockText)}
                    </Text>
                  </View>
                </View>

                {model.commandTitle !== null ? (
                  <View className="mt-3.5 flex-row items-center gap-2 rounded-xl bg-foreground/5 px-3 py-2.5">
                    <SymbolView
                      name={{ ios: "terminal", android: "terminal" }}
                      size={12}
                      tintColorClassName="text-foreground-muted"
                    />
                    <Text
                      numberOfLines={1}
                      className="flex-1 font-mono text-[10.5px] text-foreground-muted"
                    >
                      {`${model.commandTitle.prefix}${model.commandTitle.command}${model.commandTitle.suffix}`}
                    </Text>
                  </View>
                ) : null}
              </View>

              <View className="mx-4 mt-4 rounded-[26px] border border-white/40 bg-card px-4 pt-1 pb-2.5">
                <View className="flex-row items-center justify-between py-2">
                  <Text className="text-[13px] font-t3-bold text-foreground">
                    {m(msg`Task coordination`)}
                  </Text>
                  {model.countText !== null ? (
                    <Text className="font-mono text-[11.5px] tabular-nums text-foreground-muted">
                      {model.countText.replace("/", " / ")}
                    </Text>
                  ) : null}
                </View>
                {!model.todoProvided && model.emptyText !== null ? (
                  <Text className="py-3 text-xs text-foreground-muted">{model.emptyText}</Text>
                ) : model.steps.length === 0 ? (
                  <Text className="py-3 text-xs text-foreground-muted">{model.titleText}</Text>
                ) : (
                  model.steps.map((row, index) => (
                    <IslandStepRow
                      key={row.id}
                      label={row.label}
                      rightText={row.rightText}
                      row={row}
                      isLast={index === model.steps.length - 1}
                      animateChecks
                    />
                  ))
                )}
              </View>
            </ScrollView>
          </Animated.View>
        </Animated.View>

        <Animated.View
          pointerEvents={props.overlay.rateOpen && props.overlay.sheetOpen ? "box-none" : "none"}
          accessibilityElementsHidden={!(props.overlay.rateOpen && props.overlay.sheetOpen)}
          importantForAccessibility={
            props.overlay.rateOpen && props.overlay.sheetOpen ? "auto" : "no-hide-descendants"
          }
          className="absolute overflow-hidden bg-sheet"
          style={[
            {
              left: restingRateRect.x,
              top: restingRateRect.y,
              width: restingRateRect.width,
              height: restingRateRect.height,
              borderRadius: 28,
              borderWidth: 0.5,
              borderColor: "rgba(59,130,246,0.14)",
              opacity: 0,
              zIndex: props.overlay.rateOpen && props.overlay.sheetOpen ? 30 : 0,
            },
            rateSurfaceStyle,
          ]}
        >
          <Animated.View className="absolute inset-0" style={rateTintStyle}>
            <View
              className="h-full w-full"
              style={{
                experimental_backgroundImage: "linear-gradient(135deg, #2f6bff 0%, #5b5ef0 100%)",
              }}
            />
          </Animated.View>
          <Animated.View className="absolute inset-0 bg-sheet" style={rateGlassStyle} />
          <Animated.View
            pointerEvents={props.overlay.rateOpen && props.overlay.sheetOpen ? "box-none" : "none"}
            className="flex-1"
            style={rateInnerStyle}
          >
            <View className="flex-row items-center justify-between gap-2 px-[16px] pt-3.5 pb-2">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={m(msg`Back`)}
                hitSlop={10}
                onPress={handleBackStep}
                className="shrink-0 flex-row items-center rounded-full bg-card py-1.5 pl-2 pr-3 shadow-sm active:opacity-60"
              >
                <SymbolView
                  name="chevron.left"
                  size={12}
                  tintColorClassName="text-adaptive-sky-600-400"
                />
                <Text className="ml-0.5 text-[12px] font-t3-bold text-adaptive-sky-600-400">
                  {m(msg`Back`)}
                </Text>
              </Pressable>
              <Text
                numberOfLines={1}
                className="min-w-0 flex-1 text-center text-[12.5px] font-t3-bold text-foreground-muted"
              >
                {details.title}
              </Text>
              {details.isStreaming ? (
                <View
                  className="shrink-0 flex-row items-center gap-1 rounded-full px-2 py-[3px]"
                  style={{ backgroundColor: "rgba(37,99,235,0.1)" }}
                >
                  <View className="h-1.5 w-1.5 rounded-full bg-adaptive-sky-600-400" />
                  <Text className="text-[10.5px] font-t3-bold text-adaptive-sky-600-400">
                    {m(msg`Output rate`)}
                  </Text>
                </View>
              ) : details.isSettled ? (
                <View className="shrink-0 flex-row items-center rounded-full bg-foreground/5 px-2 py-[3px]">
                  <Text className="text-[10.5px] font-t3-bold text-foreground-muted">
                    {m(msg`Settled`)}
                  </Text>
                </View>
              ) : (
                <View className="w-[54px] shrink-0" />
              )}
            </View>

            <ScrollView
              showsVerticalScrollIndicator={false}
              scrollEnabled={props.overlay.rateOpen}
              contentContainerClassName="gap-2.5 px-[16px] pt-1 pb-4"
              nestedScrollEnabled
            >
              <View
                className="rounded-[22px] px-4 py-4"
                style={{
                  backgroundColor: "rgba(59,130,246,0.08)",
                  borderWidth: 0.5,
                  borderColor: "rgba(59,130,246,0.14)",
                }}
              >
                <Text className="text-[12px] font-t3-bold text-adaptive-sky-600-400">
                  {rateContent.heroTitle}
                </Text>
                <View className="mt-1.5 min-h-[46px] flex-row flex-wrap items-center gap-2">
                  {rateContent.heroNumericRate !== null ? (
                    <RollingRateText
                      key={effectiveRateRunId ?? "none"}
                      value={rateContent.heroNumericRate}
                      estimated={rateContent.heroEstimated}
                      animate={rateContentActive && rateContent.heroStreaming}
                      rolling={rateContentActive && rateContent.heroStreaming}
                      size={36}
                      lineHeight={46}
                      textClassName="font-t3-bold text-adaptive-sky-600-400"
                    />
                  ) : (
                    <Text
                      numberOfLines={2}
                      className="shrink-0 text-[36px] font-t3-bold tabular-nums leading-tight text-adaptive-sky-600-400"
                    >
                      {rateContent.heroValue}
                    </Text>
                  )}
                  {rateContent.heroNumericRate !== null && rateContent.heroUnit !== null ? (
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="clip"
                      className="shrink-0 text-[15px] leading-[46px] font-t3-semibold text-foreground-muted"
                    >
                      {rateContent.heroUnit}
                    </Text>
                  ) : null}
                </View>
                <Text className="mt-1 text-[11px] text-foreground-muted">
                  {rateContent.heroCaption}
                </Text>
                {rateContent.heroBarPercent !== null ? (
                  <RollingRateHeroBar
                    percent={rateContent.heroBarPercent}
                    animate={rateContentActive && rateContent.heroStreaming}
                  />
                ) : null}
              </View>

              <View className="flex-row gap-2.5">
                <RateMetricTile
                  title={rateContent.turnAvgTitle}
                  value={rateContent.turnAvgValue}
                  caption={rateContent.turnAvgCaption}
                />
                <RateMetricTile
                  title={rateContent.latestTitle}
                  value={rateContent.latestValue}
                  caption={rateContent.latestCaption}
                />
              </View>

              <View className="gap-2 rounded-[18px] bg-foreground/5 px-3.5 py-3">
                {rateContent.usageRows.map((row) => (
                  <View key={row.label} className="flex-row items-center justify-between gap-2">
                    <Text className="text-[12.5px] text-foreground-secondary">{row.label}</Text>
                    <Text
                      numberOfLines={1}
                      className="font-mono text-[12px] font-t3-semibold text-foreground-muted"
                    >
                      {row.value}
                    </Text>
                  </View>
                ))}
              </View>

              {rateContent.contextTitle !== null && rateContent.contextValue !== null ? (
                <View className="rounded-[18px] bg-foreground/5 px-3.5 py-3">
                  <View className="flex-row items-baseline justify-between gap-2">
                    <Text className="text-[12.5px] font-t3-semibold text-foreground">
                      {rateContent.contextTitle}
                    </Text>
                    {rateContent.contextPercentText !== null ? (
                      <Text className="font-mono text-[12px] font-t3-bold text-adaptive-sky-600-400">
                        {rateContent.contextPercentText}
                      </Text>
                    ) : null}
                  </View>
                  {rateContent.contextPercent !== null ? (
                    <View className="mt-2.5 h-[7px] overflow-hidden rounded-full bg-foreground/10">
                      <View
                        className="h-full rounded-full bg-adaptive-sky-600-400"
                        style={{ width: `${rateContent.contextPercent}%` }}
                      />
                    </View>
                  ) : null}
                  <Text className="mt-2 font-mono text-[11px] text-foreground-muted">
                    {rateContent.contextValue}
                  </Text>
                </View>
              ) : null}

              <Text className="px-1 text-[11px] leading-relaxed text-foreground-muted">
                {rateContent.explanation}
              </Text>
            </ScrollView>
          </Animated.View>
        </Animated.View>

        <Animated.View
          className="absolute left-4 right-4"
          style={[{ bottom: restingBottom, height: 56, zIndex: 20 }, dockStyle]}
        >
          <GlassSurface
            chrome="none"
            className="h-full flex-row items-center justify-between gap-2 rounded-full px-1.5"
            fallbackClassName="border-border"
          >
            <Text
              numberOfLines={1}
              className="min-w-0 flex-1 pl-3 pr-2 font-mono text-[12px] font-t3-semibold tabular-nums text-foreground-secondary"
            >
              {barToolsClock(model.footerToolsText, model.elapsedClockText)}
            </Text>
            <View ref={dockBtnRef} collapsable={false} onLayout={measureAnchors}>
              <Pressable
                disabled={
                  !props.overlay.sheetOpen ||
                  props.overlay.rateOpen ||
                  props.overlay.approvalRevealOpen
                }
                accessibilityRole="button"
                accessibilityLabel={
                  dockAction === "approval"
                    ? (model.approvalActionText ?? model.outputRateActionLabel)
                    : model.outputRateActionLabel
                }
                onPress={() => {
                  if (dockAction === "approval" && currentApprovalId !== null) {
                    props.onOverlayChange(
                      openIslandOverlay("approval", { approvalRequestId: currentApprovalId }),
                    );
                  } else if (dockRate.opensRate) {
                    props.onOverlayChange(openIslandOverlay("rate", { rateRunId: dockRate.runId }));
                  }
                }}
                className="h-[44px] flex-row items-center justify-center gap-1.5 rounded-full px-3.5 active:opacity-80"
                style={{
                  backgroundColor: dockAction === "approval" ? "#f59e0b" : "#2f6bff",
                  minWidth: dockAction === "approval" ? 124 : 128,
                }}
              >
                {dockAction === "approval" ? (
                  <ShieldIcon color="#ffffff" size={13} />
                ) : (
                  <BoltIcon color="#ffffff" size={13} />
                )}
                {dockAction === "approval" ? (
                  <Text
                    numberOfLines={1}
                    className="max-w-[132px] font-mono text-[12px] font-t3-bold text-white"
                  >
                    {model.approvalActionText ?? model.outputRateActionLabel}
                  </Text>
                ) : model.cardOutputRateValue !== null ? (
                  <View className="max-w-[200px] flex-row shrink-0 items-center gap-1">
                    <RollingRateText
                      value={model.cardOutputRateValue}
                      estimated={model.cardOutputRateEstimated}
                      animate={dockRateMotionActive}
                      rolling={dockRateMotionActive}
                      size={12}
                      lineHeight={16}
                      textClassName="font-t3-bold text-white"
                    />
                    <Text numberOfLines={1} className="text-[10px] font-t3-semibold text-white">
                      {"tok/s"}
                    </Text>
                  </View>
                ) : (
                  <Text
                    numberOfLines={1}
                    className="max-w-[132px] font-mono text-[12px] font-t3-bold text-white"
                  >
                    {dockRate.text}
                  </Text>
                )}
              </Pressable>
            </View>
          </GlassSurface>
        </Animated.View>
      </Animated.View>

      <Animated.View
        pointerEvents={approvalRevealActive ? "auto" : "none"}
        className="absolute bottom-0 left-0 right-0 z-50 bg-sheet"
        style={[
          {
            height: APPROVAL_PULL_HANDLE_HEIGHT + insets.bottom,
            paddingBottom: insets.bottom,
            borderTopWidth: 0.5,
            borderTopColor: "rgba(120,120,128,0.2)",
          },
          pullHandleStyle,
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={model.expandLabel}
          onPress={handleBackStep}
          className="h-full items-center justify-center"
        >
          <View className="mb-1 h-[5px] w-9 rounded-full bg-foreground/25" />
          <Text className="text-[10.5px] font-t3-semibold text-adaptive-sky-600-400">
            {model.expandLabel}
          </Text>
        </Pressable>
      </Animated.View>
    </View>
  );
}

function barToolsClock(toolsText: string, clock: string | null): string {
  return clock === null ? toolsText : `${toolsText} · ${clock}`;
}

function useRateDetails(
  projection: OrchestrationV2ThreadProjection,
  runId: RunId,
  environmentId: ScopedThreadRef["environmentId"],
  nowMs: number,
  m: M,
): OutputRateDetails {
  return useMemo(() => {
    return buildOutputRateDetails({
      projection,
      runId,
      nowMs,
      environmentId,
      m,
    });
  }, [projection, runId, environmentId, nowMs, m]);
}
