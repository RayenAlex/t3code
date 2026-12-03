import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import type {
  PrototypeAnnotation,
  PrototypeGroup,
  PrototypeVariant,
  PrototypeViewport,
} from "../core/prototypes";
import { useDockCopy } from "../host/panelContext";
import {
  prototypeAdoptMessage,
  prototypeAdjustMessage,
  prototypeFeedbackMessage,
} from "./prototypeMessages";

export const PROTOTYPE_VIEWPORTS: readonly PrototypeViewport[] = ["desktop", "tablet", "mobile"];

export function isEditableKeyTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])") !==
      null
  );
}

/** Handles plain `1`–`9` shortcuts to switch between variants in a multi-variant prototype set. */
export function handleVariantShortcutKey(
  event: {
    readonly key: string;
    readonly defaultPrevented: boolean;
    readonly target: EventTarget | null;
    readonly isComposing?: boolean;
    readonly nativeEvent?: { readonly isComposing: boolean };
    readonly metaKey?: boolean;
    readonly ctrlKey?: boolean;
    readonly altKey?: boolean;
    preventDefault: () => void;
  },
  variants: readonly PrototypeVariant[],
  onSelect: (variantId: string) => void,
): boolean {
  const composing = event.isComposing ?? event.nativeEvent?.isComposing ?? false;
  if (
    variants.length <= 1 ||
    event.defaultPrevented ||
    composing ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    isEditableKeyTarget(event.target)
  ) {
    return false;
  }
  const candidate = /^[1-9]$/.test(event.key) ? variants[Number(event.key) - 1] : undefined;
  if (candidate === undefined) return false;
  event.preventDefault();
  onSelect(candidate.id);
  return true;
}

/** The variants of one prototype set; optional notes display per-variant pending counts. */
export function PrototypeVariantPills(props: {
  readonly variants: readonly PrototypeVariant[];
  readonly selectedId: string;
  /** A set of several shows each variant's letter. */
  readonly lettered: boolean;
  readonly notes?: readonly PrototypeAnnotation[] | undefined;
  readonly onSelect: (variantId: string) => void;
}) {
  const copy = useDockCopy();
  return (
    <ToggleGroup
      variant="pill"
      aria-label={copy.protoVariantsLabel}
      value={[props.selectedId]}
      onValueChange={(next) => {
        const variantId = next[0];
        if (typeof variantId === "string") props.onSelect(variantId);
      }}
    >
      {props.variants.map((variant) => {
        const count =
          props.notes === undefined
            ? 0
            : props.notes.filter((note) => note.variantId === variant.id).length;
        return (
          <Toggle key={variant.id} value={variant.id} data-prototype-variant={variant.id}>
            {props.lettered && variant.key !== null ? (
              <span className="rounded bg-muted px-1 font-mono text-3xs leading-4">
                {variant.key}
              </span>
            ) : null}
            {variant.name}
            {count > 0 ? (
              <Badge data-prototype-variant-count={variant.id} size="sm" variant="warning">
                {count}
              </Badge>
            ) : null}
          </Toggle>
        );
      })}
    </ToggleGroup>
  );
}

/** What to do with the prototype on screen: send its notes back, or adopt or revise it. */
export function PrototypeDecisions(props: {
  readonly group: PrototypeGroup;
  readonly variant: PrototypeVariant;
  /** Every note on the group; each line names its own variant and viewport. */
  readonly notes: readonly PrototypeAnnotation[];
  readonly onDecide: (message: string) => void;
}) {
  const copy = useDockCopy();
  const { group, variant } = props;
  const lettered = group.variants.length > 1 && variant.key !== null;
  const label = (template: string) =>
    template.replace("{key}", variant.key ?? "").replace("{count}", String(props.notes.length));
  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      {props.notes.length > 0 ? (
        <>
          <Button
            size="sm"
            variant="outline"
            onClick={() => props.onDecide(prototypeAdoptMessage(copy, group, variant.id))}
          >
            {lettered ? label(copy.protoIgnoreAndAdopt) : copy.protoAdoptSingle}
          </Button>
          <Button
            size="sm"
            onClick={() => props.onDecide(prototypeFeedbackMessage(copy, group, props.notes))}
          >
            {label(copy.protoSendAnnotations)}
          </Button>
        </>
      ) : (
        <>
          <Button
            size="sm"
            variant="outline"
            onClick={() => props.onDecide(prototypeAdjustMessage(copy, group, variant.id))}
          >
            {lettered ? label(copy.protoAdjustVariant) : copy.protoAdjustSingle}
          </Button>
          <Button
            size="sm"
            onClick={() => props.onDecide(prototypeAdoptMessage(copy, group, variant.id))}
          >
            {lettered ? label(copy.protoAdoptVariant) : copy.protoAdoptSingle}
          </Button>
        </>
      )}
    </div>
  );
}
