import type { HomeProjectScope } from "@t3tools/client-runtime/state/home-project-scopes";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  THREAD_LIST_SETTLED_PAGE_COUNT,
  resolveThreadListSnoozeMenuSelection,
  resolveThreadListSnoozePresets,
  type HomeCardDivider,
  type HomeCardPlacement,
  type HomeThreadCounts,
  type HomeThreadFilter,
  type ProjectFolderDot,
  type ThreadListGroupHeading,
} from "@t3tools/client-runtime/state/thread-list";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import {
  threadGroupPinnable,
  type ThreadGroupDestination,
} from "@t3tools/client-runtime/state/thread-groups";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { flattenThemeColor, themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg, plural, part } from "gt-i18n";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import type { DetailRoutes } from "../../routes.ts";
import { Platform } from "nitro-ui-core";
import { useRef, type ReactNode } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { ContextMenu, type MenuEntry } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay, type MenuItem } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { colorWithAlpha, useTheme, type Theme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { ThreadGroupIcon, ThreadGroupTint } from "./ThreadGroupEditSheet.tsx";
import {
  chooseNewThreadInGroup,
  runThreadGroupHeadingAction,
  startNewThreadInGroup,
  ungroupThreadGroup,
} from "./threadGroupActions.ts";
import { chooseCustomSnooze } from "./threadListActions.ts";

const SHELF_LABELS = {
  working: msg({ context: "thread list section" })`Working`,
  snoozed: msg({ context: "thread list section" })`Snoozed`,
  settled: msg({ context: "thread list section" })`Settled`,
} as const;

// apps/mobile's sidebar pane: an 8 pt list gutter plus 0.75 rem (10.5 pt) of row padding.
const SIDEBAR_EDGE_INSET = 18.5;
export const SHELF_MIN_HEIGHT = 32;

/** apps/mobile's ThreadListShelfHeader: a label, the shelf's count, and a disclosure chevron. */
export function ShelfHeader(props: {
  readonly kind: keyof typeof SHELF_LABELS;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  /** On the split view's drawer surface, where apps/mobile uses the drawer's own roles. */
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const color = props.sidebarPane === true ? theme.drawerForegroundMuted : theme.muted;
  return (
    <Pressable
      onPress={props.onToggle}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: SHELF_MIN_HEIGHT,
        paddingLeft: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Text
        fontSize={13}
        fontWeight="medium"
        color={color}
        numberOfLines={1}
        iosRenderer="core-text"
        layout={{ flex: 1 }}
      >
        {m(SHELF_LABELS[props.kind])}
      </Text>
      <Text fontSize={13} color={color}>
        {String(props.count)}
      </Text>
      <Icon name={props.expanded ? "chevron.down" : "chevron.right"} size={12} color={color} />
    </Pressable>
  );
}

const FOLDER_DOT_COLOR: Record<ProjectFolderDot, (theme: Theme) => string> = {
  attention: (theme) => theme.warningForeground,
  failed: (theme) => theme.danger,
  unread: (theme) => theme.online,
  working: (theme) => theme.working,
};

const GROUP_MENU_ACTION_IDS = {
  newThread: "group:new-thread",
  edit: "group:edit",
  ungroup: "group:ungroup",
  pin: "group:pin",
  settle: "group:settle",
  wake: "group:wake",
  snooze: "group:snooze",
  snoozeCustom: "snooze:custom",
} as const;
const GROUP_HEADER_MIN_HEIGHT = Platform.OS === "android" ? 48 : 44;
const GROUP_CHEVRON_LAYOUT = { width: 20, alignItems: "flex-start" as const };
const GROUP_TITLE_LAYOUT = { flex: 1 } as const;
const GROUP_DOT_LAYOUT = { width: 6, height: 6 } as const;
const GROUP_WAKE_LAYOUT = { flexDirection: "row" as const, alignItems: "center" as const, gap: 4 };
const GROUP_PR_LAYOUT = { flexDirection: "row" as const, alignItems: "center" as const, gap: 2 };
const GROUP_COUNT_LAYOUT = { minWidth: 12 } as const;
const GROUP_OVERFLOW_LAYOUT = {
  width: GROUP_HEADER_MIN_HEIGHT,
  height: GROUP_HEADER_MIN_HEIGHT,
  alignItems: "center" as const,
  justifyContent: "center" as const,
};
const GROUP_PRESSABLE_LAYOUT = {
  minHeight: GROUP_HEADER_MIN_HEIGHT,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 8,
  paddingRight: 4,
};

/**
 * apps/mobile's ThreadListGroupHeader: toggles a group's rows, and long press or ⋯ pins, settles,
 * snoozes or edits it.
 */
export function ThreadGroupHeader(props: {
  readonly heading: ThreadListGroupHeading;
  readonly sharedWakeLabelText: string | undefined;
  /** Every machine under the heading lets this connection change its threads. */
  readonly canEdit: boolean;
  /** Every machine under the heading supports pinning and lets this connection change threads. */
  readonly canPin: boolean;
  /** Every machine under the heading supports settling and lets this connection triage. */
  readonly canSettle: boolean;
  /** Every machine under the heading supports snoozing and lets this connection triage. */
  readonly canSnooze: boolean;
  /** The snooze presets of the heading's first machine. */
  readonly snoozePresetSettings: ReadonlyArray<SnoozePresetSetting> | undefined;
  /** The projects and machines a new thread in the group can start in. */
  readonly newThreadDestinations: ReadonlyArray<ThreadGroupDestination>;
  readonly onToggle: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { heading } = props;
  const sidebarPane = props.sidebarPane === true;
  const titleColor = sidebarPane ? theme.drawerForeground : theme.foreground;
  const mutedColor = sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  const inactiveNameColor = flattenThemeColor(themeColorWithAlpha(titleColor, 0.25), mutedColor);
  const countLabel = `${heading.count}${heading.partial ? "+" : ""}`;
  const pullRequestLabel = `${heading.pullRequestCount}${heading.partial ? "+" : ""}`;
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const settled = heading.section === "settled";
  const snoozed = heading.section === "snoozed";
  const pinned = heading.section === "pinned";
  const snoozeTitle = m(msg("Snooze group"));
  const customSnoozeTitle = m(msg({ context: "custom snooze time" })`Custom…`);
  // Resolved when the long-press menu opens, so the presets' times are current there.
  const shownSnoozePresets = useRef<ReturnType<typeof resolveThreadListSnoozePresets>>([]);
  const newThreadTitle = m(msg("New thread in group"));
  const leadingEntries: ReadonlyArray<MenuEntry> = [
    ...(threadGroupPinnable(heading.section)
      ? [
          {
            id: GROUP_MENU_ACTION_IDS.pin,
            title: pinned ? m(msg("Unpin group")) : m(msg("Pin group")),
            systemImage: pinned ? "pin.slash" : "pin",
            disabled: !props.canPin,
          },
        ]
      : []),
    {
      id: GROUP_MENU_ACTION_IDS.settle,
      title: settled ? m(msg("Reopen group")) : m(msg("Settle group")),
      systemImage: settled ? "arrow.uturn.backward" : "checkmark",
      disabled: !props.canSettle,
    },
  ];
  const editEntries: ReadonlyArray<MenuEntry> = [
    {
      id: GROUP_MENU_ACTION_IDS.edit,
      title: m(msg("Edit group")),
      systemImage: "pencil",
      disabled: !props.canEdit,
    },
    {
      id: GROUP_MENU_ACTION_IDS.ungroup,
      title: m(msg("Ungroup threads")),
      systemImage: "list.bullet.indent",
      disabled: !props.canEdit,
      destructive: true,
    },
  ];
  const wakeEntry: MenuEntry = {
    id: GROUP_MENU_ACTION_IDS.wake,
    title: m(msg("Wake group")),
    systemImage: "clock",
    disabled: !props.canSnooze,
  };
  // The long-press menu lists the snooze presets in a submenu.
  const contextMenuItems = (): ReadonlyArray<MenuEntry> => {
    const destinations = props.newThreadDestinations;
    const newThreadEntry: MenuEntry =
      destinations.length > 1
        ? {
            id: GROUP_MENU_ACTION_IDS.newThread,
            title: newThreadTitle,
            systemImage: "square.and.pencil",
            children: destinations.map(({ projectRef, projectLabel, environmentLabel }) => ({
              id: `${GROUP_MENU_ACTION_IDS.newThread}:${scopedProjectKey(projectRef)}`,
              title: projectLabel,
              ...(environmentLabel === null ? {} : { subtitle: environmentLabel }),
            })),
          }
        : {
            id: `${GROUP_MENU_ACTION_IDS.newThread}:${destinations[0] ? scopedProjectKey(destinations[0].projectRef) : ""}`,
            title: newThreadTitle,
            systemImage: "square.and.pencil",
            disabled: destinations.length === 0,
          };
    if (snoozed) return [newThreadEntry, ...leadingEntries, wakeEntry, ...editEntries];
    const presets = resolveThreadListSnoozePresets(
      { secondary: "snooze", now: new Date().toISOString(), presets: props.snoozePresetSettings },
      m,
    );
    shownSnoozePresets.current = presets;
    return [
      newThreadEntry,
      ...leadingEntries,
      {
        id: GROUP_MENU_ACTION_IDS.snooze,
        title: snoozeTitle,
        systemImage: "clock",
        disabled: !props.canSnooze,
        children: [
          // Native submenus do not inherit the parent's disabled state.
          ...presets.map((preset) => ({
            id: `snooze:${preset.id}`,
            title: preset.label,
            subtitle: preset.whenLabel,
            disabled: !props.canSnooze,
          })),
          {
            id: GROUP_MENU_ACTION_IDS.snoozeCustom,
            title: customSnoozeTitle,
            disabled: !props.canSnooze,
          },
        ],
      },
      ...editEntries,
    ];
  };
  // The ⋯ menu has no submenus, so its Snooze group asks for a custom time, as the selection bar's More menu does.
  const overflowMenuItems: ReadonlyArray<MenuItem> = [
    {
      id: GROUP_MENU_ACTION_IDS.newThread,
      title: newThreadTitle,
      systemImage: "square.and.pencil",
      disabled: props.newThreadDestinations.length === 0,
    },
    ...leadingEntries,
    snoozed
      ? wakeEntry
      : {
          id: GROUP_MENU_ACTION_IDS.snoozeCustom,
          title: m(msg("Snooze group…")),
          systemImage: "clock",
          disabled: !props.canSnooze,
        },
    ...editEntries,
  ].map((entry) => ({
    id: entry.id,
    title: entry.title,
    group: "",
    on: false,
    ...(entry.systemImage === undefined ? {} : { systemImage: entry.systemImage }),
    ...(entry.disabled === undefined ? {} : { disabled: entry.disabled }),
    ...(entry.destructive === undefined ? {} : { destructive: entry.destructive }),
  }));
  const handleMenuAction = (id: string) => {
    if (id === GROUP_MENU_ACTION_IDS.newThread) {
      void chooseNewThreadInGroup(heading.group, props.newThreadDestinations);
      return;
    }
    if (id.startsWith(`${GROUP_MENU_ACTION_IDS.newThread}:`)) {
      // An open menu keeps its items while the destinations change: look the project up, not a row.
      const key = id.slice(GROUP_MENU_ACTION_IDS.newThread.length + 1);
      const destination = props.newThreadDestinations.find(
        (entry) => scopedProjectKey(entry.projectRef) === key,
      );
      if (destination) startNewThreadInGroup(heading.group, destination);
      return;
    }
    if (id === GROUP_MENU_ACTION_IDS.edit) navigation.push("ThreadGroupEdit", heading.group);
    if (id === GROUP_MENU_ACTION_IDS.ungroup) void ungroupThreadGroup(heading.group);
    if (id === GROUP_MENU_ACTION_IDS.pin && props.canPin) {
      void runThreadGroupHeadingAction(heading, "pin");
    }
    if (id === GROUP_MENU_ACTION_IDS.settle && props.canSettle) {
      void runThreadGroupHeadingAction(heading, "settle");
    }
    if (id === GROUP_MENU_ACTION_IDS.wake && props.canSnooze) {
      void runThreadGroupHeadingAction(heading, "wake");
    }
    if (!props.canSnooze) return;
    if (id === GROUP_MENU_ACTION_IDS.snoozeCustom) {
      void chooseCustomSnooze().then((snoozedUntil) => {
        if (snoozedUntil !== undefined) void runThreadGroupHeadingAction(heading, { snoozedUntil });
      });
      return;
    }
    const selection = resolveThreadListSnoozeMenuSelection({
      event: id,
      displayedPresets: shownSnoozePresets.current,
      now: new Date(),
      presets: props.snoozePresetSettings,
      resolve: m,
    });
    if (selection._tag === "selected") {
      void runThreadGroupHeadingAction(heading, { snoozedUntil: selection.preset.snoozedUntil });
    } else if (selection._tag === "expired") {
      alert(
        m(msg("Could not snooze group")),
        m(msg("That snooze time has passed. Choose another time.")),
      );
    }
  };
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        marginTop: 4,
        paddingLeft: 20,
        paddingRight: sidebarPane ? 12 : 4,
      }}
    >
      {heading.group.icon && heading.group.icon.kind !== "emoji" ? (
        <ThreadGroupTint
          color={heading.group.icon.color}
          heading
          end={heading.collapsed && !heading.active}
        />
      ) : null}
      <ContextMenu items={contextMenuItems} onSelect={handleMenuAction} layout={GROUP_TITLE_LAYOUT}>
        <Pressable onPress={props.onToggle} layout={GROUP_PRESSABLE_LAYOUT}>
          {/* As wide as a row's project icon, so the name starts where row titles do. */}
          <View layout={GROUP_CHEVRON_LAYOUT}>
            <Icon
              name={heading.collapsed ? "chevron.right" : "chevron.down"}
              size={12}
              color={mutedColor}
            />
          </View>
          {heading.group.icon ? <ThreadGroupIcon icon={heading.group.icon} size={18} /> : null}
          <Text
            fontSize={14}
            fontWeight="medium"
            color={heading.active ? titleColor : inactiveNameColor}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={GROUP_TITLE_LAYOUT}
          >
            {heading.group.name}
          </Text>
          {heading.dot !== null ? (
            <View
              layout={GROUP_DOT_LAYOUT}
              style={{ background: FOLDER_DOT_COLOR[heading.dot](theme), cornerRadius: 3 }}
            />
          ) : null}
          {props.sharedWakeLabelText !== undefined ? (
            <View layout={GROUP_WAKE_LAYOUT}>
              <Icon name="clock" size={11} color={theme.working} />
              <Text fontSize={12} color={theme.working} numberOfLines={1} iosRenderer="core-text">
                {props.sharedWakeLabelText}
              </Text>
            </View>
          ) : null}
          {heading.pullRequestCount > 0 ? (
            <View layout={GROUP_PR_LAYOUT}>
              <Icon name="pull-request" size={11} color={mutedColor} />
              <Text fontSize={12} color={mutedColor} numberOfLines={1} iosRenderer="core-text">
                {pullRequestLabel}
              </Text>
            </View>
          ) : null}
          <Text
            fontSize={12}
            color={mutedColor}
            textAlign="center"
            numberOfLines={1}
            iosRenderer="core-text"
            layout={GROUP_COUNT_LAYOUT}
          >
            {countLabel}
          </Text>
        </Pressable>
      </ContextMenu>
      <View layout={GROUP_OVERFLOW_LAYOUT}>
        <Icon name="ellipsis" size={14} color={mutedColor} />
        <MenuOverlay
          items={overflowMenuItems}
          onSelect={handleMenuAction}
          accessibilityTitle={m(msg`Group actions for ${{ name: heading.group.name }}`)}
        />
      </View>
    </View>
  );
}

