import type {
  TaskPlanCountTone,
  TaskPlanSegmentTone,
  TaskPlanStatusTone,
  TaskPlanStepRow,
  TaskPlanViewModel,
} from "@t3tools/client-runtime/state/models";
import { View } from "react-native";
import Svg, { Circle } from "react-native-svg";
import { withUniwind } from "uniwind";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

const ThemedSvg = withUniwind(Svg);

const PILL_CLASS: Record<TaskPlanCountTone, string> = {
  info: "bg-adaptive-sky-500-a12-a16 text-adaptive-sky-600-400",
  warning: "bg-adaptive-amber-500-a12-a16 text-adaptive-amber-700-400",
  success: "bg-adaptive-emerald-500-a12-a16 text-adaptive-emerald-600-400",
};

const ACTIVE_DOT_CLASS = {
  now: { halo: "bg-adaptive-sky-500-a12-a16", dot: "bg-adaptive-sky-600-400" },
  now_paused: { halo: "bg-adaptive-amber-500-a12-a16", dot: "bg-adaptive-amber-700-400" },
} as const;

const SEGMENT_FILL_CLASS: Record<TaskPlanSegmentTone, string> = {
  done: "bg-adaptive-emerald-600-400",
  now: "bg-adaptive-sky-600-400",
  waiting: "bg-adaptive-amber-700-400",
  next: "",
};

const RING_ARC_SHARE = 0.62;

/** A static arc, so a working thread's ring never animates. */
export function TaskPlanStatusRing({
  tone,
  size,
}: {
  readonly tone: TaskPlanStatusTone;
  readonly size: 12 | 34;
}) {
  if (tone === "warning" || tone === "success") {
    return (
      <View
        className={cn(
          "h-[34px] w-[34px] shrink-0 items-center justify-center rounded-full border-2",
          tone === "warning" ? "border-warning-foreground/45" : "border-adaptive-emerald-600-400",
        )}
      >
        <Text
          className={cn(
            "text-[13px] font-t3-bold",
            tone === "warning" ? "text-adaptive-amber-700-400" : "text-adaptive-emerald-600-400",
          )}
        >
          {tone === "warning" ? "Ⅱ" : "✓"}
        </Text>
      </View>
    );
  }
  const radius = 15;
  const circumference = 2 * Math.PI * radius;
  return (
    <ThemedSvg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      colorClassName={tone === "working" ? "text-adaptive-sky-600-400" : "text-foreground-muted"}
    >
      <Circle
        cx={18}
        cy={18}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.25}
        strokeWidth={2.5}
      />
      <Circle
        cx={18}
        cy={18}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth={2.5}
        strokeLinecap="round"
        strokeDasharray={`${circumference * RING_ARC_SHARE} ${circumference}`}
        transform="rotate(-90 18 18)"
      />
    </ThemedSvg>
  );
}

function StepDot({ rowKind }: { readonly rowKind: TaskPlanStepRow["rowKind"] }) {
  if (rowKind === "done") {
    return <View className="h-[7px] w-[7px] rounded-full bg-adaptive-emerald-600-400" />;
  }
  if (rowKind === "next") {
    return <View className="h-[7px] w-[7px] rounded-full border border-foreground/40 bg-sheet" />;
  }
  // Two concentric circles make the halo; box shadows and elevation do not render on Android.
  const classes = ACTIVE_DOT_CLASS[rowKind];
  return (
    <View
      className={cn("h-[15px] w-[15px] items-center justify-center rounded-full", classes.halo)}
    >
      <View className={cn("h-[7px] w-[7px] rounded-full", classes.dot)} />
    </View>
  );
}

