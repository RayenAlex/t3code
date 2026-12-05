import { useGT } from "gt-react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { useRef, useState, type ReactNode, type RefObject } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import { useDockCopy } from "../host/panelContext";
import styles from "./modelPicker.module.css";

export function ProviderPillRail({
  railRef,
  children,
}: {
  railRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const gt = useGT();
  const copy = useDockCopy();
  const rowRef = useRef<HTMLDivElement>(null);
  const pillsRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ overflow: false, left: false, right: false });
  const refresh = useStableCallback(() => {
    const row = rowRef.current;
    const rail = railRef.current;
    const pills = pillsRef.current;
    if (!row || !rail || !pills) return;
    const overflow = pills.offsetWidth > row.clientWidth;
    const left = rail.scrollLeft > 1;
    const right = rail.scrollLeft < rail.scrollWidth - rail.clientWidth - 1;
    setEdges((current) =>
      current.overflow === overflow && current.left === left && current.right === right
        ? current
        : { overflow, left, right },
    );
  });

  const bindRow = (row: HTMLDivElement | null) => {
    rowRef.current = row;
    const rail = railRef.current;
    const pills = pillsRef.current;
    if (!row || !rail || !pills) return;
    refresh();
    const stopResize = observeResize([row, pills], refresh);
    return () => {
      stopResize();
      rowRef.current = null;
    };
  };

  const scroll = (direction: -1 | 1) => {
    const rail = railRef.current;
    if (!rail || !(direction === -1 ? edges.left : edges.right)) return;
    rail.scrollBy({ left: direction * Math.max(1, rail.clientWidth - 24) });
  };
  return (
    <div ref={bindRow} className={styles.providerRail} dir="ltr">
      <div
        ref={railRef}
        role="group"
        aria-label={gt`Providers`}
        className={styles.providerViewport}
        onScroll={refresh}
      >
        <div ref={pillsRef} className={styles.modelPills}>
          {children}
        </div>
      </div>
      {edges.overflow && (
        <div className={styles.providerScrollControls}>
          <button
            type="button"
            aria-label={copy.modelPickerScrollProvidersLeft}
            aria-disabled={!edges.left}
            onClick={() => scroll(-1)}
          >
            <ChevronLeftIcon aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={copy.modelPickerScrollProvidersRight}
            aria-disabled={!edges.right}
            onClick={() => scroll(1)}
          >
            <ChevronRightIcon aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