const HOME_CARD_DIVIDER_LEFT: Record<Exclude<HomeCardDivider, null>, number> = {
  project: 52,
  firstThread: 14,
  thread: 34,
  more: 34,
};
const HOME_CARD_CLIP_LAYOUT = { overflow: "hidden" as const };
const HOME_CARD_BORDER_LAYOUT = {
  top: {
    position: "absolute" as const,
    left: 0,
    right: 0,
    top: 0,
    bottom: -2,
    borderWidth: 0.5,
  },
  middle: {
    position: "absolute" as const,
    left: 0,
    right: 0,
    top: -2,
    bottom: -2,
    borderWidth: 0.5,
  },
  bottom: {
    position: "absolute" as const,
    left: 0,
    right: 0,
    top: -2,
    bottom: 0,
    borderWidth: 0.5,
  },
} as const;
const HOME_CARD_TOP_CORNERS = ["topLeft", "topRight"] satisfies Array<
  "topLeft" | "topRight" | "bottomLeft" | "bottomRight"
>;
const HOME_CARD_BOTTOM_CORNERS = ["bottomLeft", "bottomRight"] satisfies Array<
  "topLeft" | "topRight" | "bottomLeft" | "bottomRight"
>;
const HOME_CARD_OUTER_LAYOUTS = {
  screen: {
    tight: { paddingLeft: 14, paddingRight: 14, paddingBottom: 0 },
    gap: { paddingLeft: 14, paddingRight: 14, paddingBottom: 10 },
  },
  sidebar: {
    tight: { paddingLeft: 8, paddingRight: 8, paddingBottom: 0 },
    gap: { paddingLeft: 8, paddingRight: 8, paddingBottom: 10 },
  },
} as const;