function StepRow({
  row,
  index,
  total,
}: {
  readonly row: TaskPlanStepRow;
  readonly index: number;
  readonly total: number;
}) {
  const only = total === 1;
  const first = index === 0;
  const last = index === total - 1;
  // The connector starts and ends at the dot centers so it never sticks out past them.
  const connector = only
    ? { display: "none" as const }
    : first
      ? { top: 14, bottom: 0 }
      : last
        ? { top: 0, height: 14 }
        : { top: 0, bottom: 0 };
  const active = row.rowKind === "now" || row.rowKind === "now_paused";
  const barClass =
    row.rowKind === "now_paused" ? "bg-adaptive-amber-700-400" : "bg-adaptive-sky-600-400";
  const labelClass = active
    ? "font-t3-bold text-foreground"
    : row.rowKind === "done"
      ? "text-foreground"
      : "text-foreground-muted";
  const rightClass = active
    ? row.rowKind === "now_paused"
      ? "text-adaptive-amber-700-400"
      : "text-adaptive-sky-600-400"
    : "text-foreground-muted";
  return (
    <View className="relative flex-row items-start gap-2 py-[5px]">
      <View className="absolute left-[6px] w-px bg-border" style={connector} />
      <View className="h-[18px] w-[14px] shrink-0 items-center justify-center">
        <StepDot rowKind={row.rowKind} />
      </View>
      <View className="min-w-0 flex-1">
        <View className="flex-row items-start justify-between gap-2">
          <Text className={cn("min-w-0 text-xs leading-[1.4]", labelClass)}>{row.label}</Text>
          <Text
            className={cn("shrink-0 font-mono text-[11px] leading-[1.4] tabular-nums", rightClass)}
          >
            {row.rightText}
          </Text>
        </View>
        {row.progressPercent !== null ? (
          <View className="mt-1 flex-row items-center gap-2">
            <View className="h-[3px] flex-1 overflow-hidden rounded-full bg-foreground/15">
              <View
                className={cn("h-full rounded-full", barClass)}
                style={{ width: `${row.progressPercent}%` }}
              />
            </View>
            {row.durationText !== null ? (
              <Text className="shrink-0 font-mono text-[10px] text-foreground-muted">
                {row.durationText}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

function SegmentBar({ model }: { readonly model: TaskPlanViewModel }) {
  return (
    <View
      accessibilityRole="progressbar"
      className="mt-1.5 h-1 flex-row gap-[3px]"
      accessibilityValue={{ now: model.percentValue, min: 0, max: 100 }}
    >
      {model.segments.map((segment) => (
        <View
          key={segment.id}
          className={cn(
            "h-1 shrink rounded-full",
            segment.tone === "waiting" ? "bg-adaptive-amber-500-a25-400-a25" : "bg-foreground/15",
          )}
          style={{ flexGrow: segment.flexGrow, flexBasis: 0 }}
        >
          {segment.fillPercent > 0 ? (
            <View
              className={cn("h-full rounded-full", SEGMENT_FILL_CLASS[segment.tone])}
              style={{ width: `${segment.fillPercent}%` }}
            />
          ) : null}
        </View>
      ))}
    </View>
  );
}

function TaskPlanStatusRow({ model }: { readonly model: TaskPlanViewModel }) {
  return (
    <View className="flex-row items-start gap-2.5">
      <TaskPlanStatusRing tone={model.statusTone} size={34} />
      <View className="min-w-0 flex-1">
        <Text className="text-[13px] font-t3-bold leading-[1.4] text-foreground">
          {model.commandTitle !== null ? (
            <>
              {model.commandTitle.prefix}
              <Text className="font-mono">{model.commandTitle.command}</Text>
              {model.commandTitle.suffix}
            </>
          ) : (
            model.titleText
          )}
        </Text>
        {model.segments.length > 0 ? (
          <>
            <SegmentBar model={model} />
            <View className="mt-1 flex-row items-baseline justify-between gap-2">
              <Text
                className={cn(
                  "text-[10px]",
                  model.paused ? "text-adaptive-amber-700-400" : "text-foreground-muted",
                )}
              >
                {model.etaText}
              </Text>
              <Text className="font-mono text-[11px] font-t3-bold tabular-nums text-foreground">
                {model.percentText}
              </Text>
            </View>
          </>
        ) : null}
      </View>
      {model.cardOutputRateText === null ? null : (
        <Text
          className={cn(
            "shrink-0 font-mono text-xs tabular-nums",
            model.cardOutputRateEstimated ? "text-adaptive-sky-600-400" : "text-foreground-muted",
          )}
        >
          {model.cardOutputRateText}
        </Text>
      )}
    </View>
  );
}

function TaskPlanFooter({
  model,
  onApproval,
}: {
  readonly model: TaskPlanViewModel;
  readonly onApproval: () => void;
}) {
  return (
    <View className="mt-2 flex-row items-baseline justify-between gap-2 border-t border-border pt-2">
      <Text className="font-mono text-[11px] tabular-nums text-foreground-muted">
        {model.footerToolsText}
      </Text>
      {model.approvalActionText !== null ? (
        <Text
          accessibilityRole="button"
          onPress={onApproval}
          className="text-[11px] font-t3-semibold text-primary-text"
        >
          {`${model.approvalActionText} ›`}
        </Text>
      ) : model.footerElapsedText !== null ? (
        <Text className="font-mono text-[11px] tabular-nums text-foreground-muted">
          {model.footerElapsedText}
        </Text>
      ) : null}
    </View>
  );
}

/** The task coordination card's body; every string and number comes from `model`. */
export function SessionTaskPlanCard({
  model,
  onApproval,
}: {
  readonly model: TaskPlanViewModel;
  readonly onApproval: () => void;
}) {
  return (
    <View className="gap-2">
      <TaskPlanStatusRow model={model} />
      {!model.todoProvided && model.emptyText !== null ? (
        <Text className="text-xs text-foreground-muted">{model.emptyText}</Text>
      ) : (
        <View className="mt-0.5">
          {model.steps.map((row, index) => (
            <StepRow key={row.id} row={row} index={index} total={model.steps.length} />
          ))}
        </View>
      )}
      <TaskPlanFooter model={model} onApproval={onApproval} />
    </View>
  );
}

export function TaskPlanCountPill({ model }: { readonly model: TaskPlanViewModel }) {
  if (model.countText === null) return null;
  return (
    <Text
      className={cn(
        "rounded-full px-1.5 py-0.5 font-mono text-[10px] font-t3-bold leading-[1.2] tabular-nums",
        PILL_CLASS[model.countTone],
      )}
    >
      {model.countText}
    </Text>
  );
}
