import type {
  TaskPlanCountTone,
  TaskPlanSegmentTone,
  TaskPlanStatusTone,
  TaskPlanStepRow,
  TaskPlanViewModel,
} from "@t3tools/client-runtime/state/models";
import { type FontAsset, Text, View } from "nitro-ui-renderer";

import { useAppearanceTypography } from "../../ui/fonts.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { colorWithAlpha, useTheme } from "../../ui/theme.ts";

type Tone = { readonly info: string; readonly success: string; readonly warning: string };
type Weight = "medium" | "semibold" | "bold";

function useTone(): Tone {
  const theme = useTheme();
  return { info: theme.working, success: theme.done, warning: theme.warning };
}

function useMonoFont(): { readonly font?: FontAsset } {
  const mono = useAppearanceTypography().monoFont;
  return mono === undefined ? {} : { font: mono };
}

export function MonoText(props: {
  readonly children: string;
  readonly size: number;
  readonly color: string;
  readonly weight?: Weight;
}) {
  const mono = useMonoFont();
  return (
    <Text
      {...mono}
      fontSize={props.size}
      color={props.color}
      {...(props.weight === undefined ? {} : { fontWeight: props.weight })}
      layout={{ flexShrink: 0 }}
    >
      {props.children}
    </Text>
  );
}

const PILL_TONE: Record<TaskPlanCountTone, (tone: Tone) => string> = {
  info: (tone) => tone.info,
  warning: (tone) => tone.warning,
  success: (tone) => tone.success,
};

/** A still ring in the status tone; nothing in it animates. */
export function StatusRing({
  tone,
  size,
}: {
  readonly tone: TaskPlanStatusTone;
  readonly size: number;
}) {
  const theme = useTheme();
  const colors = useTone();
  const ringColor =
    tone === "warning"
      ? colors.warning
      : tone === "success"
        ? colors.success
        : tone === "working"
          ? colors.info
          : theme.muted;
  const glyph = tone === "warning" ? "Ⅱ" : tone === "success" ? "✓" : null;
  return (
    <View
      layout={{
        width: size,
        height: size,
        flexShrink: 0,
        borderWidth: 2,
        alignItems: "center",
        justifyContent: "center",
      }}
      style={{ borderColor: ringColor, cornerRadius: size / 2 }}
    >
      {glyph === null ? null : (
        <Text fontSize={13} fontWeight="bold" color={ringColor}>
          {glyph}
        </Text>
      )}
    </View>
  );
}

function StepDot({ rowKind }: { readonly rowKind: TaskPlanStepRow["rowKind"] }) {
  const theme = useTheme();
  const tone = useTone();
  if (rowKind === "done") {
    return (
      <View
        layout={{ width: 7, height: 7 }}
        style={{ background: tone.success, cornerRadius: 4 }}
      />
    );
  }
  if (rowKind === "next") {
    return (
      <View
        layout={{ width: 7, height: 7, borderWidth: 1 }}
        style={{
          background: theme.sheet,
          cornerRadius: 4,
          borderColor: colorWithAlpha(theme.foreground, 0.4),
        }}
      />
    );
  }
  // Two concentric circles make the halo; elevation shadows are not a glow on Android.
  const active = rowKind === "now_paused" ? tone.warning : tone.info;
  const halo = rowKind === "now_paused" ? colorWithAlpha(active, 0.2) : theme.workingHalo;
  return (
    <View
      layout={{ width: 15, height: 15, alignItems: "center", justifyContent: "center" }}
      style={{ background: halo, cornerRadius: 8 }}
    >
      <View layout={{ width: 7, height: 7 }} style={{ background: active, cornerRadius: 4 }} />
    </View>
  );
}

const DOT_CENTER = 14;

function StepRow({
  row,
  index,
  total,
}: {
  readonly row: TaskPlanStepRow;
  readonly index: number;
  readonly total: number;
}) {
  const theme = useTheme();
  const tone = useTone();
  const only = total === 1;
  const first = index === 0;
  const last = index === total - 1;
  // The connector starts and ends at the dot centers so it never sticks out past them.
  const connector = only
    ? null
    : first
      ? { position: "absolute" as const, left: 6, top: DOT_CENTER, bottom: 0 }
      : last
        ? { position: "absolute" as const, left: 6, top: 0, height: DOT_CENTER }
        : { position: "absolute" as const, left: 6, top: 0, bottom: 0 };
  const active = row.rowKind === "now" || row.rowKind === "now_paused";
  const barColor = row.rowKind === "now_paused" ? tone.warning : tone.info;
  const labelColor = row.rowKind === "next" ? theme.muted : theme.foreground;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 8,
        paddingTop: 5,
        paddingBottom: 5,
      }}
    >
      {connector === null ? null : <View layout={connector} style={{ background: theme.border }} />}
      <View
        layout={{
          width: 14,
          height: 18,
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <StepDot rowKind={row.rowKind} />
      </View>
      <View layout={{ flex: 1, minWidth: 0 }}>
        <View
          layout={{
            flexDirection: "row",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <Text
            fontSize={12}
            color={labelColor}
            {...(active ? { fontWeight: "semibold" as const } : {})}
            numberOfLines={0}
            layout={{ flex: 1, minWidth: 0 }}
          >
            {row.label}
          </Text>
          <MonoText size={11} color={active ? barColor : theme.muted}>
            {row.rightText}
          </MonoText>
        </View>
        {row.progressPercent === null ? null : (
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 4 }}>
            <View
              layout={{ flex: 1, minWidth: 0, height: 3, overflow: "hidden" }}
              style={{ background: colorWithAlpha(theme.foreground, 0.15), cornerRadius: 2 }}
            >
              <View
                layout={{ width: `${row.progressPercent}%`, height: 3 }}
                style={{ background: barColor, cornerRadius: 2 }}
              />
            </View>
            {row.durationText === null ? null : (
              <MonoText size={10} color={theme.muted}>
                {row.durationText}
              </MonoText>
            )}
          </View>
        )}
      </View>
    </View>
  );
}