/** Shared inset grouped card slice for boring-mode project headers, thread rows, and more rows. */
export function HomeCardShell(props: {
  readonly card: HomeCardPlacement;
  readonly sidebarPane?: boolean;
  readonly children: ReactNode;
}) {
  const theme = useTheme();
  const { card } = props;
  const sidebarPane = props.sidebarPane === true;
  const hasBottomGap = card.role === "solo" || card.role === "bottom";
  const radius = card.collapsedCluster ? 18 : 20;
  const outerLayout = sidebarPane
    ? hasBottomGap
      ? HOME_CARD_OUTER_LAYOUTS.sidebar.gap
      : HOME_CARD_OUTER_LAYOUTS.sidebar.tight
    : hasBottomGap
      ? HOME_CARD_OUTER_LAYOUTS.screen.gap
      : HOME_CARD_OUTER_LAYOUTS.screen.tight;
  const maskedCorners =
    card.role === "top"
      ? HOME_CARD_TOP_CORNERS
      : card.role === "bottom"
        ? HOME_CARD_BOTTOM_CORNERS
        : undefined;
  const cardCornerRadius = card.role === "middle" ? 0 : radius;
  const dividerLeft =
    card.dividerBefore === null ? null : HOME_CARD_DIVIDER_LEFT[card.dividerBefore];
  return (
    <View layout={outerLayout}>
      <View
        layout={
          card.role === "solo" ? { overflow: "hidden", borderWidth: 0.5 } : HOME_CARD_CLIP_LAYOUT
        }
        style={{
          background: theme.groupedCard,
          cornerRadius: cardCornerRadius,
          ...(maskedCorners === undefined ? {} : { maskedCorners }),
          ...(card.role === "solo" ? { borderColor: theme.borderSubtle } : {}),
        }}
      >
        {props.children}
        {card.role === "solo" ? null : (
          <View
            isUserInteractionEnabled={false}
            layout={HOME_CARD_BORDER_LAYOUT[card.role]}
            style={{
              borderColor: theme.borderSubtle,
              cornerRadius: cardCornerRadius,
              ...(maskedCorners === undefined ? {} : { maskedCorners }),
            }}
          />
        )}
        {dividerLeft === null ? null : (
          <View
            isUserInteractionEnabled={false}
            layout={{
              position: "absolute",
              top: 0,
              left: dividerLeft,
              right: 14,
              height: 0.5,
            }}
            style={{ background: theme.borderSubtle }}
          />
        )}
      </View>
    </View>
  );
}

