import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { ChevronDownIcon } from "lucide-react";
import { use, useId, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";

import type { RuntimeModeOption } from "../../components/chat/ComposerFooterControls";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import {
  RuntimeModeLimitsTargetContext,
  useProviderRuntimeModeLimits,
} from "../../state/runtimeModeLimits";
import { useDockCopy } from "../host/panelContext";
import styles from "./modelPicker.module.css";

const order: readonly RuntimeMode[] = [
  "full-access",
  "auto",
  "auto-accept-edits",
  "approval-required",
];

function nextPermissionIndex(
  event: KeyboardEvent<HTMLElement>,
  index: number,
  count: number,
  enabled: (candidate: number) => boolean,
): number | null {
  if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return null;
  const direction =
    event.key === "ArrowRight" || event.key === "ArrowUp" || event.key === "Home"
      ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowDown" || event.key === "End"
        ? -1
        : 0;
  if (direction === 0) return null;
  event.preventDefault();
  event.stopPropagation();
  let next = event.key === "Home" ? 0 : event.key === "End" ? count - 1 : index + direction;
  for (; next >= 0 && next < count; next += direction) {
    if (enabled(next)) return next;
  }
  return null;
}

export function ModelPermissions(props: {
  runtimeMode: RuntimeMode;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
  disabled: boolean;
}) {
  const copy = useDockCopy();
  const [expanded, setExpanded] = useState(true);
  const id = useId();
  const groupRef = useRef<HTMLDivElement>(null);
  useProviderRuntimeModeLimits(use(RuntimeModeLimitsTargetContext), "picker");
  const options = [...props.runtimeModeOptions].sort(
    (a, b) => order.indexOf(a.mode) - order.indexOf(b.mode),
  );
  const selectedIndex = options.findIndex((option) => option.mode === props.runtimeMode);
  const current = options[selectedIndex];
  const enabled = (index: number) =>
    !props.disabled && options[index]?.disabledReason === undefined;
  const select = (index: number) => {
    const option = options[index];
    if (!option || !enabled(index)) return;
    if (option.mode !== props.runtimeMode) props.onRuntimeModeChange(option.mode);
    groupRef.current
      ?.querySelector<HTMLElement>(`[data-mode-index="${index}"]`)
      ?.focus({ preventScroll: true });
  };
  const tabIndex =
    selectedIndex >= 0 ? selectedIndex : options.findIndex((_, index) => enabled(index));
  if (!current) return null;
  return (
    <div className={styles.modelPermissions}>
      <button
        type="button"
        data-composer-permissions-trigger
        className={styles.permissionDisclosure}
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronDownIcon aria-hidden="true" />
        {copy.modelPickerPermissions}
      </button>
      <div
        id={id}
        ref={groupRef}
        role="radiogroup"
        aria-label={copy.modelPickerPermissions}
        data-composer-permissions
        className={styles.permissionSegments}
        hidden={!expanded}
        dir="ltr"
        style={
          {
            "--dock-permission-width": `${(options.length === 4 ? 5.125 : 4.35) * options.length}rem`,
            "--dock-permission-count": options.length,
            "--dock-permission-index": selectedIndex,
          } as CSSProperties
        }
        onKeyDown={(event) => {
          const target = event.target;
          const index =
            target instanceof HTMLElement ? Number(target.dataset.modeIndex) : selectedIndex;
          const next = nextPermissionIndex(
            event,
            Number.isNaN(index) ? selectedIndex : index,
            options.length,
            enabled,
          );
          if (next !== null) select(next);
        }}
      >
        <span className={styles.permissionThumb} aria-hidden="true" />
        {options.map((option, index) => (
          <SharedTooltipTrigger
            key={option.mode}
            label={option.disabledReason ?? option.description}
            render={
              <button
                type="button"
                role="radio"
                aria-label={option.label}
                aria-checked={option.mode === props.runtimeMode}
                aria-disabled={!enabled(index) || undefined}
                aria-description={option.disabledReason ?? option.description}
                tabIndex={index === tabIndex ? 0 : -1}
                data-mode-index={index}
                data-dock-permission-choice
                onClick={() => select(index)}
              />
            }
          >
            <span className={styles.permissionLabel}>{option.label}</span>
          </SharedTooltipTrigger>
        ))}
      </div>
      {!expanded && (
        <button
          type="button"
          className={styles.permissionCurrent}
          aria-description={current.disabledReason ?? current.description}
          onClick={() => setExpanded(true)}
        >
          <current.icon aria-hidden="true" />
          {current.label}
        </button>
      )}
    </div>
  );
}