const SEGMENT_TONE: Record<TaskPlanSegmentTone, (tone: Tone) => string | null> = {
  done: (tone) => tone.success,
  now: (tone) => tone.info,
  waiting: (tone) => tone.warning,
  next: () => null,
};

function SegmentBar({ model }: { readonly model: TaskPlanViewModel }) {
  const theme = useTheme();
  const tone = useTone();
  return (
    <View layout={{ flexDirection: "row", height: 4, gap: 3, marginTop: 6 }}>
      {model.segments.map((segment) => {
        const fill = SEGMENT_TONE[segment.tone](tone);
        return (
          <View
            key={segment.id}
            layout={{
              flexGrow: segment.flexGrow,
              flexShrink: 1,
              height: 4,
              overflow: "hidden",
            }}
            style={{
              background:
                segment.tone === "waiting"
                  ? colorWithAlpha(tone.warning, 0.2)
                  : colorWithAlpha(theme.foreground, 0.16),
              cornerRadius: 2,
            }}
          >
            {fill === null || segment.fillPercent === 0 ? null : (
              <View
                layout={{ width: `${segment.fillPercent}%`, height: 4 }}
                style={{ background: fill, cornerRadius: 2 }}
              />
            )}
          </View>
        );
      })}
    </View>
  );
}

/** The running command in monospace, wrapped by the sentence around it in its own order. */
function TitleText({ model }: { readonly model: TaskPlanViewModel }) {
  const theme = useTheme();
  const mono = useMonoFont();
  const command = model.commandTitle;
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end" }}>
      <Text fontSize={13} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
        {command === null ? model.titleText : command.prefix}
      </Text>
      {command === null ? null : (
        <>
          <Text {...mono} fontSize={13} fontWeight="bold" color={theme.foreground}>
            {command.command}
          </Text>
          <Text fontSize={13} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
            {command.suffix}
          </Text>
        </>
      )}
    </View>
  );
}

function StatusRow({ model }: { readonly model: TaskPlanViewModel }) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
      <StatusRing tone={model.statusTone} size={34} />
      <View layout={{ flex: 1, minWidth: 0 }}>
        <TitleText model={model} />
        {model.segments.length === 0 ? null : (
          <>
            <SegmentBar model={model} />
            <View
              layout={{
                flexDirection: "row",
                alignItems: "baseline",
                justifyContent: "space-between",
                gap: 8,
                marginTop: 4,
              }}
            >
              {model.etaText === null ? null : (
                <Text fontSize={10} color={model.paused ? theme.warning : theme.muted}>
                  {model.etaText}
                </Text>
              )}
              {model.percentText === null ? null : (
                <MonoText size={11} color={theme.foreground} weight="bold">
                  {model.percentText}
                </MonoText>
              )}
            </View>
          </>
        )}
      </View>
      {model.cardOutputRateText === null ? null : (
        <MonoText size={12} color={model.cardOutputRateEstimated ? theme.working : theme.muted}>
          {model.cardOutputRateText}
        </MonoText>
      )}
    </View>
  );
}

function Footer({
  model,
  onApproval,
}: {
  readonly model: TaskPlanViewModel;
  readonly onApproval: () => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ marginTop: 8, gap: 8 }}>
      <View layout={{ height: 1 }} style={{ background: theme.border }} />
      <View
        layout={{
          flexDirection: "row",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <MonoText size={11} color={theme.muted}>
          {model.footerToolsText}
        </MonoText>
        {model.approvalActionText !== null ? (
          <Pressable
            onPress={onApproval}
            accessibilityTitle={model.approvalActionText}
            layout={{ flexShrink: 0 }}
          >
            <Text fontSize={11} fontWeight="semibold" color={theme.primaryText}>
              {`${model.approvalActionText} ›`}
            </Text>
          </Pressable>
        ) : model.footerElapsedText === null ? null : (
          <MonoText size={11} color={theme.muted}>
            {model.footerElapsedText}
          </MonoText>
        )}
      </View>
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
  const theme = useTheme();
  return (
    <View layout={{ gap: 8 }}>
      <StatusRow model={model} />
      {!model.todoProvided && model.emptyText !== null ? (
        <Text fontSize={12} color={theme.muted}>
          {model.emptyText}
        </Text>
      ) : (
        <View layout={{ marginTop: 2 }}>
          {model.steps.map((row, index) => (
            <StepRow key={row.id} row={row} index={index} total={model.steps.length} />
          ))}
        </View>
      )}
      <Footer model={model} onApproval={onApproval} />
    </View>
  );
}

export function TaskPlanCountPill({ model }: { readonly model: TaskPlanViewModel }) {
  const tone = useTone();
  if (model.countText === null) return null;
  const color = PILL_TONE[model.countTone](tone);
  return (
    <View
      layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
      style={{ background: colorWithAlpha(color, 0.15), cornerRadius: 999 }}
    >
      <MonoText size={10} color={color} weight="bold">
        {model.countText}
      </MonoText>
    </View>
  );
}