const QUICK_FILTER_OPTIONS = [
  { key: "all", label: msg({ context: "home thread filter, all threads" })`All` },
  {
    key: "working",
    label: msg({ context: "home thread filter, running threads" })`Running`,
    dot: "working",
  },
  {
    key: "waiting",
    label: msg({ context: "home thread filter, waiting threads" })`Waiting`,
    dot: "waiting",
  },
  {
    key: "recent",
    label: msg({ context: "home thread filter, recent threads" })`Recent`,
    dot: "recent",
  },
] as const;
const QUICK_FILTER_HIT = Platform.OS === "android" ? 48 : 44;
const QUICK_FILTER_CIRCLE = 28;
const QUICK_FILTER_ROW_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  minHeight: QUICK_FILTER_HIT,
  paddingTop: 2,
  paddingBottom: 2,
};
const QUICK_FILTER_SCROLL_LAYOUT = {
  flex: 1,
  flexDirection: "row" as const,
  height: QUICK_FILTER_HIT,
};
const QUICK_FILTER_PILL_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 5,
  minHeight: 30,
  paddingLeft: 10,
  paddingRight: 10,
  borderWidth: 0.5,
};
const QUICK_FILTER_DOT_HALO_LAYOUT = {
  width: 10,
  height: 10,
  alignItems: "center" as const,
  justifyContent: "center" as const,
};
const QUICK_FILTER_DOT_LAYOUT = { width: 6, height: 6 };
const QUICK_FILTER_COLLAPSE_HIT_LAYOUT = {
  width: QUICK_FILTER_HIT,
  height: QUICK_FILTER_HIT,
  alignItems: "center" as const,
  justifyContent: "center" as const,
};
const QUICK_FILTER_COLLAPSE_CIRCLE_LAYOUT = {
  width: QUICK_FILTER_CIRCLE,
  height: QUICK_FILTER_CIRCLE,
  alignItems: "center" as const,
  justifyContent: "center" as const,
  borderWidth: 0.5,
};

function quickFilterDotColor(theme: Theme, dot: "working" | "waiting" | "recent") {
  if (dot === "working") return theme.working;
  if (dot === "waiting") return theme.warningForeground;
  return theme.online;
}

/** Scrollable four-state filter strip with a fixed collapse/expand-all button. */
export function QuickFiltersRow(props: {
  readonly filter: HomeThreadFilter;
  readonly counts: HomeThreadCounts;
  readonly allCollapsed: boolean;
  readonly hasFolders: boolean;
  readonly sidebarPane?: boolean;
  readonly onSelectFilter: (filter: HomeThreadFilter) => void;
  readonly onToggleCollapseAll: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const sidebarPane = props.sidebarPane === true;
  const gutter = sidebarPane ? 8 : 14;
  const hitPad = (QUICK_FILTER_HIT - QUICK_FILTER_CIRCLE) / 2;
  const collapseMarginRight = Math.max(0, gutter - hitPad);
  const collapseLabel = props.allCollapsed
    ? m(msg("Expand all projects"))
    : m(msg("Collapse all projects"));
  return (
    <View layout={QUICK_FILTER_ROW_LAYOUT}>
      <ScrollView showsHorizontalScrollIndicator={false} layout={QUICK_FILTER_SCROLL_LAYOUT}>
        <ScrollViewContent
          layout={{
            flexDirection: "row",
            alignItems: "center",
            minHeight: QUICK_FILTER_HIT,
            gap: 6,
            paddingLeft: gutter,
            paddingRight: 4,
          }}
        >
          {QUICK_FILTER_OPTIONS.map((option) => {
            const active = props.filter === option.key;
            const dotColor = "dot" in option ? quickFilterDotColor(theme, option.dot) : null;
            return (
              <Pressable
                key={option.key}
                onPress={() => props.onSelectFilter(option.key)}
                layout={QUICK_FILTER_PILL_LAYOUT}
                style={{
                  background: active ? theme.foreground : theme.groupedCard,
                  borderColor: active ? theme.foreground : theme.borderSubtle,
                  cornerRadius: 15,
                }}
              >
                {dotColor === null ? null : (
                  <View
                    layout={QUICK_FILTER_DOT_HALO_LAYOUT}
                    style={{
                      background: colorWithAlpha(dotColor, active ? 0.28 : 0.16),
                      cornerRadius: 5,
                    }}
                  >
                    <View
                      layout={QUICK_FILTER_DOT_LAYOUT}
                      style={{ background: dotColor, cornerRadius: 3 }}
                    />
                  </View>
                )}
                <Text
                  fontSize={12}
                  fontWeight="medium"
                  color={active ? theme.groupedCard : theme.secondary}
                  numberOfLines={1}
                  iosRenderer="core-text"
                >
                  {m(option.label)}
                </Text>
                <Text
                  fontSize={11}
                  color={active ? colorWithAlpha(theme.groupedCard, 0.72) : theme.tertiary}
                  numberOfLines={1}
                  iosRenderer="core-text"
                >
                  {String(props.counts[option.key])}
                </Text>
              </Pressable>
            );
          })}
        </ScrollViewContent>
      </ScrollView>
      <View layout={{ marginRight: collapseMarginRight }}>
        <Pressable
          onPress={() => {
            if (props.hasFolders) props.onToggleCollapseAll();
          }}
          isUserInteractionEnabled={props.hasFolders}
          accessibilityTitle={collapseLabel}
          layout={QUICK_FILTER_COLLAPSE_HIT_LAYOUT}
        >
          <View
            layout={QUICK_FILTER_COLLAPSE_CIRCLE_LAYOUT}
            style={{
              background: theme.groupedCard,
              borderColor: theme.borderSubtle,
              cornerRadius: QUICK_FILTER_CIRCLE / 2,
              opacity: props.hasFolders ? 1 : 0.4,
            }}
          >
            <Icon name="chevron.up.chevron.down" size={13} color={theme.secondary} />
          </View>
        </Pressable>
      </View>
    </View>
  );
}

const FOLDER_CARD_HEADER_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  paddingLeft: 14,
  paddingRight: 8,
};
const FOLDER_CARD_PRESSABLE_LAYOUT = {
  flex: 1,
  minHeight: 48,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 10,
  paddingRight: 6,
};
const FOLDER_CARD_TITLE_ROW_LAYOUT = {
  flex: 1,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 6,
};
const FOLDER_ENV_PILL_LAYOUT = {
  paddingLeft: 6,
  paddingRight: 6,
  paddingTop: 2,
  paddingBottom: 2,
  flexShrink: 0,
};
const FOLDER_DOT_HALO_LAYOUT = {
  width: 11,
  height: 11,
  alignItems: "center" as const,
  justifyContent: "center" as const,
};
const FOLDER_DOT_INNER_LAYOUT = { width: 6, height: 6 };
const FOLDER_COUNT_LAYOUT = { minWidth: 20 };

export function ProjectFolderHeader(props: {
  readonly scope: HomeProjectScope;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly totalCount?: number;
  readonly dot: ProjectFolderDot | null;
  readonly environmentLabel?: string | null;
  readonly card?: HomeCardPlacement;
  readonly onToggle: () => void;
  readonly onNewThread?: (() => void) | undefined;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const project = props.scope.representative;
  const sidebarPane = props.sidebarPane === true;
  const inCard = props.card !== undefined;
  const titleColor = inCard
    ? theme.foreground
    : sidebarPane
      ? theme.drawerForeground
      : theme.foreground;
  const mutedColor = inCard
    ? theme.tertiary
    : sidebarPane
      ? theme.drawerForegroundMuted
      : theme.muted;
  const dotColor = props.dot === null ? null : FOLDER_DOT_COLOR[props.dot](theme);
  const displayCount =
    inCard && props.totalCount !== undefined
      ? props.totalCount
      : props.collapsed && props.hiddenCount > 0
        ? props.hiddenCount
        : null;
  const header = (
    <View
      layout={
        inCard
          ? FOLDER_CARD_HEADER_LAYOUT
          : {
              flexDirection: "row",
              alignItems: "center",
              marginTop: 8,
              paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
              paddingRight: sidebarPane ? 10 : 12,
            }
      }
    >
      <Pressable
        onPress={props.onToggle}
        layout={
          inCard
            ? FOLDER_CARD_PRESSABLE_LAYOUT
            : {
                flex: 1,
                minHeight: 40,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingRight: 8,
              }
        }
      >
        <ProjectFavicon
          environmentId={project.environmentId}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          size={inCard ? 24 : 20}
          fallbackProjects={groupIconFallbacks(props.scope.projects, project)}
        />
        <View layout={FOLDER_CARD_TITLE_ROW_LAYOUT}>
          <Text
            fontSize={inCard ? 15 : 16}
            fontWeight={inCard ? "semibold" : "medium"}
            color={titleColor}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1 }}
          >
            {props.scope.title}
          </Text>
          {props.environmentLabel ? (
            <View
              layout={FOLDER_ENV_PILL_LAYOUT}
              style={{ background: theme.subtle, cornerRadius: 6 }}
            >
              <Text
                fontSize={11}
                fontWeight="medium"
                color={theme.tertiary}
                numberOfLines={1}
                iosRenderer="core-text"
              >
                {props.environmentLabel}
              </Text>
            </View>
          ) : null}
        </View>
        {dotColor !== null ? (
          inCard ? (
            <View
              layout={FOLDER_DOT_HALO_LAYOUT}
              style={{ background: colorWithAlpha(dotColor, 0.16), cornerRadius: 5.5 }}
            >
              <View
                layout={FOLDER_DOT_INNER_LAYOUT}
                style={{ background: dotColor, cornerRadius: 3 }}
              />
            </View>
          ) : (
            <View
              layout={FOLDER_DOT_INNER_LAYOUT}
              style={{ background: dotColor, cornerRadius: 3 }}
            />
          )
        ) : null}
        {displayCount !== null ? (
          <Text
            fontSize={12}
            fontWeight="medium"
            color={mutedColor}
            textAlign="center"
            layout={inCard ? FOLDER_COUNT_LAYOUT : undefined}
          >
            {String(displayCount)}
          </Text>
        ) : null}
      </Pressable>
      {props.onNewThread === undefined ? null : (
        <Pressable
          onPress={props.onNewThread}
          accessibilityTitle={m(msg`New thread in ${{ project: props.scope.title }}`)}
          layout={{
            width: 32,
            height: inCard ? 48 : 40,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="plus" size={14} color={mutedColor} />
        </Pressable>
      )}
      <Pressable
        onPress={props.onToggle}
        accessibilityTitle={
          props.collapsed
            ? m(msg`Open ${{ title: props.scope.title }}`)
            : m(msg`Close ${{ title: props.scope.title }}`)
        }
        layout={{
          width: 28,
          height: inCard ? 48 : 40,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon
          name={props.collapsed ? "chevron.right" : "chevron.down"}
          size={12}
          color={mutedColor}
        />
      </Pressable>
    </View>
  );
  return props.card === undefined ? (
    header
  ) : (
    <HomeCardShell card={props.card} sidebarPane={sidebarPane}>
      {header}
    </HomeCardShell>
  );
}

const FOLDER_CARD_MORE_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 6,
  minHeight: 40,
  paddingLeft: 34,
  paddingRight: 14,
};

export function ProjectFolderMoreRow(props: {
  readonly hiddenCount: number;
  readonly card?: HomeCardPlacement;
  readonly onPress: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const sidebarPane = props.sidebarPane === true;
  const inCard = props.card !== undefined;
  const color = inCard ? theme.tertiary : sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  const count = props.hiddenCount;
  const row = (
    <Pressable
      onPress={props.onPress}
      layout={
        inCard
          ? FOLDER_CARD_MORE_LAYOUT
          : {
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              minHeight: 36,
              paddingLeft: sidebarPane ? SIDEBAR_EDGE_INSET + 28 : 48,
              paddingRight: sidebarPane ? SIDEBAR_EDGE_INSET : 20,
            }
      }
    >
      <Icon name={count === 0 ? "chevron.up" : "chevron.down"} size={13} color={color} />
      <Text
        fontSize={inCard ? 13 : 14}
        fontWeight={inCard ? "medium" : "regular"}
        color={color}
        layout={{ flex: 1 }}
      >
        {count > 0
          ? m(
              msg`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`,
            )
          : m(msg("Show less"))}
      </Text>
    </Pressable>
  );
  return props.card === undefined ? (
    row
  ) : (
    <HomeCardShell card={props.card} sidebarPane={sidebarPane}>
      {row}
    </HomeCardShell>
  );
}

/** apps/mobile's ThreadListShowMoreRow under the Settled shelf: the next page of settled rows. */
export function ShowMoreRow(props: {
  readonly hiddenCount: number;
  /** Older settled threads are loading, or their last read failed. */
  readonly state?: "loading" | "failed" | undefined;
  readonly onPress: () => void;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const color = props.sidebarPane === true ? theme.drawerForegroundMuted : theme.muted;
  const count = Math.min(props.hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT);
  return (
    <Pressable
      onPress={() => {
        if (props.state !== "loading") props.onPress();
      }}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 36,
        paddingLeft: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
        paddingRight: props.sidebarPane === true ? SIDEBAR_EDGE_INSET : 20,
      }}
    >
      <Icon name="chevron.down" size={14} color={color} />
      <Text fontSize={14} color={color} layout={{ flex: 1 }}>
        {props.state === "loading"
          ? m(msg({ context: "older threads are loading" })`Loading`)
          : props.state === "failed"
            ? m(msg`Could not load older threads. Retry`)
            : m(
                msg`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`,
              )}
      </Text>
    </Pressable>
  );
}

/** apps/mobile's EmptyState card, under the filters when the list has nothing to show. */
export function ListEmptyCard(props: {
  readonly title: string;
  readonly detail: string;
  readonly grouped?: boolean;
  readonly sidebarPane?: boolean;
}) {
  const theme = useTheme();
  const grouped = props.grouped === true;
  const gutter = props.sidebarPane === true ? 8 : 14;
  return (
    <View
      layout={{
        paddingLeft: grouped ? gutter : 16,
        paddingRight: grouped ? gutter : 16,
        paddingTop: 8,
      }}
    >
      <View
        layout={grouped ? { padding: 24, borderWidth: 0.5, alignItems: "center" } : { padding: 20 }}
        style={{
          background: grouped ? theme.groupedCard : theme.card,
          borderColor: grouped ? theme.borderSubtle : theme.border,
          cornerRadius: grouped ? 20 : 22,
        }}
      >
        <Text
          fontSize={grouped ? 15 : 18}
          fontWeight={grouped ? "semibold" : "bold"}
          color={theme.foreground}
          textAlign={grouped ? "center" : undefined}
        >
          {props.title}
        </Text>
        <Text
          fontSize={grouped ? 13 : 14}
          lineHeight={grouped ? 19 : 22}
          color={grouped ? theme.tertiary : theme.muted}
          textAlign={grouped ? "center" : undefined}
          numberOfLines={0}
          layout={{ marginTop: grouped ? 4 : 8 }}
        >
          {props.detail}
        </Text>
      </View>
    </View>
  );
}

/** apps/mobile's plain EmptyState, centered, for a workspace with no threads to list. */
export function HomeEmptyState(props: {
  readonly title: string;
  readonly detail: string;
  /** Shows a spinner below, while environments or the first snapshot load. */
  readonly loading?: boolean;
  readonly action?: { readonly label: string; readonly onPress: () => void };
  readonly sidebarPane?: boolean;
  readonly background?: string;
}) {
  const theme = useTheme();
  const insets = useSafeArea("top", "left", "right");
  const bottomInset = useBottomInset();
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingTop: insets.top,
        paddingBottom: bottomInset,
        paddingLeft: insets.left + 32,
        paddingRight: insets.right + 32,
      }}
      style={{
        background: props.background ?? (props.sidebarPane === true ? theme.drawer : theme.screen),
      }}
    >
      <View layout={{ alignSelf: "stretch", maxWidth: 430, alignItems: "center", padding: 32 }}>
        <Text
          fontSize={21}
          lineHeight={28}
          fontWeight="bold"
          color={theme.foreground}
          textAlign="center"
          numberOfLines={0}
        >
          {props.title}
        </Text>
        <Text
          fontSize={16}
          lineHeight={23}
          color={theme.muted}
          textAlign="center"
          numberOfLines={0}
          layout={{ marginTop: 8 }}
        >
          {props.detail}
        </Text>
        {props.loading === true ? (
          <ActivityIndicator layout={{ marginTop: 16, width: 24, height: 24 }} />
        ) : null}
        {props.action === undefined ? null : (
          <Pressable
            onPress={props.action.onPress}
            layout={{
              marginTop: 20,
              height: 44,
              paddingLeft: 20,
              paddingRight: 20,
              justifyContent: "center",
            }}
            style={{ background: theme.primary, cornerRadius: 22 }}
          >
            <Text fontSize={16} fontWeight="semibold" color={theme.primaryForeground}>
              {props.action.label}
            </Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}
